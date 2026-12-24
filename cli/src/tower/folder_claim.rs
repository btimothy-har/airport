//! Folder claim inspection/release and `airport tower release|end|flights [<folder>]`.

use crate::AirportError;
use crate::auth::airport_home;
use crate::guards;
use crate::http::{ClientError, HttpClient, RetryPolicy, ServerConfig, Transport, UreqTransport};
use crate::places::SERVER_OLDER_MESSAGE;
use crate::tower::tower_lock::{TOWER_LOCK_REFRESH_MS, TOWER_LOCK_STALE_MS, with_tower_lock};
use airport_machine::claims::{folder_place_key, lexical_abs};
use airport_machine::controller::is_local_space_id;
use airport_machine::text::encode_segment;
use airport_machine::{Clock, Env, SystemClock};
use airport_protocol::{
    EndTowerResponse, FlightListResponse, FolderClaim, FolderClaimListResponse, TowerListResponse,
};
use std::path::{Path, PathBuf};
use std::time::Duration;
use std::{fs, io};

const END_TOWER_TIMEOUT: Duration = Duration::from_secs(960);
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FolderClaimErrorKind {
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
            AirportError::new(
                "folder claims need an airport server: set AIRPORT_SERVER_URL or AIRPORT_SERVER_URL_FILE",
            )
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
            .map(|e| format!("- {} (tower {})", e.place_key, e.tower_id))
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
fn remove_if_present(path: &Path) -> Result<(), AirportError> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(AirportError::new(err.to_string())),
    }
}

pub fn end_tower_by_hand(
    env: &dyn Env,
    cwd: Option<&Path>,
    clock: &dyn Clock,
    folder_arg: Option<&str>,
) -> Result<String, AirportError> {
    guards::refuse_as_agent(
        env,
        "airport tower end runs in a plain terminal, not in a controller's or flight's session",
    )?;
    let cfg = ServerConfig::require_from_env(env)?;
    let base = cfg.admin_client(env)?;
    let admin = HttpClient::with_parts(
        UreqTransport::with_timeouts(Duration::from_secs(5), END_TOWER_TIMEOUT),
        SystemClock,
        cfg.base_url(),
        base.token_file().map(Path::to_path_buf),
        RetryPolicy::default(),
    );
    let home = airport_home(env)?;
    let place_key = folder_place_key(&resolve_folder_arg(cwd, folder_arg)?);
    with_tower_lock(
        &home,
        clock,
        TOWER_LOCK_STALE_MS,
        TOWER_LOCK_REFRESH_MS,
        || end_tower_with_client(&admin, &home, &place_key),
    )
}

pub(crate) fn end_tower_with_client<T: Transport, C: Clock>(
    admin: &HttpClient<T, C>,
    home: &Path,
    place_key: &str,
) -> Result<String, AirportError> {
    let list: TowerListResponse = admin
        .request_json(
            "GET",
            &format!("/api/v1/towers?place_key={}", encode_segment(place_key)),
            true,
        )
        .map_err(|e| AirportError::new(e.message))?;
    let Some(tower) = list.towers.into_iter().next() else {
        return Err(AirportError::new(format!(
            "no active tower for {place_key}"
        )));
    };
    let res: EndTowerResponse = admin
        .request_json(
            "POST",
            &format!("/api/v1/towers/{}/end", encode_segment(&tower.id)),
            true,
        )
        .map_err(|e| {
            if e.code == "timeout" {
                AirportError::new(format!(
                    "timed out waiting to end tower {} for {place_key}: the tower may have ended and its checkout may still be being saved ({})",
                    tower.id, e.message
                ))
            } else {
                AirportError::new(e.message)
            }
        })?;
    if is_local_space_id(&res.tower.id) {
        remove_if_present(
            &home
                .join("spaces")
                .join(&res.tower.id)
                .join("controller.token"),
        )?;
    }
    let mut summary = if res.released_tickets.is_empty() {
        format!("Ended tower {} for {place_key}.", res.tower.id)
    } else {
        let ids = res
            .released_tickets
            .iter()
            .map(|id| format!("#{id}"))
            .collect::<Vec<_>>()
            .join(", ");
        format!(
            "Ended tower {} for {place_key} (released tickets: {ids}).",
            res.tower.id
        )
    };
    if let Some(line) = res.checkout_line.as_deref().filter(|l| !l.is_empty()) {
        summary.push('\n');
        summary.push_str(line);
    }
    Ok(summary)
}

pub fn list_tower_flights(
    env: &dyn Env,
    cwd: Option<&Path>,
    folder_arg: Option<&str>,
) -> Result<Vec<String>, AirportError> {
    let client = ServerConfig::require_from_env(env)?.caller_client(env, "")?;
    let place_key = folder_place_key(&resolve_folder_arg(cwd, folder_arg)?);
    let list: TowerListResponse = client
        .request_json(
            "GET",
            &format!("/api/v1/towers?place_key={}", encode_segment(&place_key)),
            true,
        )
        .map_err(|e| AirportError::new(e.message))?;
    let Some(tower) = list.towers.into_iter().next() else {
        return Err(AirportError::new(format!(
            "no active tower for {place_key}"
        )));
    };
    let resp: FlightListResponse = client
        .request_json(
            "GET",
            &format!("/api/v1/towers/{}/flights", encode_segment(&tower.id)),
            true,
        )
        .map_err(|e| AirportError::new(e.message))?;
    if resp.flights.is_empty() {
        return Ok(vec!["No flights.".to_string()]);
    }
    let mut flights = resp.flights;
    flights.sort_by(|a, b| {
        a.callsign
            .as_str()
            .cmp(b.callsign.as_str())
            .then_with(|| a.id.as_str().cmp(b.id.as_str()))
    });
    Ok(flights
        .into_iter()
        .map(|f| format!("{}\t{}", f.callsign, f.id))
        .collect())
}

pub fn run_tower(
    args: &[String],
    env: &dyn Env,
    cwd: Option<&Path>,
    clock: &dyn Clock,
) -> Result<Vec<String>, AirportError> {
    let folder = args.get(1).map(String::as_str);
    match (args.first().map(String::as_str), args.len()) {
        (Some("release"), 1 | 2) => Ok(vec![release_folder_by_hand(env, cwd, folder)?]),
        (Some("end"), 1 | 2) => Ok(vec![end_tower_by_hand(env, cwd, clock, folder)?]),
        (Some("flights"), 1 | 2) => list_tower_flights(env, cwd, folder),
        _ => Err(AirportError::new(
            "tower needs release | end | flights [<folder>]",
        )),
    }
}
