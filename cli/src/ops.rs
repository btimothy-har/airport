//! Shared flight-operations dispatcher, matching `program/flights/ops.ts`.

use crate::herdr::space_of;
use crate::http::{ServerConfig, encode_segment};
use crate::run::CommandRunner;
use crate::{AirportError, Env, guards};
use airport_protocol::{FlightListResponse, FlightRecord, Tower};

#[derive(Debug, Clone)]
pub struct TowerContext {
    pub space: String,
    pub tower: Tower,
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

/// Runs flight-op guards, resolves the workspace via `space_of`, and loads the tower and its
/// flights from the server.
pub fn run_flight_op<F>(
    op: &str,
    runner: &dyn CommandRunner,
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
        flights: listed.flights,
    };
    body(&cfg, &ctx)
}
