//! Folder claims, stale-claim release, and `airport tower release [<folder>]`,
//! matching `program/tower/folder-claim.ts` and the folder-claim slice of `program/server-store.ts`.

use crate::auth::{airport_home, is_local_space_id};
use crate::guards;
use crate::herdr::{self, TerminalInfo};
use crate::http::{
    ClientError, HttpClient, ServerConfig, Transport, encode_segment, parse_error_response,
};
use crate::places::{SERVER_OLDER_MESSAGE, folder_place_key, lexical_abs};
use crate::run::CommandRunner;
use crate::tower::types::AppSpace;
use crate::{AirportError, Clock, Env};
use airport_protocol::{FolderClaim, FolderClaimConflictResponse, FolderClaimListResponse, Tower};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::{fs, io};

/// How long an unrecorded-controller claim counts as in-flight before it may be freed as stale.
pub const CLAIM_IN_FLIGHT_MS: i64 = 30_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FolderClaimErrorKind {
    FolderClaimed,
    ServerOlder,
    Forbidden,
    Conflict,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderClaimError {
    pub kind: FolderClaimErrorKind,
    pub message: String,
}

impl FolderClaimError {
    fn new(kind: FolderClaimErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub fn folder_claimed(message: impl Into<String>) -> Self {
        Self::new(FolderClaimErrorKind::FolderClaimed, message)
    }

    pub fn server_older() -> Self {
        Self::new(FolderClaimErrorKind::ServerOlder, SERVER_OLDER_MESSAGE)
    }

    pub fn other(message: impl Into<String>) -> Self {
        Self::new(FolderClaimErrorKind::Other, message)
    }
}

impl From<FolderClaimError> for AirportError {
    fn from(err: FolderClaimError) -> Self {
        AirportError::new(err.message)
    }
}

impl From<ClientError> for FolderClaimError {
    fn from(err: ClientError) -> Self {
        let kind = match err.status {
            403 => FolderClaimErrorKind::Forbidden,
            409 => FolderClaimErrorKind::Conflict,
            _ => FolderClaimErrorKind::Other,
        };
        Self::new(kind, err.message)
    }
}

impl From<AirportError> for FolderClaimError {
    fn from(err: AirportError) -> Self {
        Self::other(err.message)
    }
}

#[derive(Debug, Clone, Default)]
pub struct KnownTowerEntry {
    pub tower: Option<Tower>,
    pub error: Option<String>,
}

/// Refusal text when a folder's tower claim is held by another workspace.
pub fn folder_held_message(tower_id: &str, place_key: &str) -> String {
    format!(
        "this folder's tower is already open in workspace {tower_id} (if its session ended, close that workspace or its tower terminal in Herdr and open a new tower, or run `airport tower release {place_key}` in a plain terminal)"
    )
}

/// Reads `hc ls --all --json` for stale-claim checks; returns `None` on any error so cleanup fails closed.
pub fn read_live_terminals(runner: &dyn CommandRunner) -> Option<HashMap<String, TerminalInfo>> {
    herdr::live_terminals(runner).ok()
}

/// Whether `claim` is demonstrably stale: fails closed (`false`) when `hc ls --all` is unavailable or
/// reports the holder's controller terminal `live`, when that terminal still sits in a tab of the
/// holder's listed workspace, or when the holder has no recorded controller yet and its claim is
/// younger than `CLAIM_IN_FLIGHT_MS`.
pub fn is_claim_stale(
    claim: &FolderClaim,
    known: &HashMap<String, KnownTowerEntry>,
    spaces: &[AppSpace],
    live: Option<&HashMap<String, TerminalInfo>>,
    now_ms: i64,
) -> bool {
    let Some(live) = live else {
        return false;
    };
    let entry = known.get(&claim.tower_id);
    if entry.and_then(|e| e.error.as_ref()).is_some() {
        return false;
    }
    let Some(controller) = entry
        .and_then(|e| e.tower.as_ref())
        .and_then(|t| t.controller.as_ref())
    else {
        return now_ms - claim.claimed_at >= CLAIM_IN_FLIGHT_MS;
    };
    if live
        .get(&controller.terminal)
        .is_some_and(|info| info.state == "live")
    {
        return false;
    }
    // Fail closed: treat any workspace not explicitly on another machine as the holder's listing,
    // so a listing that omits `machine` still keeps the claim while its tab holds the terminal.
    let Some(space) = spaces.iter().find(|candidate| {
        !matches!(candidate.machine, Some(Some(_))) && candidate.id == claim.tower_id
    }) else {
        return true;
    };
    !space.tabs.iter().any(|tab| {
        tab.terminals
            .iter()
            .any(|each| each.terminal == controller.terminal)
    })
}

pub fn list_folder_claims<T: Transport, C: Clock>(
    admin: &HttpClient<T, C>,
    place_key: Option<&str>,
) -> Result<Vec<FolderClaim>, FolderClaimError> {
    let path = match place_key {
        Some(key) => format!("/api/v1/folder-claims?place_key={}", encode_segment(key)),
        None => "/api/v1/folder-claims".to_string(),
    };
    let resp: FolderClaimListResponse = admin.request_json("GET", &path, true).map_err(|err| {
        if err.status == 404 {
            FolderClaimError::server_older()
        } else {
            FolderClaimError::from(err)
        }
    })?;
    Ok(resp.claims)
}

pub fn claim_folder<T: Transport, C: Clock>(
    controller: &HttpClient<T, C>,
    space: &str,
) -> Result<FolderClaim, FolderClaimError> {
    let path = format!("/api/v1/towers/{}/claim", encode_segment(space));
    let resp = controller.send_raw("POST", &path, None, true)?;
    if (200..300).contains(&resp.status) {
        return serde_json::from_str(&resp.body)
            .map_err(|e| FolderClaimError::other(e.to_string()));
    }
    if resp.status == 409
        && let Ok(conflict) = serde_json::from_str::<FolderClaimConflictResponse>(&resp.body)
        && conflict.error == "folder_claimed"
    {
        return Err(FolderClaimError::folder_claimed(folder_held_message(
            &conflict.claim.tower_id,
            &conflict.claim.place_key,
        )));
    }
    let err = parse_error_response(resp.status, &resp.reason, &resp.body);
    if err.status == 404 && err.code != "not_found" {
        return Err(FolderClaimError::server_older());
    }
    Err(FolderClaimError::from(err))
}

pub fn release_folder_claim<T: Transport, C: Clock>(
    admin: &HttpClient<T, C>,
    space: &str,
    expected_token_id: Option<&str>,
) -> Result<(), FolderClaimError> {
    let mut path = format!("/api/v1/towers/{}/claim", encode_segment(space));
    if let Some(tok) = expected_token_id {
        path.push_str("?expected_token_id=");
        path.push_str(&encode_segment(tok));
    }
    let _: () = admin.request_json("DELETE", &path, true)?;
    Ok(())
}

/// Revokes a tower's controller token (clearing its folder claim atomically on the server);
/// if the token is already gone (404), falls back to CAS-releasing the claim, then removes
/// `<home>/spaces/<space>/controller.token`.
pub fn revoke_controller_token<T: Transport, C: Clock>(
    admin: &HttpClient<T, C>,
    home: &Path,
    space: &str,
    token_id: &str,
) -> Result<(), FolderClaimError> {
    let token_path = format!("/api/v1/tokens/{}", encode_segment(token_id));
    match admin.request_json::<()>("DELETE", &token_path, true) {
        Ok(()) => {}
        Err(err) if err.status == 404 => release_folder_claim(admin, space, Some(token_id))?,
        Err(err) => return Err(FolderClaimError::from(err)),
    }
    if !is_local_space_id(space) {
        return Err(FolderClaimError::other(format!(
            "not a local workspace id: {space}"
        )));
    }
    let link = home.join("spaces").join(space).join("controller.token");
    if let Err(err) = fs::remove_file(&link)
        && err.kind() != io::ErrorKind::NotFound
    {
        return Err(FolderClaimError::other(err.to_string()));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn ensure_folder_available<T: Transport, C: Clock, F>(
    admin: &HttpClient<T, C>,
    place_key: &str,
    space_id: Option<&str>,
    spaces: &[AppSpace],
    known: &HashMap<String, KnownTowerEntry>,
    resolve_live: F,
    earlier: Option<&str>,
    now_ms: i64,
) -> Result<Option<String>, FolderClaimError>
where
    F: FnOnce() -> Option<HashMap<String, TerminalInfo>>,
{
    let claims = list_folder_claims(admin, Some(place_key))?;
    let Some(claim) = claims.first() else {
        return Ok(None);
    };
    if space_id == Some(claim.tower_id.as_str()) {
        return Ok(Some(claim.token_id.clone()));
    }
    if earlier == Some(claim.tower_id.as_str())
        || is_claim_stale(claim, known, spaces, resolve_live().as_ref(), now_ms)
    {
        release_folder_claim(admin, &claim.tower_id, Some(&claim.token_id))?;
        return Ok(None);
    }
    Err(FolderClaimError::folder_claimed(folder_held_message(
        &claim.tower_id,
        &claim.place_key,
    )))
}

fn resolve_folder_arg(
    cwd: Option<&Path>,
    folder_arg: Option<&str>,
) -> Result<PathBuf, AirportError> {
    let base = match cwd {
        Some(dir) => dir.to_path_buf(),
        None => std::env::current_dir().map_err(|e| AirportError::new(e.to_string()))?,
    };
    let joined = match folder_arg {
        Some(arg) => base.join(arg),
        None => base,
    };
    Ok(lexical_abs(&joined))
}

pub fn release_folder_by_hand(
    env: &dyn Env,
    cwd: Option<&Path>,
    folder_arg: Option<&str>,
) -> Result<String, AirportError> {
    guards::refuse_as_agent(
        env,
        "airport tower release runs in a plain terminal, not in a controller's or flight's session",
    )?;
    let cfg = ServerConfig::require_from_env(env).map_err(|err| {
        if err.message == "server URL is not configured" {
            AirportError::new("folder claims are only used in server mode")
        } else {
            err
        }
    })?;
    let admin = cfg.admin_client(env)?;
    let home = airport_home(env)?;
    let place_key = folder_place_key(&resolve_folder_arg(cwd, folder_arg)?);
    let claims = list_folder_claims(&admin, Some(&place_key))?;
    let Some(claim) = claims.first() else {
        let all = list_folder_claims(&admin, None)?;
        if all.is_empty() {
            return Ok(format!("no tower holds {place_key}"));
        }
        let held = all
            .iter()
            .map(|e| format!("- {} (workspace {})", e.place_key, e.tower_id))
            .collect::<Vec<_>>()
            .join("\n");
        return Ok(format!("no tower holds {place_key}\nHeld folders:\n{held}"));
    };
    revoke_controller_token(&admin, &home, &claim.tower_id, &claim.token_id)?;
    Ok(format!(
        "Released folder {place_key} (was held by tower {}) and revoked its controller token.",
        claim.tower_id
    ))
}

pub fn run_tower(
    args: &[String],
    env: &dyn Env,
    cwd: Option<&Path>,
) -> Result<Vec<String>, AirportError> {
    if args.first().map(String::as_str) != Some("release") || args.len() > 2 {
        return Err(AirportError::new("tower needs release [<folder>]"));
    }
    let out = release_folder_by_hand(env, cwd, args.get(1).map(String::as_str))?;
    Ok(vec![out])
}
