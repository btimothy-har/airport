//! Shared flight-operations dispatcher.

use crate::AirportError;
use crate::auth::is_flight_env;
use crate::herdr::space_of;
use crate::http::{HttpClient, ServerConfig, Transport, encode_segment};
use airport_machine::run::CommandRunner;
use airport_machine::{Clock, Env};
use airport_protocol::{FlightListResponse, FlightRecord, Tower, TowerListResponse};

pub struct TowerContext {
    pub space: String,
    pub tower: Tower,
    pub caller: HttpClient,
    pub flights: Vec<FlightRecord>,
}

type Res<T> = Result<T, AirportError>;
const NO_TOWER: &str = "this workspace has no tower yet";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TowerTarget {
    TowerId(String),
    WorkspaceId(String),
}

impl TowerTarget {
    pub fn tower<T: Transport, C: Clock>(&self, c: &HttpClient<T, C>) -> Res<Tower> {
        match self {
            Self::TowerId(id) => get_tower(c, id)?,
            Self::WorkspaceId(ws) => resolve_tower_for_workspace(c, ws)?,
        }
        .ok_or_else(|| AirportError::new(NO_TOWER))
    }

    pub fn tower_id<T: Transport, C: Clock>(&self, c: &HttpClient<T, C>) -> Res<String> {
        match self {
            Self::TowerId(id) => Ok(id.clone()),
            Self::WorkspaceId(ws) => resolve_tower_for_workspace(c, ws)?
                .map(|t| t.id)
                .ok_or_else(|| AirportError::new(NO_TOWER)),
        }
    }
}

/// Inside a controller or flight session, returns `AIRPORT_SPACE` directly as the tower id.
pub fn session_tower_id(env: &dyn Env) -> Option<String> {
    let role = env.get("AIRPORT_ROLE");
    let session = is_flight_env(env) || matches!(role.as_deref(), Some("controller" | "flight"));
    session
        .then(|| env.get("AIRPORT_SPACE").filter(|s| !s.is_empty()))
        .flatten()
}

/// Returns the attached Herdr workspace id, falling back to `tower.id` when not a `tw_` id.
pub fn workspace_of(tower: &Tower) -> Option<&str> {
    tower
        .workspace_id
        .as_deref()
        .or_else(|| (!tower.id.starts_with("tw_")).then_some(&tower.id))
}

pub fn resolve_tower_target(runner: &dyn CommandRunner, env: &dyn Env) -> Res<TowerTarget> {
    if let Some(id) = session_tower_id(env) {
        return Ok(TowerTarget::TowerId(id));
    }
    if is_flight_env(env) {
        return Err(AirportError::new(
            "no tower here: run this in a terminal of a Herdr workspace",
        ));
    }
    Ok(TowerTarget::WorkspaceId(space_of(runner, env)?))
}

fn find_by_ws<T: Transport, C: Clock>(c: &HttpClient<T, C>, ws: &str) -> Res<Option<Tower>> {
    let p = format!("/api/v1/towers?workspace_id={}", encode_segment(ws));
    let r: TowerListResponse = c
        .request_json("GET", &p, true)
        .map_err(|e| AirportError::new(e.message))?;
    Ok(r.towers
        .into_iter()
        .find(|t| t.workspace_id.as_deref() == Some(ws)))
}

fn get_tower<T: Transport, C: Clock>(c: &HttpClient<T, C>, id: &str) -> Res<Option<Tower>> {
    let p = format!("/api/v1/towers/{}", encode_segment(id));
    match c.request_json("GET", &p, true) {
        Ok(t) => Ok(Some(t)),
        Err(e) if e.status == 404 => Ok(None),
        Err(e) => Err(AirportError::new(e.message)),
    }
}

/// Resolves the active tower for `ws`, falling back to `/towers/<ws>` only for active non-`tw_`
/// towers with `workspace_id: None`.
pub fn resolve_tower_for_workspace<T: Transport, C: Clock>(
    c: &HttpClient<T, C>,
    ws: &str,
) -> Res<Option<Tower>> {
    if let Some(t) = find_by_ws(c, ws)? {
        return Ok(Some(t));
    }
    if ws.starts_with("tw_") {
        return Ok(None);
    }
    Ok(get_tower(c, ws)?
        .filter(|t| !t.id.starts_with("tw_") && t.workspace_id.is_none() && t.ended_at.is_none()))
}

/// Finds an explicit `<id>` by `workspace_id` first, then by `tower_id`.
pub fn find_tower_by_ref<T: Transport, C: Clock>(
    c: &HttpClient<T, C>,
    id: &str,
) -> Res<Option<Tower>> {
    if let Some(t) = find_by_ws(c, id)? {
        return Ok(Some(t));
    }
    get_tower(c, id)
}

/// Resolves an explicit `<id>` by `workspace_id` first, then by `tower_id`.
pub fn resolve_tower_by_ref<T: Transport, C: Clock>(c: &HttpClient<T, C>, id: &str) -> Res<Tower> {
    find_tower_by_ref(c, id)?.ok_or_else(|| AirportError::new(NO_TOWER))
}
pub fn flight_of<'a>(
    flights: &'a [FlightRecord],
    id: &str,
) -> Result<&'a FlightRecord, AirportError> {
    flights
        .iter()
        .find(|f| f.id == id)
        .ok_or_else(|| AirportError::new(format!("no flight {id}")))
}

/// Resolves the tower, checks it exists, and loads its flights.
/// Callers run the flight/agent-shell/outside-session guards before invoking this.
pub fn run_flight_op<F>(
    runner: &dyn CommandRunner,
    env: &dyn Env,
    body: F,
) -> Result<String, AirportError>
where
    F: FnOnce(&ServerConfig, &TowerContext) -> Result<String, AirportError>,
{
    let target = resolve_tower_target(runner, env)?;
    let cfg = ServerConfig::require_from_env(env)?;
    let caller = cfg.caller_client(env, "")?;
    let tower = target.tower(&caller)?;
    let space = tower.id.clone();
    let tower_path = format!("/api/v1/towers/{}", encode_segment(&space));
    let listed: FlightListResponse = caller
        .request_json("GET", &format!("{tower_path}/flights"), true)
        .map_err(|e| AirportError::new(e.message))?;
    let ctx = TowerContext {
        space,
        tower,
        caller,
        flights: listed.flights,
    };
    body(&cfg, &ctx)
}

#[cfg(test)]
#[path = "ops_gap_tests.rs"]
mod gap_tests;
