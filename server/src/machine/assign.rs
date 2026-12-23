use crate::agents::flights::store as flights_store;
use crate::agents::require_tower_access;
use crate::agents::sessions::store as sessions_store;
use crate::auth::AuthUser;
use crate::contract::api_error;
use crate::machine::live::{
    conflict, flight_terminal, live_flight, load_active_tower, session_state_of_terminal,
};
use crate::routes::{AppState, map_err};
use crate::store::now_ms;
use crate::tickets::routes::assign_ticket_op;
use crate::tickets::store as tickets_store;
use airport_machine::flight_state::{
    STARTING_MS, SessionState, flight_of_session, flight_session_key, flight_session_prefix,
    is_main, may_take, terminal_of_session, tower_session_prefix, wait_outcome_error,
};
use airport_machine::text::check_text;
use airport_machine::{Terminal, TerminalState};
use airport_protocol::{
    AssignFlightRequest, AssignFlightResponse, AssignTicketRequest, AssignTicketResponse,
    FlightRecord, Ticket, TicketState,
};
use axum::Json;
use axum::extract::{Path, State, rejection::JsonRejection};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use std::collections::HashMap;
use std::path::Path as FsPath;

fn check_ticket_holder(
    tower_id: &str,
    flights: &[FlightRecord],
    flight: &FlightRecord,
    ticket: &Ticket,
    live: &HashMap<String, Terminal>,
    now: i64,
) -> Result<(), Response> {
    let Some(by) = ticket
        .holder
        .as_deref()
        .filter(|_| ticket.state != TicketState::Done)
    else {
        return Ok(());
    };
    let name = flight_session_key(tower_id, &flight.callsign, &flight.terminal);
    let own_space = tower_session_prefix(tower_id);
    let own_flight = flight_session_prefix(tower_id, &flight.callsign);
    let owner_of = |session: &str| -> Option<&FlightRecord> {
        session
            .starts_with(&own_space)
            .then(|| {
                flights
                    .iter()
                    .find(|o| o.callsign.as_str() == flight_of_session(session))
            })
            .flatten()
    };
    let runs = by
        .split_once('/')
        .and_then(|(tw, _)| {
            terminal_of_session(by).and_then(|t| {
                flight_terminal(
                    live,
                    tw,
                    &airport_machine::flight_state::callsign_of_session(by),
                    t,
                )
            })
        })
        .is_some_and(|i| i.state == TerminalState::Live);
    let ended_holder = owner_of(by).is_some_and(|owner| {
        flight_session_key(tower_id, &owner.callsign, &owner.terminal) == by
            && session_state_of_terminal(
                flight_terminal(live, tower_id, &owner.callsign, &owner.terminal),
                owner.launched,
                now,
            ) == SessionState::Ended
    });
    let flight_ids: Vec<&str> = flights.iter().map(|f| f.callsign.as_str()).collect();
    let is_free = by.starts_with(&own_flight)
        || (matches!(ticket.state, TicketState::Claimed | TicketState::Blocked) && ended_holder)
        || (!runs && (may_take(&name, by, &flight_ids) || !by.starts_with(&own_space)));
    if is_free {
        return Ok(());
    }
    let did = format!("ticket #{} is held by {by}", ticket.id);
    let msg = match owner_of(by) {
        None if by.starts_with(&own_space) => format!(
            "{did}, whose terminal {} may still run: end it in Herdr",
            terminal_of_session(by).unwrap_or("")
        ),
        None => format!("{did}, a flight of another tower: bring it to the user"),
        Some(owner) => {
            if session_state_of_terminal(
                flight_terminal(live, tower_id, &owner.callsign, &owner.terminal),
                owner.launched,
                now,
            ) == SessionState::Ended
            {
                format!(
                    "{did}: the session of flight {} has ended: close that flight, or start it again on the user's yes",
                    owner.callsign.as_str()
                )
            } else {
                format!("{did}: ask its pilot to let it go")
            }
        }
    };
    Err(conflict(msg))
}

fn rival_warning_suffix(
    tower_id: &str,
    flights: &[FlightRecord],
    flight: &FlightRecord,
    assigned_to: Option<&str>,
    live: &HashMap<String, Terminal>,
    now: i64,
) -> String {
    let Some(assigned) = assigned_to else {
        return String::new();
    };
    let handed_to = flights
        .iter()
        .find(|f| f.terminal == assigned)
        .map(|f| flight_session_key(tower_id, &f.callsign, &f.terminal))
        .unwrap_or_else(|| assigned.to_string());
    let (own_space, own_flight) = (
        tower_session_prefix(tower_id),
        flight_session_prefix(tower_id, &flight.callsign),
    );
    if handed_to.starts_with(&own_flight) || !handed_to.starts_with(&own_space) {
        return String::new();
    }
    match flights
        .iter()
        .find(|o| o.callsign.as_str() == flight_of_session(&handed_to))
    {
        Some(r)
            if flight_session_key(tower_id, &r.callsign, &r.terminal) == handed_to
                && session_state_of_terminal(
                    flight_terminal(live, tower_id, &r.callsign, &r.terminal),
                    r.launched,
                    now,
                ) != SessionState::Ended =>
        {
            format!(
                "; it was assigned to {} too, which has not claimed it: tell its pilot with `flight send`",
                r.callsign.as_str()
            )
        }
        _ => String::new(),
    }
}

