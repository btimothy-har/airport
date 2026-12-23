//! Shared server-side flight launch sequence used by `new` (4.5b) and `start` (4.6).

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use airport_machine::flight_state::flight_session_key;
use airport_machine::host::{ProcessEnv, user_shell};
use airport_machine::launch::{
    LAUNCH_TURN_WAIT_MS, LaunchRestart, ServerUrlArg, flight_shell_argv, flight_shell_line,
    launch_cwd, new_run_id, terminal_name,
};
use airport_machine::text::prompt_line;
use airport_machine::{HerdrClient, HerdrError, RunTerminal, WaitReason};
use airport_protocol::Tower;
use rusqlite::TransactionBehavior;

use crate::agents::sessions::store::list_sessions as list_session_rows;
use crate::machine::launch_files::{mint_flight_token, revoke_flight_token, write_flight_role};
use crate::machine::live::{others_in_worktree, read_live_terminals};
use crate::routes::AppState;
use crate::store::{StoreError, internal, now_ms};
use crate::tickets::release::ReleaseTarget;
use crate::tickets::updates::release_tickets_for_target_tx;

pub const LAUNCH_WAIT: Duration = Duration::from_secs(5);
pub const END_WAIT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy)]
pub struct LaunchSpec<'a> {
    pub tower_label: &'a str,
    pub main: &'a Path,
    pub worktree: Option<&'a Path>,
    pub restart: Option<&'a LaunchRestart>,
    pub parent: Option<&'a str>,
    pub wait_timeout: Duration,
    pub turn_wait: Duration,
    pub reveal_other_towers: bool,
}

