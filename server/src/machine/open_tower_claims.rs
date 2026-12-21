//! Folder claim availability, stale-claim release, controller token symlinks, and rollback for `open_tower`.

use crate::agents::towers::store::{self as towers_store, ClaimOutcome};
use crate::auth::{AuthIdentity, TokenRole, store as auth_store};
use crate::contract::api_error;
use crate::routes::{AppState, map_err};
use crate::store::StoreError;
use airport_machine::controller::SpacePaths;
use airport_machine::herdr_app::AppSpace;
use airport_machine::{Terminal, TerminalState};
use airport_protocol::{FolderClaim, MintTokenRequest, Tower};
use axum::http::StatusCode;
use axum::response::Response;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::{fs, io};

/// How long an unrecorded-controller claim counts as in-flight before it may be freed as stale.
pub const CLAIM_IN_FLIGHT_MS: i64 = 30_000;

#[derive(Debug)]
pub(super) enum OpenError {
    BadRequest(String),
    FolderClaimed(String),
    HerdrUnavailable,
    HerdrApp(String),
    Internal(String),
    Store(StoreError),
}

impl From<StoreError> for OpenError {
    fn from(err: StoreError) -> Self {
        Self::Store(err)
    }
}

impl OpenError {
    pub(super) fn into_response(self) -> Response {
        match self {
            Self::BadRequest(msg) => api_error(StatusCode::BAD_REQUEST, "bad_request", msg),
            Self::FolderClaimed(msg) => api_error(StatusCode::CONFLICT, "folder_claimed", msg),
            Self::HerdrUnavailable => crate::machine::live::herdr_unavailable(),
            Self::HerdrApp(msg) => api_error(StatusCode::BAD_GATEWAY, "herdr_app_error", msg),
            Self::Internal(msg) => {
                api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", msg)
            }
            Self::Store(err) => map_err(err),
        }
    }

    pub(super) fn is_folder_claimed(&self) -> bool {
        matches!(self, Self::FolderClaimed(_))
    }

    pub(super) fn message(&self) -> &str {
        match self {
            Self::BadRequest(m)
            | Self::FolderClaimed(m)
            | Self::HerdrApp(m)
            | Self::Internal(m) => m,
            Self::HerdrUnavailable => "cannot reach Herdr core: try again shortly",
            Self::Store(err) => match err {
                StoreError::BadRequest(m)
                | StoreError::Forbidden(m)
                | StoreError::NotFound(m)
                | StoreError::Conflict(m)
                | StoreError::Internal(m) => m,
            },
        }
    }
}

pub(super) fn lexical_abs(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from("/")
    } else {
        out
    }
}

pub(super) fn folder_place_key(dir: &Path) -> String {
    let resolved = fs::canonicalize(dir).unwrap_or_else(|_| lexical_abs(dir));
    resolved.to_string_lossy().into_owned()
}

pub(super) fn server_place_key(tower: &Tower) -> String {
    if !tower.place_key.is_empty() {
        return tower.place_key.clone();
    }
    let fallback = tower.space_folder.as_deref().unwrap_or(&tower.place_path);
    folder_place_key(Path::new(fallback))
}

pub(super) fn folder_held_message(workspace_id: &str, place_key: &str) -> String {
    format!(
        "this folder's tower is already open in workspace {workspace_id} (if its session ended, close that workspace or its tower terminal in Herdr and open a new tower, or run `airport tower release {place_key}` in a plain terminal)"
    )
}

pub(super) fn folder_held_by_tower_message(tower_id: &str, place_key: &str) -> String {
    format!(
        "this folder's tower is already held by tower {tower_id} (if its session ended, close its tower terminal in Herdr and open a new tower, or run `airport tower release {place_key}` in a plain terminal)"
    )
}

pub(super) fn folder_held_message_for(
    workspace_id: Option<&str>,
    tower_id: &str,
    place_key: &str,
) -> String {
    match workspace_id {
        Some(ws) => folder_held_message(ws, place_key),
        None => folder_held_by_tower_message(tower_id, place_key),
    }
}