fn format_assign_response(
    res: &AssignTicketResponse,
    flight_id: &str,
    ticket: i64,
    also: &str,
) -> Result<String, Response> {
    if let Some(outcome) = res.delivery_outcome
        && let Err(msg) = wait_outcome_error(Some(outcome), flight_id, false)
    {
        return Err(conflict(msg));
    }
    if !res.recorded {
        let why = if res.ticket.state == TicketState::Closed {
            "it was closed meanwhile".to_string()
        } else {
            format!(
                "{} holds it now",
                res.ticket.holder.as_deref().unwrap_or("")
            )
        };
        return Err(conflict(format!(
            "#{ticket} was not assigned to {flight_id} and nothing was sent: {why}"
        )));
    }
    let head = if res.sent_back {
        format!("sent #{ticket} back to {flight_id}")
    } else {
        format!("assigned #{ticket} to {flight_id}")
    };
    Ok(format!("{head}{also}"))
}

pub async fn assign_flight(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((tower_id, flight_id)): Path<(String, String)>,
    payload: Result<Json<AssignFlightRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    let text = req.text.unwrap_or_default();
    if let Err(msg) = check_text("assign", &text, false, true) {
        return api_error(StatusCode::BAD_REQUEST, "bad_request", msg);
    }
    let tower = match load_active_tower(&state, &tower_id) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let flights = match flights_store::list_flights(&state.store, &tower_id) {
        Ok(f) => f,
        Err(e) => return map_err(e),
    };
    let reveal_other_towers = auth.identity.role == crate::auth::TokenRole::Human;
    let (flight, live) = match live_flight(
        &state,
        &tower,
        &flights,
        &flight_id,
        false,
        reveal_other_towers,
    ) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let now = now_ms();
    let key = flight_session_key(&tower_id, &flight.callsign, &flight.terminal);
    let sessions = match sessions_store::list_sessions(&state.store, &tower_id, Some(&key)) {
        Ok(s) => s,
        Err(e) => return map_err(e),
    };
    let Some(row) = sessions.into_iter().find(|s| s.key == key) else {
        let msg = if now - flight.launched < STARTING_MS {
            format!(
                "flight {} is still starting: try again shortly",
                flight.callsign
            )
        } else {
            format!(
                "flight {}'s session did not report in: close the flight and make it again",
                flight.callsign
            )
        };
        return conflict(msg);
    };
    let Some(wt) = row.worktree.as_deref().filter(|w| !w.is_empty()) else {
        return conflict(format!(
            "flight {} is still starting: try again shortly",
            flight.callsign
        ));
    };
    if is_main(flight, FsPath::new(wt)) {
        return conflict(format!(
            "flight {} got no worktree: start it again",
            flight.callsign
        ));
    }
    let view = match tickets_store::get_ticket(&state.store, req.ticket) {
        Ok(v) => v,
        Err(e) => return map_err(e),
    };
    if view.ticket.place_key != tower.place_key {
        return conflict(format!("ticket #{} is in another place", req.ticket));
    }
    if view.ticket.state == TicketState::New {
        return conflict(format!(
            "ticket #{} is new: promote it with `ticket ready` first",
            req.ticket
        ));
    }
    if view.ticket.state == TicketState::Closed {
        return conflict(format!("ticket #{} is closed", req.ticket));
    }
    if let Err(resp) = check_ticket_holder(&tower_id, &flights, flight, &view.ticket, &live, now) {
        return resp;
    }
    let also = rival_warning_suffix(
        &tower_id,
        &flights,
        flight,
        view.ticket.assigned_to.as_deref(),
        &live,
        now,
    );
    let assign_req = AssignTicketRequest {
        terminal_key: flight.terminal.clone(),
        text: (!text.is_empty()).then_some(text),
        seen_holder: view.ticket.holder,
    };
    let res = match assign_ticket_op(&state, &auth, req.ticket, assign_req, true).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let formatted = match format_assign_response(&res, &flight_id, req.ticket, &also) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    (
        StatusCode::OK,
        Json(AssignFlightResponse {
            recorded: res.recorded,
            sent_back: res.sent_back,
            delivery_id: res.delivery_id,
            outcome: res.delivery_outcome,
            text: formatted,
        }),
    )
        .into_response()
}

#[cfg(test)]
#[path = "assign_tests.rs"]
mod tests;
