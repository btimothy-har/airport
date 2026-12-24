//! Folder claim availability, stale-claim release, controller token symlinks, and rollback for `open_tower`.

use crate::agents::towers::store::{self as towers_store, ClaimOutcome};
use crate::auth::{AuthIdentity, TokenRole, store as auth_store};
use crate::contract::api_error;
use crate::routes::{AppState, map_err};
use crate::store::StoreError;
use airport_machine::claims::{folder_held_message_for, server_place_key};
use airport_machine::controller::SpacePaths;
use airport_machine::herdr_app::AppSpace;
use airport_machine::host::atomic_symlink;
use airport_machine::{Terminal, TerminalState};
use airport_protocol::{FolderClaim, MintTokenRequest, Tower};
use axum::http::StatusCode;
use axum::response::Response;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::{fs, io};
#[derive(Debug)]
pub(super) enum OpenError {
    BadRequest(String),
    Conflict(String),
    FolderClaimed(String),
    HerdrUnavailable(Option<String>),
    HerdrApp(String),
    WorktreeFailed(String),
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
            Self::Conflict(msg) => api_error(StatusCode::CONFLICT, "conflict", msg),
            Self::FolderClaimed(msg) => api_error(StatusCode::CONFLICT, "folder_claimed", msg),
            Self::HerdrUnavailable(None) => crate::machine::live::herdr_unavailable(),
            Self::HerdrUnavailable(Some(msg)) => {
                api_error(StatusCode::SERVICE_UNAVAILABLE, "herdr_unavailable", msg)
            }
            Self::HerdrApp(msg) => api_error(StatusCode::BAD_GATEWAY, "herdr_app_error", msg),
            Self::WorktreeFailed(msg) => api_error(StatusCode::BAD_GATEWAY, "worktree_failed", msg),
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
            | Self::Conflict(m)
            | Self::FolderClaimed(m)
            | Self::HerdrApp(m)
            | Self::WorktreeFailed(m)
            | Self::Internal(m) => m,
            Self::HerdrUnavailable(Some(m)) => m,
            Self::HerdrUnavailable(None) => "cannot reach Herdr core: try again shortly",
            Self::Store(err) => match err {
                StoreError::BadRequest(m)
                | StoreError::Forbidden(m)
                | StoreError::NotFound(m)
                | StoreError::Conflict(m)
                | StoreError::Internal(m) => m,
            },
        }
    }

    pub(super) fn with_message(self, msg: String) -> Self {
        match self {
            Self::BadRequest(_) => Self::BadRequest(msg),
            Self::Conflict(_) => Self::Conflict(msg),
            Self::FolderClaimed(_) => Self::FolderClaimed(msg),
            Self::HerdrUnavailable(_) => Self::HerdrUnavailable(Some(msg)),
            Self::HerdrApp(_) => Self::HerdrApp(msg),
            Self::WorktreeFailed(_) => Self::WorktreeFailed(msg),
            Self::Internal(_) => Self::Internal(msg),
            Self::Store(err) => Self::Store(match err {
                StoreError::BadRequest(_) => StoreError::BadRequest(msg),
                StoreError::Forbidden(_) => StoreError::Forbidden(msg),
                StoreError::NotFound(_) => StoreError::NotFound(msg),
                StoreError::Conflict(_) => StoreError::Conflict(msg),
                StoreError::Internal(_) => StoreError::Internal(msg),
            }),
        }
    }
}

pub(super) fn is_claim_stale(
    claim: &FolderClaim,
    known: &HashMap<String, Tower>,
    spaces: &[AppSpace],
    live: &HashMap<String, Terminal>,
    now_ms: i64,
) -> bool {
    airport_machine::claims::is_claim_stale(
        claim,
        known.get(&claim.tower_id),
        spaces,
        |term| {
            crate::machine::live::controller_terminal(live, &claim.tower_id, term)
                .is_some_and(|info| info.state == TerminalState::Live)
        },
        now_ms,
    )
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
            agent_id: None,
            tower_id: None,
            flight_id: None,
            flight_callsign: None,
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
                    agent_id: None,
                    tower_id: Some(tower.id.clone()),
                    flight_id: None,
                },
            )?;
            if let Err(err) = atomic_symlink(Path::new(&minted.token_file), &token_link) {
                let human = AuthIdentity {
                    role: TokenRole::Human,
                    agent_id: None,
                    tower_id: None,
                    flight_id: None,
                    flight_callsign: None,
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

#[cfg(test)]
#[path = "open_tower_claims_tests.rs"]
mod tests;
