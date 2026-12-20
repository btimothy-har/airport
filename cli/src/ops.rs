//! Shared flight-operations dispatcher, matching `program/flights/ops.ts`.

use crate::herdr::space_of;
use crate::http::{HttpClient, ServerConfig, encode_segment};
use crate::run::CommandRunner;
use crate::{AirportError, Env};
use airport_protocol::{FlightListResponse, FlightRecord, Tower};

pub struct TowerContext {
    pub space: String,
    pub tower: Tower,
    pub caller: HttpClient,
    pub flights: Vec<FlightRecord>,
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

/// Resolves the workspace via `space_of`, checks the tower exists, and loads its flights.
/// Callers run the flight/agent-shell/outside-session guards before invoking this.
pub fn run_flight_op<F>(
    runner: &dyn CommandRunner,
    env: &dyn Env,
    body: F,
) -> Result<String, AirportError>
where
    F: FnOnce(&ServerConfig, &TowerContext) -> Result<String, AirportError>,
{
    let space = space_of(runner, env)?;
    let cfg = ServerConfig::require_from_env(env)?;
    let caller = cfg.caller_client(env, &space)?;
    let tower_path = format!("/api/v1/towers/{}", encode_segment(&space));
    let tower: Tower = match caller.request_json("GET", &tower_path, true) {
        Ok(t) => t,
        Err(err) if err.status == 404 => {
            return Err(AirportError::new("this workspace has no tower yet"));
        }
        Err(err) => return Err(AirportError::new(err.message)),
    };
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
