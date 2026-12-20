//! `airport start <flight>` command, matching `program/flights/start-flight.ts`.

use crate::auth::{user_home_with_override, user_shell};
use crate::copies::{
    CopyContext, RandomUuid, Repo, ServerCopyOptions, could_not_make, drop_fresh, make_copy,
};
use crate::flight_state::{
    SessionState, assigned_line, end_terminal, flight_session_key, is_main, others_in_worktree,
    session_row, session_state_of, tower_label,
};
use crate::herdr::live_terminals;
use crate::http::{ServerConfig, encode_segment};
use crate::launch::{
    LaunchContext, LaunchError, LaunchRestart, LaunchSpec, launch_flight, release_all_tickets,
};
use crate::new_flight::write_client;
use crate::ops::{TowerContext, flight_of};
use crate::places::{OlderServer, resolve_place, resolve_show_client};
use crate::run::CommandRunner;
use crate::status::assigned_tickets;
use crate::{AirportError, Clock, Env};
use airport_protocol::WorkingCopyRecord;
use serde::de::IgnoredAny;
use std::path::{Path, PathBuf};

#[allow(clippy::too_many_arguments)]
pub fn start(
    cfg: &ServerConfig,
    ctx: &TowerContext,
    id: &str,
    env: &dyn Env,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
    install_dir: Option<&Path>,
    override_user_home: Option<&Path>,
) -> Result<String, AirportError> {
    let flight = flight_of(&ctx.flights, id)?;
    let live = live_terminals(runner)?;
    let state = session_state_of(&flight.terminal, flight.launched, &live, clock);
    let session = flight_session_key(&ctx.space, id, &flight.terminal);
    let row = session_row(&ctx.caller, &ctx.space, &session)?;
    let unplaced = state == SessionState::Live
        && row
            .as_ref()
            .and_then(|r| r.worktree.as_deref())
            .is_some_and(|w| !w.is_empty() && is_main(flight, Path::new(w)));
    if state == SessionState::Starting || (state == SessionState::Live && !unplaced) {
        return Err(AirportError::new(format!(
            "flight {id} is already running as {}",
            flight.terminal
        )));
    }

    let is_custom = flight.copy.custom.as_deref().is_some_and(|c| !c.is_empty());
    let probe = if is_custom {
        PathBuf::from(&flight.copy.path)
    } else {
        Path::new(&flight.copy.path).join(".git")
    };
    let worktree = probe.exists().then(|| PathBuf::from(&flight.copy.path));

    if let Some(wt) = worktree.as_deref() {
        let list_client = cfg.tower_list_client(env, Some(&ctx.space))?;
        let others = others_in_worktree(runner, &list_client, &ctx.tower, flight, wt, Some(&live))?;
        if !others.is_empty() {
            return Err(AirportError::new(format!(
                "flight {id}: its worktree {} is the worktree of {}: bring it to the user",
                wt.display(),
                others.join(", ")
            )));
        }
    }

    let uhome = user_home_with_override(env, override_user_home)?;
    let copy_ctx = CopyContext {
        runner,
        env,
        clock,
        uuid: &RandomUuid,
        user_home: uhome.clone(),
        shell: user_shell(env),
    };
    let copy_repo = Repo {
        main: PathBuf::from(&flight.repo.main),
        label: flight.repo.label.clone(),
    };
    let made_copy = if worktree.is_none() {
        let place_client = resolve_show_client(cfg, env, Some(&ctx.space))?;
        let place = resolve_place(&place_client, &ctx.tower.place_key, OlderServer::Error)?;
        Some(
            make_copy(
                &copy_ctx,
                &copy_repo,
                id,
                ServerCopyOptions {
                    tower_dir: Path::new(&ctx.tower.place_key),
                    place: place.as_ref(),
                },
            )
            .map_err(|e| could_not_make(id, e))?,
        )
    } else {
        None
    };

    let mut back: Vec<String> = Vec::new();
    let outcome: Result<String, LaunchError> = (|| {
        let writer = write_client(cfg, env, &ctx.space)?;
        if let Some(listed) = live.get(&flight.terminal)
            && let Some(left) = end_terminal(runner, &flight.terminal)
            && listed.state == "live"
        {
            return Err(AirportError::new(format!(
                "flight {id}: terminal {} could not be ended ({left}): end it, then start again",
                flight.terminal
            ))
            .into());
        }
        let released = release_all_tickets(
            cfg,
            env,
            &ctx.space,
            &session,
            "the flight was started again",
        )?;
        if !released.is_empty() {
            let ids = released
                .iter()
                .map(|n| format!("#{n}"))
                .collect::<Vec<_>>()
                .join(", ");
            back.push(format!("Back in the queue: {ids}"));
        }
        let assigned = assigned_tickets(&ctx.caller, &flight.terminal)?;
        if let Some(line) = assigned_line(&assigned, false) {
            back.push(line);
        }
        let restart = if worktree.is_some() {
            LaunchRestart::Continued
        } else {
            LaunchRestart::Remade {
                was: flight.copy.path.clone(),
            }
        };
        let mut next_flight = flight.clone();
        if let Some(c) = &made_copy {
            next_flight.copy = WorkingCopyRecord {
                kind: c.kind,
                path: c.path.to_string_lossy().into_owned(),
                branch: c.branch.clone(),
                base: c.base.clone(),
                subfolder: c.subfolder.clone(),
                custom: None,
            };
        }
        let wt_path = worktree
            .as_deref()
            .or_else(|| made_copy.as_ref().map(|c| c.path.as_path()));
        let tower_label = tower_label(&ctx.tower).unwrap_or("");
        let lctx = LaunchContext {
            runner,
            env,
            clock,
            cfg,
            caller: &ctx.caller,
            install_dir,
            user_home: Some(&uhome),
        };
        let spec = LaunchSpec {
            tower_label,
            main: Path::new(&flight.repo.main),
            worktree: wt_path,
            restart: Some(&restart),
        };
        let put_path = format!(
            "/api/v1/towers/{}/flights/{}?expected_terminal={}",
            encode_segment(&ctx.space),
            encode_segment(id),
            encode_segment(&flight.terminal)
        );
        let address = launch_flight(&lctx, &ctx.tower, &next_flight, &spec, |next| {
            writer
                .put_json::<_, IgnoredAny>(&put_path, next, true)
                .map(|_| ())
                .map_err(|e| {
                    if e.status == 409 {
                        AirportError::new(format!("flight {id} was started by another command"))
                    } else {
                        AirportError::new(e.message)
                    }
                })
        })?;
        let mut lines = vec![format!(
            "started {id} again as {address} in {}",
            wt_path.map(|p| p.display().to_string()).unwrap_or_default()
        )];
        if let Some(c) = &made_copy {
            lines.push(format!(
                "Its working copy {} was gone: made {}; the branches stay in the repository",
                flight.copy.path,
                c.path.display()
            ));
        }
        lines.extend(back.iter().cloned());
        Ok(lines.join("\n"))
    })();

    match outcome {
        Ok(text) => Ok(text),
        Err(err) => {
            let failed = if let Some(c) = &made_copy {
                drop_fresh(&copy_ctx, &copy_repo, c, err.error, err.still_running)
            } else {
                err.error
            };
            if back.is_empty() {
                Err(failed)
            } else {
                Err(AirportError::new(format!(
                    "{}\n{}",
                    failed.message,
                    back.join("\n")
                )))
            }
        }
    }
}

#[cfg(test)]
#[path = "start_flight_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "start_flight_safety_tests.rs"]
mod safety_tests;
