//! Pure state transitions, validation, and repository probe for the controller checkout watcher.

use crate::contract::{ControllerCheckoutErrorKind, ControllerCheckoutUpdatedData};
use airport_machine::copies::{
    CheckoutStatus, CopyContext, FetchErrorKind, RandomUuid, Repo, inspect_checkout_status,
    read_checkout_head, try_fetch_default_branch,
};
use airport_machine::host::{ProcessEnv, SystemClock, user_shell};
use airport_machine::run::SystemRunner;
use std::path::PathBuf;

const MAX_BRANCH_BYTES: usize = 255;

#[derive(Debug, Clone)]
pub enum RepoProbeResult {
    Skipped,
    Outcomes(Vec<ProbeOutcome>),
}

#[derive(Debug, Clone)]
pub enum ProbeOutcome {
    Status(CheckoutStatus),
    FetchFailed {
        kind: ControllerCheckoutErrorKind,
        head: Option<String>,
        detail: String,
    },
    CheckoutUnreadable {
        branch: String,
        target: String,
        detail: String,
    },
}

pub trait CheckoutProbe: Send + Sync {
    fn probe_repo(&self, repo: &Repo, checkouts: &[PathBuf]) -> RepoProbeResult;
}

#[derive(Debug, Clone, Copy, Default)]
pub struct SystemCheckoutProbe;

impl CheckoutProbe for SystemCheckoutProbe {
    fn probe_repo(&self, repo: &Repo, checkouts: &[PathBuf]) -> RepoProbeResult {
        let (runner, clock, uuid, env) = (SystemRunner, SystemClock, RandomUuid, ProcessEnv);
        let ctx = CopyContext {
            runner: &runner,
            env: &env,
            clock: &clock,
            uuid: &uuid,
            user_home: PathBuf::new(),
            shell: user_shell(&env),
        };
        match try_fetch_default_branch(&ctx, repo) {
            Ok(None) => RepoProbeResult::Skipped,
            Err(err) => {
                let kind = match err.kind {
                    FetchErrorKind::NoDefaultBranch => ControllerCheckoutErrorKind::NoDefaultBranch,
                    FetchErrorKind::FetchFailed => ControllerCheckoutErrorKind::FetchFailed,
                };
                RepoProbeResult::Outcomes(
                    checkouts
                        .iter()
                        .map(|p| ProbeOutcome::FetchFailed {
                            kind,
                            head: read_checkout_head(&runner, p),
                            detail: err.message.clone(),
                        })
                        .collect(),
                )
            }
            Ok(Some(target)) => RepoProbeResult::Outcomes(
                checkouts
                    .iter()
                    .map(|p| match inspect_checkout_status(&runner, p, &target) {
                        Ok(status) => ProbeOutcome::Status(status),
                        Err(err) => ProbeOutcome::CheckoutUnreadable {
                            branch: target.branch.clone(),
                            target: target.target_sha.clone(),
                            detail: err.message,
                        },
                    })
                    .collect(),
            ),
        }
    }
}

#[derive(Debug, Clone)]
pub enum Cache {
    UpToDate(ControllerCheckoutUpdatedData),
    Moved(ControllerCheckoutUpdatedData),
    Failed(ControllerCheckoutUpdatedData),
}

pub struct Transition {
    pub next: Cache,
    pub emit: Option<ControllerCheckoutUpdatedData>,
    pub log_detail: Option<String>,
}

pub fn validate_branch_name(raw: &str) -> Option<String> {
    if raw.is_empty()
        || raw.len() > MAX_BRANCH_BYTES
        || raw.starts_with('/')
        || raw.ends_with('/')
        || raw.starts_with('.')
        || raw.ends_with('.')
        || raw == "@"
        || raw.contains("..")
        || raw.contains("//")
        || raw.contains("@{")
        || raw.bytes().any(|b| {
            b < 0x20
                || b == 0x7f
                || matches!(b, b' ' | b'~' | b'^' | b':' | b'?' | b'*' | b'[' | b'\\')
        })
    {
        return None;
    }
    for part in raw.split('/') {
        if part.is_empty() || part.starts_with('.') || part.ends_with(".lock") {
            return None;
        }
    }
    Some(raw.to_string())
}

