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