pub(super) fn is_claim_stale(
    claim: &FolderClaim,
    known: &HashMap<String, Tower>,
    spaces: &[AppSpace],
    live: &HashMap<String, Terminal>,
    now_ms: i64,
) -> bool {
    let tower = known.get(&claim.tower_id);
    let Some(controller) = tower.and_then(|t| t.controller.as_ref()) else {
        return now_ms - claim.claimed_at >= CLAIM_IN_FLIGHT_MS;
    };
    if live
        .get(&controller.terminal)
        .is_some_and(|info| info.state == TerminalState::Live)
    {
        return false;
    }
    let Some(ws_id) = tower.and_then(|t| t.workspace_id.as_deref()) else {
        return if claim.claimed_at > controller.launched {
            now_ms - claim.claimed_at >= CLAIM_IN_FLIGHT_MS
        } else {
            true
        };
    };
    // Fail closed: treat any workspace not explicitly on another machine as the holder's listing.
    let Some(space) = spaces
        .iter()
        .find(|candidate| !matches!(candidate.machine, Some(Some(_))) && candidate.id == ws_id)
    else {
        return true;
    };
    !space.tabs.iter().any(|tab| {
        tab.terminals
            .iter()
            .any(|each| each.terminal == controller.terminal)
    })
}

pub(super) fn ensure_folder_available(
    state: &AppState,
    place_key: &str,
    exclude_workspace: Option<&str>,
    spaces: &[AppSpace],
    known: &HashMap<String, Tower>,
    live: &HashMap<String, Terminal>,
    now_ms: i64,
) -> Result<Option<String>, OpenError> {
    let claims = towers_store::list_folder_claims(&state.store, Some(place_key))?;
    let mut held_token = None;
    for claim in claims {
        let claim_ws = known
            .get(&claim.tower_id)
            .and_then(|t| t.workspace_id.as_deref());
        if exclude_workspace.is_some() && claim_ws == exclude_workspace {
            held_token = Some(claim.token_id);
            continue;
        }
        if is_claim_stale(&claim, known, spaces, live, now_ms) {
            towers_store::release_folder_claim(
                &state.store,
                &claim.tower_id,
                Some(&claim.token_id),
            )?;
            continue;
        }
        return Err(OpenError::FolderClaimed(folder_held_message_for(
            claim_ws,
            &claim.tower_id,
            &claim.place_key,
        )));
    }
    Ok(held_token)
}

#[derive(Debug)]
pub(super) struct ClaimTicket {
    pub(super) token_file: PathBuf,
    pub(super) token_id: String,
    pub(super) minted_here: bool,
    pub(super) claimed_here: bool,
}