pub fn transition(
    prev: Option<&Cache>,
    tower_id: &str,
    checkout_path: &str,
    outcome: ProbeOutcome,
    next_seq: impl FnOnce() -> u64,
) -> Transition {
    match outcome {
        ProbeOutcome::Status(s) => {
            let valid_branch = validate_branch_name(&s.branch);
            let (head, target) = (s.head, s.target);
            if head == target {
                if let Some(Cache::UpToDate(prev_data)) = prev {
                    return Transition {
                        next: Cache::UpToDate(prev_data.clone()),
                        emit: None,
                        log_detail: None,
                    };
                }
                let data = ControllerCheckoutUpdatedData {
                    tower_id: tower_id.into(),
                    checkout_path: checkout_path.into(),
                    branch: valid_branch,
                    head: Some(head),
                    target: Some(target),
                    ahead: 0,
                    behind: 0,
                    error_kind: None,
                    seq: next_seq(),
                };
                return Transition {
                    next: Cache::UpToDate(data.clone()),
                    emit: Some(data),
                    log_detail: None,
                };
            }
            let same = matches!(
                prev,
                Some(Cache::Moved(p))
                    if p.branch == valid_branch
                        && p.head.as_deref() == Some(head.as_str())
                        && p.target.as_deref() == Some(target.as_str())
                        && p.ahead == s.ahead
                        && p.behind == s.behind
            );
            if same && let Some(prev_cache) = prev {
                return Transition {
                    next: prev_cache.clone(),
                    emit: None,
                    log_detail: None,
                };
            }
            let data = ControllerCheckoutUpdatedData {
                tower_id: tower_id.into(),
                checkout_path: checkout_path.into(),
                branch: valid_branch,
                head: Some(head),
                target: Some(target),
                ahead: s.ahead,
                behind: s.behind,
                error_kind: None,
                seq: next_seq(),
            };
            Transition {
                next: Cache::Moved(data.clone()),
                emit: Some(data),
                log_detail: None,
            }
        }
        ProbeOutcome::FetchFailed { kind, head, detail } => {
            if let Some(Cache::Failed(p)) = prev
                && p.error_kind == Some(kind)
            {
                return Transition {
                    next: Cache::Failed(p.clone()),
                    emit: None,
                    log_detail: None,
                };
            }
            let data = ControllerCheckoutUpdatedData {
                tower_id: tower_id.into(),
                checkout_path: checkout_path.into(),
                branch: None,
                head,
                target: None,
                ahead: 0,
                behind: 0,
                error_kind: Some(kind),
                seq: next_seq(),
            };
            Transition {
                next: Cache::Failed(data.clone()),
                emit: Some(data),
                log_detail: Some(detail),
            }
        }
        ProbeOutcome::CheckoutUnreadable {
            branch,
            target,
            detail,
        } => {
            let valid_branch = validate_branch_name(&branch);
            let valid_target = Some(target);
            if let Some(Cache::Failed(p)) = prev
                && p.error_kind == Some(ControllerCheckoutErrorKind::CheckoutUnreadable)
                && p.branch == valid_branch
                && p.target == valid_target
            {
                return Transition {
                    next: Cache::Failed(p.clone()),
                    emit: None,
                    log_detail: None,
                };
            }
            let data = ControllerCheckoutUpdatedData {
                tower_id: tower_id.into(),
                checkout_path: checkout_path.into(),
                branch: valid_branch,
                head: None,
                target: valid_target,
                ahead: 0,
                behind: 0,
                error_kind: Some(ControllerCheckoutErrorKind::CheckoutUnreadable),
                seq: next_seq(),
            };
            Transition {
                next: Cache::Failed(data.clone()),
                emit: Some(data),
                log_detail: Some(detail),
            }
        }
    }
}
