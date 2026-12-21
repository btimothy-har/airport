#![allow(dead_code)]

use crate::agents::sessions::store as sessions_store;
use crate::contract::api_error;
use crate::routes::{AppState, map_err};
use crate::store::now_ms;
use airport_machine::flight_state::{
    SessionState, flight_of_session, flight_session_key, flight_session_prefix, is_main,
    normalize_worktree, session_state_of_parts, tower_session_prefix,
};
use airport_machine::{Terminal, TerminalState};
use airport_protocol::{FlightRecord, Tower};
use axum::http::StatusCode;
use axum::response::Response;
use std::collections::HashMap;
use std::path::Path;

pub(crate) fn conflict(msg: impl Into<String>) -> Response {
    api_error(StatusCode::CONFLICT, "conflict", msg)
}

pub(crate) fn herdr_unavailable() -> Response {
    api_error(
        StatusCode::SERVICE_UNAVAILABLE,
        "herdr_unavailable",
        "cannot reach Herdr core: try again shortly",
    )
}

pub(crate) fn session_state_of_terminal(
    term: Option<&Terminal>,
    launched_ms: i64,
    now: i64,
) -> SessionState {
    session_state_of_parts(
        term.is_some_and(|t| t.state == TerminalState::Live),
        term.is_some_and(|t| t.status.is_some()),
        launched_ms,
        now,
    )
}

pub(crate) fn read_live_terminals(state: &AppState) -> Result<HashMap<String, Terminal>, Response> {
    state
        .herdr
        .read_table(|table| {
            table.is_connected().then(|| {
                table
                    .terminals()
                    .map(|t| (t.address.clone(), t.clone()))
                    .collect()
            })
        })
        .ok_or_else(herdr_unavailable)
}

pub(crate) fn load_active_tower(state: &AppState, tower_id: &str) -> Result<Tower, Response> {
    match state.store.get_tower(tower_id).map_err(map_err)? {
        None => Err(api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("tower '{tower_id}' not found"),
        )),
        Some(t) if t.ended_at.is_some() => Err(conflict(format!("tower '{tower_id}' has ended"))),
        Some(t) => Ok(t),
    }
}

pub(crate) fn flight_of<'a>(
    flights: &'a [FlightRecord],
    id: &str,
) -> Result<&'a FlightRecord, Response> {
    flights.iter().find(|f| f.id == id).ok_or_else(|| {
        api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("no flight {id} in this tower"),
        )
    })
}

fn tower_label(tower: &Tower) -> Option<&str> {
    tower
        .label
        .as_deref()
        .or(tower.repo_label.as_deref())
        .or_else(|| Path::new(&tower.place_path).file_name()?.to_str())
}

fn others_in_worktree(
    state: &AppState,
    tower: &Tower,
    flight: &FlightRecord,
    worktree: &Path,
    live: &HashMap<String, Terminal>,
) -> Result<Vec<String>, Response> {
    let (own_prefix, own_space) = (
        flight_session_prefix(&tower.id, &flight.id),
        tower_session_prefix(&tower.id),
    );
    let target = normalize_worktree(flight, worktree);
    let mut out = Vec::new();
    for t in &state.store.list_towers(None, None).map_err(map_err)? {
        for row in sessions_store::list_sessions(&state.store, &t.id, None).map_err(map_err)? {
            let Some(wt) = row.worktree.as_deref().filter(|w| !w.is_empty()) else {
                continue;
            };
            if row.key.starts_with(&own_prefix)
                || normalize_worktree(flight, Path::new(wt)) != target
                || !live
                    .get(&row.terminal)
                    .is_some_and(|i| i.state == TerminalState::Live)
            {
                continue;
            }
            let who = flight_of_session(&row.key);
            out.push(if row.key.starts_with(&own_space) {
                format!("{who} ({})", row.terminal)
            } else if let Some(l) = tower_label(t) {
                format!("{who} of the {l} tower ({})", row.terminal)
            } else {
                format!("{who} of another workspace ({})", row.terminal)
            });
        }
    }
    Ok(out)
}