impl<'a> LaunchSpec<'a> {
    pub fn new(tower_label: &'a str, main: &'a Path, worktree: Option<&'a Path>) -> Self {
        Self {
            tower_label,
            main,
            worktree,
            restart: None,
            parent: None,
            wait_timeout: LAUNCH_WAIT,
            turn_wait: Duration::from_millis(LAUNCH_TURN_WAIT_MS as u64),
            reveal_other_towers: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchErrorKind {
    Launch,
    SharedWorktree,
    Internal,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchError {
    pub message: String,
    pub still_running: bool,
    pub kind: LaunchErrorKind,
}

impl LaunchError {
    fn plain(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            still_running: false,
            kind: LaunchErrorKind::Launch,
        }
    }

    fn internal(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            still_running: false,
            kind: LaunchErrorKind::Internal,
        }
    }
}

fn store_err_msg(err: &StoreError) -> &str {
    match err {
        StoreError::BadRequest(m)
        | StoreError::Forbidden(m)
        | StoreError::NotFound(m)
        | StoreError::Conflict(m)
        | StoreError::Internal(m) => m,
    }
}

fn release_tickets_after_failed_launch(
    state: &AppState,
    tower_id: &str,
    callsign: &str,
) -> Result<(), StoreError> {
    let cfg = state.store.cfg();
    let now = now_ms();
    let events = state.store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        use rusqlite::OptionalExtension;
        let Some(fid) = tx
            .query_row(
                "SELECT f.id FROM flights f
                 JOIN flight_state fs ON fs.flight_id = f.id AND fs.status = 'open'
                 WHERE f.tower_id = ?1 AND f.callsign = ?2 LIMIT 1",
                rusqlite::params![tower_id, callsign],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(internal)?
            .map(airport_protocol::FlightId::new)
        else {
            return Ok(Vec::new());
        };
        let aid = crate::agents::identities::store::controller_agent_id_conn(&tx, tower_id)?
            .ok_or_else(|| {
                StoreError::Internal(format!("controller agent for tower '{tower_id}' not found"))
            })?;
        let author_ref =
            crate::tickets::actors::ActorRef::Agent(aid, format!("controller:{tower_id}"));
        let (_, evs) = release_tickets_for_target_tx(
            &tx,
            cfg,
            &ReleaseTarget::Flight(fid),
            &author_ref,
            "the flight did not start",
            Some(tower_id),
            now,
        )?;
        tx.commit().map_err(internal)?;
        Ok(evs)
    })?;
    for ev in events {
        let _ = state.events_tx.send(ev);
    }
    Ok(())
}

/// Runs the flight launch sequence against Herdr core and calls `record` once the session stays up.
///
/// The post-lock sequence (`terminal.run` through `record` or rollback) executes inside a spawned
/// task so a dropped HTTP request cannot orphan a live terminal or skip rollback.
pub async fn launch_flight<F>(
    state: &AppState,
    client: &HerdrClient,
    tower: &Tower,
    flight_id: &airport_protocol::FlightId,
    flight: &airport_protocol::UpsertFlightRequest,
    spec: LaunchSpec<'_>,
    record: F,
) -> Result<String, LaunchError>
where
    F: FnOnce(&airport_protocol::UpsertFlightRequest) -> Result<airport_protocol::FlightId, String>
        + Send
        + 'static,
{
    let run_id = new_run_id().map_err(LaunchError::internal)?;

    let home = &state.machine.airport_home;
    let install = &state.machine.install_dir;
    let role_path = write_flight_role(install, home, &tower.id, flight, spec.tower_label)
        .map_err(LaunchError::internal)?;
    revoke_flight_token(
        &state.store,
        &state.connections,
        home,
        &tower.id,
        &flight.callsign,
    )
    .map_err(LaunchError::internal)?;

    let url_file = state.machine.server_home.join("server.url");
    let url_arg = ServerUrlArg::File(&url_file);
    let line = flight_shell_line(flight, spec.restart, &run_id, flight_id, url_arg);
    let cwd = launch_cwd(spec.main, spec.worktree, flight.copy.subfolder.as_deref());
    let shell = user_shell(&ProcessEnv);
    let argv = flight_shell_argv(
        &shell,
        &line,
        home,
        install,
        tower,
        flight,
        spec.tower_label,
        &role_path,
        spec.restart,
        url_arg,
    );
    let req = RunTerminal {
        argv,
        cwd: Some(cwd.to_string_lossy().into_owned()),
        name: Some(terminal_name(&flight.callsign, &flight.title)),
        labels: BTreeMap::from([
            ("airport.tower".into(), tower.id.clone()),
            ("airport.role".into(), "flight".into()),
            ("airport.flight".into(), flight.callsign.as_str().into()),
        ]),
        parent: spec.parent.map(str::to_string),
        outlive_parent: true,
        no_notify: true,
        ..RunTerminal::default()
    };

    let state_owned = state.clone();
    let client_owned = client.clone();
    let tower_owned = tower.clone();
    let flight_owned = flight.clone();
    let is_continued = matches!(spec.restart, Some(LaunchRestart::Continued));
    let wait_timeout = spec.wait_timeout;
    let turn_wait = spec.turn_wait;
    let reveal_other_towers = spec.reveal_other_towers;
    tokio::spawn(async move {
        let home = &state_owned.machine.airport_home;
        let address = {
            let _turn = state_owned
                .machine
                .launch_turn()
                .acquire(flight_owned.callsign.as_str(), turn_wait)
                .await
                .map_err(LaunchError::plain)?;
            client_owned
                .run_terminal(&req)
                .await
                .map_err(|e| match e {
                    HerdrError::Rpc { .. } => {
                        LaunchError::plain(format!(
                            "flight {} did not start: {e}",
                            flight_owned.callsign.as_str()
                        ))
                    }
                    other => LaunchError {
                        message: format!(
                            "flight {} did not start: {other}; terminal may still run: check Herdr",
                            flight_owned.callsign.as_str()
                        ),
                        still_running: true,
                        kind: LaunchErrorKind::Launch,
                    },
                })?
                .address
        };

        let session = flight_session_key(&tower_owned.id, &flight_owned.callsign, &address);
        let mut exited = false;
        let outcome: Result<(), (LaunchErrorKind, String)> = async {
            let mut next = flight_owned.clone();
            next.terminal = address.clone();
            next.launched = now_ms();
            let recorded_id = record(&next).map_err(|m| (LaunchErrorKind::Launch, m))?;
            mint_flight_token(
                &state_owned.store,
                &state_owned.connections,
                home,
                &tower_owned.id,
                &recorded_id,
                &flight_owned.callsign,
            )
            .map_err(|m| (LaunchErrorKind::Internal, m))?;
            let waited = client_owned
                .wait_terminal(&address, wait_timeout)
                .await
                .map_err(|e| {
                    (
                        LaunchErrorKind::Launch,
                        format!("flight {} did not start: {e}", flight_owned.callsign.as_str()),
                    )
                })?;
            exited =
                waited.ended || matches!(waited.reason, WaitReason::Exit | WaitReason::NotStarted);
            if exited {
                let code = waited
                    .exit_code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "null".into());
                return Err((
                    LaunchErrorKind::Launch,
                    format!("flight {} did not start (exit {code})", flight_owned.callsign.as_str()),
                ));
            }
            if is_continued {
                let rows = list_session_rows(&state_owned.store, &tower_owned.id, Some(&session))
                    .map_err(|e| {
                        (
                            LaunchErrorKind::Internal,
                            format!("cannot list sessions: {}", store_err_msg(&e)),
                        )
                    })?;
                if let Some(wt) = rows
                    .into_iter()
                    .find(|r| r.key == session)
                    .and_then(|r| r.worktree)
                    .filter(|w| !w.is_empty())
                    && !airport_machine::flight_state::is_main_for_repo(&flight_owned.repo, Path::new(&wt))
                {
                    let live = read_live_terminals(&state_owned).map_err(|_| {
                        (
                            LaunchErrorKind::Launch,
                            "herdr is unavailable; cannot check sibling worktrees".to_string(),
                        )
                    })?;
                    let others = others_in_worktree(
                        &state_owned,
                        &tower_owned,
                        &flight_owned.callsign,
                        &flight_owned.repo,
                        Path::new(&wt),
                        &live,
                        reveal_other_towers,
                    )
                    .map_err(|_| {
                        (
                            LaunchErrorKind::Internal,
                            "failed to check sibling worktrees".to_string(),
                        )
                    })?;
                    if !others.is_empty() {
                        return Err((
                            LaunchErrorKind::SharedWorktree,
                            format!(
                                "flight {} did not start: it went back into {}, the worktree of {}; bring it to the user",
                                flight_owned.callsign.as_str(),
                                prompt_line(&wt),
                                others.join(", ")
                            ),
                        ));
                    }
                }
            }
            Ok(())
        }
        .await;
        if let Err((err_kind, err_msg)) = outcome {
            let left = client_owned.end_terminal(&address, END_WAIT).await.err();
            let revoke_err = revoke_flight_token(
                &state_owned.store,
                &state_owned.connections,
                home,
                &tower_owned.id,
                &flight_owned.callsign,
            )
            .err();
            let revoke_note = revoke_err
                .as_deref()
                .map(|m| format!("; token could not be revoked ({m})"))
                .unwrap_or_default();
            if let Some(left_err) = left
                && !exited
            {
                return Err(LaunchError {
                    message: format!(
                        "{err_msg}; terminal {address} may still run: it could not be ended ({left_err}); end it in Herdr{revoke_note}"
                    ),
                    still_running: true,
                    kind: err_kind,
                });
            }
            let release_note = release_tickets_after_failed_launch(
                &state_owned,
                &tower_owned.id,
                flight_owned.callsign.as_str(),
            )
            .err()
            .map(|e| format!("; tickets could not be released ({e:?})"))
            .unwrap_or_default();
            return Err(LaunchError {
                message: format!("{err_msg}{revoke_note}{release_note}"),
                still_running: false,
                kind: err_kind,
            });
        }

        Ok(address)
    })
    .await
    .map_err(|e| LaunchError::internal(format!("launch task failed: {e}")))?
}

#[cfg(test)]
#[path = "launch_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "launch_rollback_tests.rs"]
mod rollback_tests;
