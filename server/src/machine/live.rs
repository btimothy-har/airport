use crate::agents::sessions::store as sessions_store;
use crate::contract::api_error;
use crate::routes::{AppState, map_err};
use crate::store::now_ms;
use airport_machine::flight_state::{
    SessionState, flight_session_key, flight_session_prefix, is_main, session_state_of_parts,
    tower_session_prefix,
};
use airport_machine::text::prompt_line;
use airport_machine::{Terminal, TerminalState};
use airport_protocol::{Callsign, FlightRecord, Tower};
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

/// True iff `term`'s labels name flight `(tower_id, flight_id)` (`airport.tower`, `airport.flight`).
pub(crate) fn is_flight_terminal(
    term: &Terminal,
    tower_id: &str,
    callsign: &airport_protocol::Callsign,
) -> bool {
    term.labels.get("airport.tower").map(String::as_str) == Some(tower_id)
        && term.labels.get("airport.flight").map(String::as_str) == Some(callsign.as_str())
}

/// True iff `term`'s labels name `tower_id`'s controller (`airport.tower`, `airport.role = "controller"`).
pub(crate) fn is_controller_terminal(term: &Terminal, tower_id: &str) -> bool {
    term.labels.get("airport.tower").map(String::as_str) == Some(tower_id)
        && term.labels.get("airport.role").map(String::as_str) == Some("controller")
}

/// True iff `term`'s labels name `session_key` in `tower_id` (controller labels when
/// `session_key` is `controller:<tower_id>`, else flight labels).
pub(crate) fn is_session_terminal(term: &Terminal, tower_id: &str, session_key: &str) -> bool {
    if session_key.strip_prefix("controller:") == Some(tower_id) {
        is_controller_terminal(term, tower_id)
    } else {
        is_flight_terminal(
            term,
            tower_id,
            &airport_machine::flight_state::callsign_of_session(session_key),
        )
    }
}

/// Returns the live-table entry for `flight`'s terminal only when its labels still name
/// `(tower_id, flight_id)` (`airport.tower` and `airport.flight`). Any entry at that address with
/// missing or different labels is treated as gone (`None`).
pub(crate) fn flight_terminal<'a>(
    live: &'a HashMap<String, Terminal>,
    tower_id: &str,
    callsign: &airport_protocol::Callsign,
    terminal: &str,
) -> Option<&'a Terminal> {
    live.get(terminal)
        .filter(|t| is_flight_terminal(t, tower_id, callsign))
}

/// Returns the live-table entry for `tower_id`'s controller terminal only when its labels still
/// name `tower_id` with `airport.role = "controller"`. Missing or foreign labels return `None`.
pub(crate) fn controller_terminal<'a>(
    live: &'a HashMap<String, Terminal>,
    tower_id: &str,
    terminal: &str,
) -> Option<&'a Terminal> {
    live.get(terminal)
        .filter(|t| is_controller_terminal(t, tower_id))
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
    state: &AppState,
    tower_id: &str,
    flights: &'a [FlightRecord],
    id: &str,
) -> Result<&'a FlightRecord, Response> {
    let fid = crate::identifiers::parse_flight_id("flight_id", id).map_err(map_err)?;
    if let Some(f) = flights.iter().find(|f| f.id == fid) {
        return Ok(f);
    }
    if let Ok(Some(closed)) =
        crate::agents::flights::store::resolve_flight(&state.store, tower_id, &fid)
        && closed.status == airport_protocol::FlightStatus::Closed
    {
        return Err(api_error(
            StatusCode::CONFLICT,
            "conflict",
            format!("flight {} ({fid}) is closed", closed.callsign),
        ));
    }
    Err(api_error(
        StatusCode::NOT_FOUND,
        "not_found",
        format!("no flight {fid}"),
    ))
}

pub(crate) fn tower_label(tower: &Tower) -> &str {
    if !tower.label.is_empty() {
        &tower.label
    } else {
        &tower.place_key
    }
}