/// Verifies `id` is a live flight of `tower` whose worktree is not shared with another live
/// flight. Refuses ended flights without releasing their tickets (reconciliation owns release).
pub(crate) fn live_flight<'a>(
    state: &AppState,
    tower: &Tower,
    flights: &'a [FlightRecord],
    id: &str,
    from_flight: bool,
) -> Result<(&'a FlightRecord, HashMap<String, Terminal>), Response> {
    let flight = flight_of(flights, id)?;
    let live = read_live_terminals(state)?;
    match session_state_of_terminal(live.get(&flight.terminal), flight.launched, now_ms()) {
        SessionState::Ended => {
            let tail = if from_flight {
                "send it to the controller instead"
            } else {
                "start it again, on the user's yes"
            };
            return Err(conflict(format!("flight {id}'s session has ended: {tail}")));
        }
        SessionState::Starting => {
            let tail = if from_flight {
                "send it to the controller instead"
            } else {
                "try again shortly"
            };
            return Err(conflict(format!("flight {id} is still starting: {tail}")));
        }
        SessionState::Live => {}
    }
    let key = flight_session_key(&tower.id, &flight.id, &flight.terminal);
    let sessions =
        sessions_store::list_sessions(&state.store, &tower.id, Some(&key)).map_err(map_err)?;
    if let Some(wt) = sessions
        .into_iter()
        .find(|s| s.key == key)
        .and_then(|s| s.worktree)
        .filter(|w| !w.is_empty())
        && !is_main(flight, Path::new(&wt))
    {
        let others = others_in_worktree(state, tower, flight, Path::new(&wt), &live)?;
        if !others.is_empty() {
            let tail = if from_flight {
                "send it to the controller instead"
            } else {
                "bring it to the user"
            };
            return Err(conflict(format!(
                "flight {id} shares its worktree {wt} with {}: {tail}",
                others.join(", ")
            )));
        }
    }
    Ok((flight, live))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::sessions::RegisterSessionRequest;
    use crate::agents::sessions::store as sessions_store;
    use crate::connections::{ConnectionRegistry, PresenceConfig};
    use crate::log::RequestLog;
    use crate::machine::HerdrFeed;
    use crate::restart::InFlightTracker;
    use crate::store::{Store, StoreConfig};
    use airport_machine::{CoreInfo, Snapshot, StatusState, StreamEvent, TerminalStatus};
    use airport_protocol::{
        CreateTowerRequest, FlightEffort, PlaceRef, WorkingCopyKind, WorkingCopyRecord,
    };
    use http_body_util::BodyExt;
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use tokio::sync::{broadcast, watch};

    fn test_state() -> (AppState, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "airport-live-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(
            Store::open(
                &dir.join("server.db"),
                &dir,
                &dir.join("human-token"),
                false,
                StoreConfig::default(),
            )
            .unwrap(),
        );
        let (events_tx, _) = broadcast::channel(32);
        let (shutdown_tx, _) = watch::channel(false);
        let state = AppState {
            store: Arc::clone(&store),
            events_tx: events_tx.clone(),
            shutdown_tx,
            on_delivery_acked: None,
            request_log: RequestLog::noop(),
            in_flight: InFlightTracker::new(),
            connections: ConnectionRegistry::new(),
            presence: PresenceConfig::default(),
            inbox_notifier: Arc::new(crate::agents::towers::InboxNotifier::new(
                store,
                events_tx,
                crate::agents::towers::store::ClockConfig::default(),
            )),
            clock: crate::agents::towers::store::ClockConfig::default(),
            herdr: HerdrFeed::new(),
            machine: Arc::new(crate::machine::MachineRuntime::for_tests()),
        };
        (state, dir)
    }

    fn term(addr: &str, state: TerminalState, status: Option<StatusState>) -> Terminal {
        Terminal {
            address: addr.into(),
            name: None,
            state,
            labels: BTreeMap::new(),
            parent: None,
            foreground: None,
            status: status.map(|s| TerminalStatus {
                app: Some("omp".into()),
                state: s,
            }),
            status_ms: None,
            pid: Some(1),
            argv: vec![],
            cwd: "/w".into(),
            keep: false,
            end: None,
        }
    }

    fn flight(id: &str, terminal: &str, main: &Path, launched: i64) -> FlightRecord {
        FlightRecord {
            id: id.into(),
            title: id.into(),
            charter: "work".into(),
            repo: PlaceRef {
                key: main.to_string_lossy().into(),
                label: "repo".into(),
                main: main.to_string_lossy().into(),
                folder: None,
            },
            effort: Some(FlightEffort::Med),
            terminal: terminal.into(),
            launched,
            copy: WorkingCopyRecord {
                kind: WorkingCopyKind::Full,
                path: main.join(format!("wt-{id}")).to_string_lossy().into(),
                branch: format!("wt/{id}"),
                base: "origin/main".into(),
                custom: None,
                subfolder: None,
            },
        }
    }

    async fn err_parts(resp: Response) -> (StatusCode, String, String) {
        let status = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        (
            status,
            v["error"].as_str().unwrap_or("").to_string(),
            v["message"].as_str().unwrap_or("").to_string(),
        )
    }

    #[tokio::test]
    async fn live_flight_covers_disconnect_states_and_shared_worktree() {
        let (state, dir) = test_state();
        let repo = dir.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let tower = state
            .store
            .create_tower(
                CreateTowerRequest {
                    id: Some("tw_1".into()),
                    place_key: repo.to_string_lossy().into(),
                    place_path: repo.to_string_lossy().into(),
                    repo_label: Some("repo".into()),
                    controller_terminal_key: None,
                    workspace_id: None,
                },
                &state.events_tx,
            )
            .unwrap();
        let now = now_ms();
        let flights = vec![
            flight("owl-1", "t1", &repo, now),
            flight("wren-2", "t2", &repo, now),
            flight("lark-3", "t3", &repo, now - 200_000),
            flight("hawk-4", "t4", &repo, now),
        ];

        // Disconnected Herdr -> 503 herdr_unavailable
        let (st, code, _) =
            err_parts(live_flight(&state, &tower, &flights, "owl-1", false).unwrap_err()).await;
        assert_eq!(
            (st, code.as_str()),
            (StatusCode::SERVICE_UNAVAILABLE, "herdr_unavailable")
        );

        // Connect feed with Live, Starting, Finished, and another Live terminal
        state.herdr.apply_for_test(StreamEvent::Connected(Snapshot {
            core: CoreInfo {
                id: "c1".into(),
                name: "host".into(),
            },
            seq: 1,
            terminals: vec![
                term("t1", TerminalState::Live, Some(StatusState::Idle)),
                term("t2", TerminalState::Live, None),
                term("t3", TerminalState::Finished, None),
                term("t4", TerminalState::Live, Some(StatusState::Working)),
            ],
        }));

        // Unknown flight -> 404
        let (st, _, msg) =
            err_parts(live_flight(&state, &tower, &flights, "ghost-9", false).unwrap_err()).await;
        assert_eq!(st, StatusCode::NOT_FOUND);
        assert_eq!(msg, "no flight ghost-9 in this tower");

        // Ended & Starting refusals for controller vs pilot
        for (id, from_flight, expected) in [
            (
                "lark-3",
                false,
                "flight lark-3's session has ended: start it again, on the user's yes",
            ),
            (
                "lark-3",
                true,
                "flight lark-3's session has ended: send it to the controller instead",
            ),
            (
                "wren-2",
                false,
                "flight wren-2 is still starting: try again shortly",
            ),
            (
                "wren-2",
                true,
                "flight wren-2 is still starting: send it to the controller instead",
            ),
        ] {
            let (st, _, msg) =
                err_parts(live_flight(&state, &tower, &flights, id, from_flight).unwrap_err())
                    .await;
            assert_eq!(st, StatusCode::CONFLICT);
            assert_eq!(msg, expected);
        }

        // Live flight with no shared worktree succeeds
        assert!(live_flight(&state, &tower, &flights, "owl-1", false).is_ok());

        // Shared worktree (git worktree root + nested subfolder) refused
        let shared_wt = dir.join("shared-wt");
        let shared_sub = shared_wt.join("sub");
        std::fs::create_dir_all(&shared_sub).unwrap();
        std::fs::write(shared_wt.join(".git"), "gitdir: /tmp/fake\n").unwrap();
        sessions_store::register_session(
            &state.store,
            &state.events_tx,
            "tw_1",
            RegisterSessionRequest {
                key: "tw_1/owl-1@t1".into(),
                terminal: "t1".into(),
                worktree: Some(shared_wt.to_string_lossy().into()),
                omp_session_id: None,
                run_id: None,
            },
        )
        .unwrap();
        sessions_store::register_session(
            &state.store,
            &state.events_tx,
            "tw_1",
            RegisterSessionRequest {
                key: "tw_1/hawk-4@t4".into(),
                terminal: "t4".into(),
                worktree: Some(shared_sub.to_string_lossy().into()),
                omp_session_id: None,
                run_id: None,
            },
        )
        .unwrap();
        let (st, _, msg) =
            err_parts(live_flight(&state, &tower, &flights, "owl-1", false).unwrap_err()).await;
        assert_eq!(st, StatusCode::CONFLICT);
        assert_eq!(
            msg,
            format!(
                "flight owl-1 shares its worktree {} with hawk-4 (t4): bring it to the user",
                shared_wt.display()
            )
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
