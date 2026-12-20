//! `airport close <flight>` and `close_gone`, matching `program/flights/close-flight.ts`.

use crate::auth::{airport_home, user_home};
use crate::copies::{CopyContext, RandomUuid, Repo, WorkingCopy, remove_copy};
use crate::flight_state::{assigned_line, end_terminal, flight_omp, session_row};
use crate::herdr::{TerminalInfo, hc_json};
use crate::http::{ServerConfig, encode_segment};
use crate::launch::{release_all_tickets, revoke_flight_token};
use crate::new_flight::write_client;
use crate::ops::{TowerContext, flight_of};
use crate::run::CommandRunner;
use crate::sessions::{omp_sessions_folder, session_files};
use crate::status::assigned_tickets;
use crate::{AirportError, Clock, Env};
use airport_protocol::{FlightRecord, Tower, WorkingCopyRecord};
use serde::Deserialize;
use serde::de::IgnoredAny;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

pub const WORKSPACE_GONE: &str = "its tower's workspace is gone";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseGoneOutcome {
    Closed,
    Left,
}

fn working_copy_of(record: &WorkingCopyRecord) -> WorkingCopy {
    WorkingCopy {
        kind: record.kind,
        path: PathBuf::from(&record.path),
        branch: record.branch.clone(),
        base: record.base.clone(),
        subfolder: record.subfolder.clone(),
    }
}

fn remove_flight(
    cfg: &ServerConfig,
    env: &dyn Env,
    space: &str,
    flight_id: &str,
    expected_terminal: &str,
) -> Result<(), AirportError> {
    let writer = write_client(cfg, env, space)?;
    let path = format!(
        "/api/v1/towers/{}/flights/{}?expected_terminal={}",
        encode_segment(space),
        encode_segment(flight_id),
        encode_segment(expected_terminal)
    );
    writer
        .request_json::<IgnoredAny>("DELETE", &path, true)
        .map(|_| ())
        .map_err(|e| {
            if e.status == 409 {
                AirportError::new(format!(
                    "flight {flight_id} was started or closed by another command"
                ))
            } else {
                AirportError::new(e.message)
            }
        })
}

pub fn close(
    cfg: &ServerConfig,
    ctx: &TowerContext,
    id: &str,
    env: &dyn Env,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
    override_user_home: Option<&Path>,
) -> Result<String, AirportError> {
    let flight = flight_of(&ctx.flights, id)?;
    if let Some(left) = end_terminal(runner, &flight.terminal) {
        return Err(AirportError::new(format!(
            "flight {id}: terminal {} could not be ended ({left}): end it, then close again",
            flight.terminal
        )));
    }
    let home = airport_home(env)?;
    revoke_flight_token(cfg, env, &home, &ctx.space, id)?;

    let session = format!("{}/{id}@{}", ctx.space, flight.terminal);
    let row = session_row(&ctx.caller, &ctx.space, &session)?;
    let omp = flight_omp(
        &ctx.caller,
        &ctx.space,
        id,
        row.as_ref().and_then(|r| r.omp_session_id.as_deref()),
    )?;
    let released = release_all_tickets(cfg, env, &ctx.space, &session, "the flight was closed")?;
    remove_flight(cfg, env, &ctx.space, id, &flight.terminal)?;

    let uhome = match override_user_home {
        Some(p) => p.to_path_buf(),
        None => user_home(env)?,
    };
    let copy_ctx = CopyContext {
        runner,
        env,
        clock,
        uuid: &RandomUuid,
        user_home: uhome,
        shell: env
            .get("SHELL")
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "/bin/zsh".into()),
    };
    let copy_repo = Repo {
        main: PathBuf::from(&flight.repo.main),
        label: flight.repo.label.clone(),
    };
    let copy_line = if flight.copy.custom.as_deref().is_some_and(|c| !c.is_empty()) {
        format!(
            "Its working copy stays at {}: its place has no clean command in server mode",
            flight.copy.path
        )
    } else {
        remove_copy(&copy_ctx, &copy_repo, &working_copy_of(&flight.copy)).line
    };
    let file = omp.as_deref().and_then(|omp_id| {
        omp_sessions_folder(env, override_user_home)
            .ok()
            .and_then(|root| session_files(&root, &[omp_id]).remove(omp_id))
            .map(|p| p.display().to_string())
    });
    let assigned = assigned_tickets(&ctx.caller, &flight.terminal)?;

    let mut lines = vec![format!("closed {id}")];
    if !released.is_empty() {
        let ids = released
            .iter()
            .map(|n| format!("#{n}"))
            .collect::<Vec<_>>()
            .join(", ");
        lines.push(format!("Back in the queue: {ids}"));
    }
    if let Some(line) = assigned_line(&assigned, true) {
        lines.push(line);
    }
    if !copy_line.is_empty() {
        lines.push(copy_line);
    }
    if let Some(path) = file {
        lines.push(format!("Its session file: {path}"));
    }
    Ok(lines.join("\n"))
}