fn read_link_target(link: &Path) -> io::Result<Option<PathBuf>> {
    match fs::read_link(link) {
        Ok(target) => Ok(Some(target)),
        Err(e)
            if e.kind() == io::ErrorKind::NotFound || e.kind() == io::ErrorKind::InvalidInput =>
        {
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

fn atomic_symlink(target: &Path, link_path: &Path) -> io::Result<()> {
    if let Some(parent) = link_path.parent() {
        let mut b = fs::DirBuilder::new();
        b.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
        b.create(parent)?;
    }
    let tmp = link_path.with_extension(format!("token.tmp.{}", std::process::id()));
    let _ = fs::remove_file(&tmp);
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, &tmp)?;
    fs::rename(&tmp, link_path)
}

fn token_id_from_target(target: &Path) -> Option<String> {
    target
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.strip_suffix(".tok").unwrap_or(n).to_string())
}

pub(super) fn rollback_claim(
    state: &AppState,
    p: &SpacePaths,
    tower_id: &str,
    claimed: &ClaimTicket,
    release_if_reused: bool,
) {
    let token_link = p.dir.join("controller.token");
    if claimed.minted_here {
        let human = AuthIdentity {
            role: TokenRole::Human,
            tower_id: None,
            flight_id: None,
            terminal_key: None,
        };
        let _ = auth_store::revoke_token(&state.store, &claimed.token_id, &human);
        state.connections.close_token(&claimed.token_id);
        let _ = fs::remove_file(token_link);
        return;
    }
    if release_if_reused && claimed.claimed_here {
        let _ = towers_store::release_folder_claim(&state.store, tower_id, Some(&claimed.token_id));
    }
}

pub(super) fn claim_before_open(
    state: &AppState,
    p: &SpacePaths,
    tower: &Tower,
    held_token_id: Option<&str>,
) -> Result<ClaimTicket, OpenError> {
    let token_link = p.dir.join("controller.token");
    let link_before =
        read_link_target(&token_link).map_err(|e| OpenError::Internal(e.to_string()))?;

    let existing_active = link_before
        .as_deref()
        .filter(|target| target.exists())
        .and_then(token_id_from_target)
        .and_then(|tid| {
            let active = auth_store::list_tokens(&state.store).ok()?;
            active
                .into_iter()
                .any(|t| {
                    t.token_id == tid
                        && t.role == TokenRole::Controller
                        && t.tower_id.as_deref() == Some(tower.id.as_str())
                })
                .then_some(tid)
        });

    let (token_id, minted_here) = match existing_active {
        Some(tid) => (tid, false),
        None => {
            let minted = auth_store::mint_token(
                &state.store,
                MintTokenRequest {
                    role: TokenRole::Controller,
                    tower_id: Some(tower.id.clone()),
                    flight_id: None,
                    terminal_key: Some(format!("controller:{}", tower.id)),
                },
            )?;
            if let Err(err) = atomic_symlink(Path::new(&minted.token_file), &token_link) {
                let human = AuthIdentity {
                    role: TokenRole::Human,
                    tower_id: None,
                    flight_id: None,
                    terminal_key: None,
                };
                let _ = auth_store::revoke_token(&state.store, &minted.token_id, &human);
                return Err(OpenError::Internal(err.to_string()));
            }
            (minted.token_id, true)
        }
    };

    let claimed_here = minted_here || held_token_id != Some(token_id.as_str());
    let mut claimed = ClaimTicket {
        token_file: token_link,
        token_id: token_id.clone(),
        minted_here,
        claimed_here,
    };

    let claim_res = match towers_store::claim_folder(&state.store, &tower.id, &token_id) {
        Ok(outcome) => outcome,
        Err(err) => {
            rollback_claim(state, p, &tower.id, &claimed, false);
            return Err(err.into());
        }
    };
    match claim_res {
        ClaimOutcome::Claimed(_) => Ok(claimed),
        ClaimOutcome::Held(cur) => {
            let claims = match towers_store::list_folder_claims(
                &state.store,
                Some(&server_place_key(tower)),
            ) {
                Ok(c) => c,
                Err(err) => {
                    rollback_claim(state, p, &tower.id, &claimed, false);
                    return Err(err.into());
                }
            };
            if let Some(existing) = claims.first()
                && existing.tower_id == tower.id
                && existing.token_id != token_id
            {
                if let Err(err) = towers_store::release_folder_claim(
                    &state.store,
                    &tower.id,
                    Some(&existing.token_id),
                ) {
                    rollback_claim(state, p, &tower.id, &claimed, false);
                    return Err(err.into());
                }
                match towers_store::claim_folder(&state.store, &tower.id, &token_id) {
                    Ok(ClaimOutcome::Claimed(_)) => {
                        claimed.claimed_here = true;
                        return Ok(claimed);
                    }
                    Ok(ClaimOutcome::Held(other)) => {
                        rollback_claim(state, p, &tower.id, &claimed, false);
                        return Err(OpenError::FolderClaimed(folder_held_message_for(
                            other.workspace_id.as_deref(),
                            &other.tower_id,
                            &other.place_key,
                        )));
                    }
                    Ok(ClaimOutcome::TokenRevoked) => {
                        rollback_claim(state, p, &tower.id, &claimed, false);
                        return Err(OpenError::Internal("controller token was revoked".into()));
                    }
                    Err(err) => {
                        rollback_claim(state, p, &tower.id, &claimed, false);
                        return Err(err.into());
                    }
                }
            }
            rollback_claim(state, p, &tower.id, &claimed, false);
            Err(OpenError::FolderClaimed(folder_held_message_for(
                cur.workspace_id.as_deref(),
                &cur.tower_id,
                &cur.place_key,
            )))
        }
        ClaimOutcome::TokenRevoked => {
            rollback_claim(state, p, &tower.id, &claimed, false);
            Err(OpenError::Internal("controller token was revoked".into()))
        }
    }
}
