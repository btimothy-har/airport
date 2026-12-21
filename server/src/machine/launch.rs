//! Shared server-side flight launch sequence used by `new` (4.5b) and `start` (4.6).

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use airport_machine::flight_state::{flight_session_key, is_main};
use airport_machine::host::{ProcessEnv, user_home_from_env, user_shell};
use airport_machine::launch::{
    LAUNCH_LOCK_STALE, LaunchRestart, ServerUrlArg, acquire_launch_lock, flight_shell_argv,
    flight_shell_line, launch_cwd, new_run_id, terminal_name,
};
use airport_machine::{HerdrClient, RunTerminal, WaitReason};
use airport_protocol::{FlightRecord, Tower};
use rusqlite::TransactionBehavior;

use crate::agents::sessions::store::list_sessions as list_session_rows;
use crate::machine::launch_files::{mint_flight_token, revoke_flight_token, write_flight_role};
use crate::machine::live::{others_in_worktree, read_live_terminals};
use crate::routes::AppState;
use crate::store::{StoreError, internal, now_ms};
use crate::tickets::updates::release_tickets_for_holder_tx;

pub const LAUNCH_WAIT: Duration = Duration::from_secs(5);
pub const END_WAIT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy)]
pub struct LaunchSpec<'a> {
    pub tower_label: &'a str,
    pub main: &'a Path,
    pub worktree: Option<&'a Path>,
    pub restart: Option<&'a LaunchRestart>,
    pub parent: Option<&'a str>,
    pub user_home: Option<&'a Path>,
    pub wait_timeout: Duration,
    pub launch_gap: Duration,
    pub lock_wait: Duration,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchError {
    pub message: String,
    pub still_running: bool,
}

impl LaunchError {
    fn plain(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            still_running: false,
        }
    }
}

fn release_tickets_after_failed_launch(
    state: &AppState,
    tower_id: &str,
    holder: &str,
) -> Result<(), StoreError> {
    let cfg = state.store.cfg();
    let now = now_ms();
    let events = state.store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let (_, evs) = release_tickets_for_holder_tx(
            &tx,
            cfg,
            holder,
            "server",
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

pub async fn launch_flight<F>(
    state: &AppState,
    client: &HerdrClient,
    tower: &Tower,
    flight: &FlightRecord,
    spec: LaunchSpec<'_>,
    record: F,
) -> Result<String, LaunchError>
where
    F: FnOnce(&FlightRecord) -> Result<(), String>,
{
    let home = &state.machine.airport_home;
    let install = &state.machine.install_dir;
    let role_path = write_flight_role(install, home, &tower.id, flight, spec.tower_label)
        .map_err(LaunchError::plain)?;
    revoke_flight_token(&state.store, home, &tower.id, &flight.id).map_err(LaunchError::plain)?;

    let uhome = match spec.user_home {
        Some(h) => h.to_path_buf(),
        None => {
            user_home_from_env(&ProcessEnv).ok_or_else(|| LaunchError::plain("HOME is not set"))?
        }
    };
    let run_id = new_run_id().map_err(LaunchError::plain)?;
    let url_arg = ServerUrlArg::Url(&state.machine.server_url);
    let line = flight_shell_line(&tower.id, flight, spec.restart, &run_id, url_arg);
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
        name: Some(terminal_name(&flight.id, &flight.title)),
        labels: BTreeMap::from([
            ("airport.tower".into(), tower.id.clone()),
            ("airport.role".into(), "flight".into()),
            ("airport.flight".into(), flight.id.clone()),
        ]),
        parent: spec.parent.map(str::to_string),
        outlive_parent: true,
        no_notify: true,
        ..RunTerminal::default()
    };

    let address = {
        let _lock = acquire_launch_lock(
            &uhome,
            &flight.id,
            spec.launch_gap,
            spec.lock_wait,
            LAUNCH_LOCK_STALE,
        )
        .await
        .map_err(LaunchError::plain)?;
        client
            .run_terminal(&req)
            .await
            .map_err(|e| LaunchError::plain(format!("flight {} did not start: {e}", flight.id)))?
            .address
    };

    let session = flight_session_key(&tower.id, &flight.id, &address);
    let mut exited = false;
    let outcome: Result<(), String> = async {
        mint_flight_token(&state.store, home, &tower.id, &flight.id, &address)?;
        let waited = client
            .wait_terminal(&address, spec.wait_timeout)
            .await
            .map_err(|e| format!("flight {} did not start: {e}", flight.id))?;
        exited = waited.ended || matches!(waited.reason, WaitReason::Exit | WaitReason::NotStarted);
        if exited {
            let tail = client
                .read_terminal(&address, 20)
                .await
                .ok()
                .map(|r| {
                    let lines: Vec<&str> = r.text.trim().split('\n').collect();
                    lines[lines.len().saturating_sub(20)..].join("\n")
                })
                .filter(|s| !s.is_empty())
                .map(|p| format!(": {p}"))
                .unwrap_or_default();
            let code = waited
                .exit_code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "null".into());
            return Err(format!(
                "flight {} did not start (exit {code}){tail}",
                flight.id
            ));
        }
        if matches!(spec.restart, Some(LaunchRestart::Continued)) {
            let rows = list_session_rows(&state.store, &tower.id, Some(&session))
                .map_err(|e| format!("cannot list sessions: {e:?}"))?;
            if let Some(wt) = rows
                .into_iter()
                .find(|r| r.key == session)
                .and_then(|r| r.worktree)
                .filter(|w| !w.is_empty())
                && !is_main(flight, Path::new(&wt))
            {
                let live = read_live_terminals(state).map_err(|_| {
                    "herdr is unavailable; cannot check sibling worktrees".to_string()
                })?;
                let others = others_in_worktree(state, tower, flight, Path::new(&wt), &live, true)
                    .map_err(|_| "failed to check sibling worktrees".to_string())?;
                if !others.is_empty() {
                    return Err(format!(
                        "flight {} did not start: it went back into {wt}, the worktree of {}; bring it to the user",
                        flight.id,
                        others.join(", ")
                    ));
                }
            }
        }
        let mut next = flight.clone();
        next.terminal = address.clone();
        next.launched = now_ms();
        record(&next)
    }
    .await;

    if let Err(err_msg) = outcome {
        let left = client.end_terminal(&address, END_WAIT).await.err();
        let revoke_err = revoke_flight_token(&state.store, home, &tower.id, &flight.id).err();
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
            });
        }
        let release_note = release_tickets_after_failed_launch(state, &tower.id, &session)
            .err()
            .map(|e| format!("; tickets could not be released ({e:?})"))
            .unwrap_or_default();
        return Err(LaunchError::plain(format!(
            "{err_msg}{revoke_note}{release_note}"
        )));
    }
    Ok(address)
}

#[cfg(test)]
#[path = "launch_tests.rs"]
mod tests;
