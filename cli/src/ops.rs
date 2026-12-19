//! Shared flight-operations dispatcher, matching `program/flights/ops.ts`.

use crate::herdr::{Runner, space_of};
use crate::http::{ServerConfig, encode_segment};
use crate::{AirportError, Env, guards};
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
pub struct TowerRecord {
    pub id: String,
    pub place_key: String,
    pub place_path: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FlightSummary {
    pub id: String,
    pub terminal: String,
    pub launched: i64,
}

#[derive(Deserialize)]
struct FlightList {
    flights: Vec<FlightSummary>,
}

#[derive(Debug, Clone)]
pub struct TowerContext {
    pub space: String,
    pub tower: TowerRecord,
    pub flights: Vec<FlightSummary>,
}

pub fn flight_of<'a>(
    flights: &'a [FlightSummary],
    id: &str,
) -> Result<&'a FlightSummary, AirportError> {
    flights
        .iter()
        .find(|f| f.id == id)
        .ok_or_else(|| AirportError::new(format!("no flight {id}")))
}

/// Runs flight-op guards, resolves the workspace via `space_of`, and loads the tower and its
/// flights from the server so each flight command (`flightplan`, `send`, `status`, `sessions`,
/// `start`, `close`, `new`, `assign`) shares one entry point.
pub fn run_flight_op<F>(
    op: &str,
    runner: &dyn Runner,
    env: &dyn Env,
    body: F,
) -> Result<String, AirportError>
where
    F: FnOnce(&ServerConfig, &TowerContext) -> Result<String, AirportError>,
{
    guards::refuse_from_flight(op, env)?;
    guards::refuse_change_in_agent_shell(op, env)?;
    guards::refuse_outside_session(op, env)?;

    let space = space_of(runner, env)?;
    let cfg = ServerConfig::require_from_env(env)?;
    let caller = cfg.caller_client(env, &space)?;
    let tower_path = format!("/api/v1/towers/{}", encode_segment(&space));
    let tower: TowerRecord = match caller.request_json("GET", &tower_path, true) {
        Ok(t) => t,
        Err(err) if err.status == 404 => {
            return Err(AirportError::new("this workspace has no tower yet"));
        }
        Err(err) => return Err(AirportError::new(err.message)),
    };
    let listed: FlightList = caller
        .request_json("GET", &format!("{tower_path}/flights"), true)
        .map_err(|e| AirportError::new(e.message))?;
    let ctx = TowerContext {
        space,
        tower,
        flights: listed.flights,
    };
    body(&cfg, &ctx)
}