pub(crate) fn others_in_worktree(
    state: &AppState,
    tower: &Tower,
    callsign: &Callsign,
    repo: &airport_protocol::PlaceRef,
    worktree: &Path,
    live: &HashMap<String, Terminal>,
    reveal_other_towers: bool,
) -> Result<Vec<String>, Response> {
    let (own_prefix, own_space) = (
        flight_session_prefix(&tower.id, callsign),
        tower_session_prefix(&tower.id),
    );
    let target = airport_machine::flight_state::normalize_worktree_for_repo(repo, worktree);
    let mut out = Vec::new();
    for t in &state.store.list_towers(None, None).map_err(map_err)? {
        for row in sessions_store::list_sessions(&state.store, &t.id, None).map_err(map_err)? {
            if row.ended_at.is_some() {
                continue;
            }
            let Some(term) = row.terminal.as_deref().filter(|t| !t.is_empty()) else {
                continue;
            };
            let Some(wt) = row.worktree.as_deref().filter(|w| !w.is_empty()) else {
                continue;
            };
            let who = airport_machine::flight_state::callsign_of_session(&row.key);
            if row.key.starts_with(&own_prefix)
                || airport_machine::flight_state::normalize_worktree_for_repo(repo, Path::new(wt))
                    != target
                || !flight_terminal(live, &t.id, &who, term)
                    .is_some_and(|i| i.state == TerminalState::Live)
            {
                continue;
            }
            out.push(if row.key.starts_with(&own_space) {
                format!("{who} ({term})")
            } else if !reveal_other_towers {
                "a flight of another tower".into()
            } else {
                format!(
                    "{who} of the {} tower ({term})",
                    prompt_line(tower_label(t)),
                )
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
    reveal_other_towers: bool,
) -> Result<(&'a FlightRecord, HashMap<String, Terminal>), Response> {
    let flight = flight_of(state, &tower.id, flights, id)?;
    let live = read_live_terminals(state)?;
    match session_state_of_terminal(
        flight_terminal(&live, &tower.id, &flight.callsign, &flight.terminal),
        flight.launched,
        now_ms(),
    ) {
        SessionState::Ended => {
            let tail = if from_flight {
                "send it to the controller instead"
            } else {
                "start it again, on the user's yes"
            };
            return Err(conflict(format!(
                "flight {} ({})'s session has ended: {tail}",
                flight.callsign, flight.id
            )));
        }
        SessionState::Starting => {
            let tail = if from_flight {
                "send it to the controller instead"
            } else {
                "try again shortly"
            };
            return Err(conflict(format!(
                "flight {} ({}) is still starting: {tail}",
                flight.callsign, flight.id
            )));
        }
        SessionState::Live => {}
    }
    let key = flight_session_key(&tower.id, &flight.callsign, &flight.terminal);
    let sessions =
        sessions_store::list_sessions(&state.store, &tower.id, Some(&key)).map_err(map_err)?;
    if let Some(wt) = sessions
        .into_iter()
        .find(|s| s.key == key)
        .and_then(|s| s.worktree)
        .filter(|w| !w.is_empty())
        && !is_main(flight, Path::new(&wt))
    {
        let others = others_in_worktree(
            state,
            tower,
            &flight.callsign,
            &flight.repo,
            Path::new(&wt),
            &live,
            reveal_other_towers,
        )?;
        if !others.is_empty() {
            let tail = if from_flight {
                "send it to the controller instead"
            } else {
                "bring it to the user"
            };
            return Err(conflict(format!(
                "flight {} ({}) shares its worktree {} with {}: {tail}",
                flight.callsign,
                flight.id,
                prompt_line(&wt),
                others.join(", ")
            )));
        }
    }
    Ok((flight, live))
}

#[cfg(test)]
#[path = "live_tests.rs"]
mod tests;
