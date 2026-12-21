//! `airport close <flight>`.

use crate::AirportError;
use crate::auth::{airport_home, user_home_with_override};
use crate::flight_state::{assigned_line, assigned_tickets, end_terminal, flight_omp, session_row};
use crate::http::ServerConfig;
use crate::launch::{release_all_tickets, revoke_flight_token};
use crate::ops::{TowerContext, flight_of};
use airport_machine::copies::{CopyContext, RandomUuid, Repo, WorkingCopy, remove_copy};
use airport_machine::flight_state::flight_session_key;
use airport_machine::host::user_shell;
use airport_machine::run::CommandRunner;
use airport_machine::text::encode_segment;
use airport_machine::transcripts::{omp_sessions_folder, session_files};
use airport_machine::{Clock, Env};
use airport_protocol::WorkingCopyRecord;
use serde::de::IgnoredAny;
use std::path::{Path, PathBuf};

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
    let writer = cfg.caller_client(env, space)?;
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

    let session = flight_session_key(&ctx.space, id, &flight.terminal);
    let row = session_row(&ctx.caller, &ctx.space, &session)?;
    let omp = flight_omp(
        &ctx.caller,
        &ctx.space,
        id,
        row.as_ref().and_then(|r| r.omp_session_id.as_deref()),
    )?;
    let released = release_all_tickets(cfg, env, &ctx.space, &session, "the flight was closed")?;
    remove_flight(cfg, env, &ctx.space, id, &flight.terminal)?;

    let uhome = user_home_with_override(env, override_user_home)?;
    let copy_ctx = CopyContext {
        runner,
        env,
        clock,
        uuid: &RandomUuid,
        user_home: uhome,
        shell: user_shell(env),
    };
    let copy_repo = Repo {
        main: PathBuf::from(&flight.repo.main),
        label: flight.repo.label.clone(),
    };
    let copy_line = if flight.copy.custom.as_deref().is_some_and(|c| !c.is_empty()) {
        format!(
            "Its working copy stays at {}: its place has no clean command",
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

#[cfg(test)]
#[path = "close_flight_tests.rs"]
mod tests;
