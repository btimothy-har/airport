//! State transitions, validation, and deduplication cache for `CheckoutWatcher`.

use crate::contract::{ControllerCheckoutErrorKind, ControllerCheckoutUpdatedData};
use airport_machine::copies::CheckoutStatus;

const MAX_BRANCH_BYTES: usize = 255;

#[derive(Debug, Clone)]
pub(crate) enum RepoProbeResult {
    Skipped,
    Outcomes(Vec<ProbeOutcome>),
}

#[derive(Debug, Clone)]
pub(crate) enum ProbeOutcome {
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

#[derive(Debug, Clone)]
pub(crate) enum Cache {
    UpToDate,
    Moved(ControllerCheckoutUpdatedData),
    Failed(ControllerCheckoutUpdatedData),
}

pub(crate) struct Transition {
    pub(crate) next: Cache,
    pub(crate) emit: Option<ControllerCheckoutUpdatedData>,
    pub(crate) log_detail: Option<String>,
}

pub(crate) fn validate_commit_oid(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    ((trimmed.len() == 40 || trimmed.len() == 64) && trimmed.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| trimmed.to_string())
}

pub(crate) fn validate_branch_name(raw: &str) -> Option<String> {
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
    {
        return None;
    }
    if raw.bytes().any(|b| {
        b < 0x20 || b == 0x7f || matches!(b, b' ' | b'~' | b'^' | b':' | b'?' | b'*' | b'[' | b'\\')
    }) {
        return None;
    }
    for part in raw.split('/') {
        if part.is_empty() || part.starts_with('.') || part.ends_with(".lock") {
            return None;
        }
    }
    Some(raw.to_string())
}

pub(crate) fn classify_fetch_error(message: &str) -> ControllerCheckoutErrorKind {
    if message.contains("no default branch") || message.contains("no local main or master") {
        ControllerCheckoutErrorKind::NoDefaultBranch
    } else {
        ControllerCheckoutErrorKind::FetchFailed
    }
}

pub(crate) fn transition(
    prev: Option<&Cache>,
    tower_id: &str,
    checkout_path: &str,
    outcome: ProbeOutcome,
    next_seq: impl FnOnce() -> u64,
) -> Transition {
    match outcome {
        ProbeOutcome::Status(s) => {
            let valid_head = validate_commit_oid(&s.head);
            let valid_target = validate_commit_oid(&s.target);
            let valid_branch = validate_branch_name(&s.branch);
            let (Some(head), Some(target)) = (valid_head, valid_target) else {
                return transition(
                    prev,
                    tower_id,
                    checkout_path,
                    ProbeOutcome::CheckoutUnreadable {
                        branch: s.branch,
                        target: s.target,
                        detail: "invalid commit oid returned by checkout status".into(),
                    },
                    next_seq,
                );
            };
            if head == target {
                let emit = matches!(prev, Some(Cache::Moved(_) | Cache::Failed(_))).then(|| {
                    ControllerCheckoutUpdatedData {
                        tower_id: tower_id.into(),
                        checkout_path: checkout_path.into(),
                        branch: valid_branch,
                        head: Some(head),
                        target: Some(target),
                        ahead: 0,
                        behind: 0,
                        error_kind: None,
                        seq: next_seq(),
                    }
                });
                return Transition {
                    next: Cache::UpToDate,
                    emit,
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
            if same {
                let kept = prev.cloned().unwrap_or(Cache::UpToDate);
                return Transition {
                    next: kept,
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
            let valid_head = head.as_deref().and_then(validate_commit_oid);
            let same = matches!(
                prev,
                Some(Cache::Failed(p)) if p.error_kind == Some(kind)
            );
            if same {
                let kept = prev.cloned().unwrap_or(Cache::UpToDate);
                return Transition {
                    next: kept,
                    emit: None,
                    log_detail: None,
                };
            }
            let data = ControllerCheckoutUpdatedData {
                tower_id: tower_id.into(),
                checkout_path: checkout_path.into(),
                branch: None,
                head: valid_head,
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
            let valid_target = validate_commit_oid(&target);
            let same = matches!(
                prev,
                Some(Cache::Failed(p))
                    if p.error_kind == Some(ControllerCheckoutErrorKind::CheckoutUnreadable)
                        && p.branch == valid_branch
                        && p.target == valid_target
            );
            if same {
                let kept = prev.cloned().unwrap_or(Cache::UpToDate);
                return Transition {
                    next: kept,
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