#[derive(Deserialize)]
struct TerminalGet {
    labels: Option<serde_json::Value>,
    argv: Option<serde_json::Value>,
}

/// Closes one flight of an earlier tower whose workspace is gone: ends its terminal when it is
/// still the flight's own, releases its claimed tickets, and removes the flight record. Leaves
/// live terminals with no `flight` label (`CloseGoneOutcome::Left`); does not kill gone or reused
/// terminal addresses. Never removes the working copy.
///
/// Precondition: the caller must already have established that the earlier tower's workspace is
/// gone (not listed by `herdr-app ls`, no shown terminal, controller not live, a successor tower
/// exists, and the gone-since confirmation window has elapsed); this function does not check that.
pub fn close_gone(
    cfg: &ServerConfig,
    env: &dyn Env,
    runner: &dyn CommandRunner,
    tower: &Tower,
    flight: &FlightRecord,
    live: &HashMap<String, TerminalInfo>,
    held: &HashSet<String>,
) -> Result<CloseGoneOutcome, AirportError> {
    let home = airport_home(env)?;
    let home_str = home.to_string_lossy();
    if live
        .get(&flight.terminal)
        .is_some_and(|i| i.state == "live")
        && !held.contains(&flight.terminal)
    {
        let reading = match hc_json::<TerminalGet>(runner, &["get", &flight.terminal, "--json"]) {
            Ok(v) => Some(v),
            Err(e) if e.kind.as_deref() == Some("not_found") => None,
            Err(e) => return Err(e.into()),
        };
        if let Some(info) = reading {
            let Some(label) = info
                .labels
                .as_ref()
                .and_then(|v| v.get("flight"))
                .and_then(serde_json::Value::as_str)
            else {
                return Ok(CloseGoneOutcome::Left);
            };
            let reused = label != flight.id
                || info
                    .argv
                    .as_ref()
                    .and_then(serde_json::Value::as_array)
                    .is_some_and(|argv| {
                        !(argv.iter().any(|a| a.as_str() == Some(tower.id.as_str()))
                            && argv.iter().any(|a| a.as_str() == Some(home_str.as_ref())))
                    });
            if !reused && let Some(left) = end_terminal(runner, &flight.terminal) {
                return Err(AirportError::new(format!(
                    "flight {}: terminal {} could not be ended ({left})",
                    flight.id, flight.terminal
                )));
            }
        }
    }
    revoke_flight_token(cfg, env, &home, &tower.id, &flight.id)?;
    let session = format!("{}/{}@{}", tower.id, flight.id, flight.terminal);
    let reason = format!(
        "{WORKSPACE_GONE}: flight {} was closed; its working copy stays at {}",
        flight.id, flight.copy.path
    );
    let _ = release_all_tickets(cfg, env, &tower.id, &session, &reason)?;
    remove_flight(cfg, env, &tower.id, &flight.id, &flight.terminal)?;
    Ok(CloseGoneOutcome::Closed)
}

#[cfg(test)]
#[path = "close_flight_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "close_flight_order_tests.rs"]
mod order_tests;
