use crate::agents::flights::store as flights_store;
use crate::agents::require_tower_access;
use crate::agents::sessions::store as sessions_store;
use crate::auth::AuthUser;
use crate::contract::api_error;
use crate::identifiers::format_flight_label;
use crate::machine::live::{
    conflict, flight_terminal, live_flight, load_active_tower, session_state_of_terminal,
};
use crate::routes::{AppState, map_err};
use crate::store::{Store, StoreError, internal, now_ms};
use crate::tickets::routes::assign_ticket_op;
use crate::tickets::store as tickets_store;
use airport_machine::flight_state::{STARTING_MS, SessionState, is_main, wait_outcome_error};
use airport_machine::text::check_text;
use airport_machine::{Terminal, TerminalState};
use airport_protocol::{
    AssignFlightRequest, AssignFlightResponse, AssignTicketRequest, AssignTicketResponse, Callsign,
    FlightId, FlightRecord, Ticket, TicketState,
};
use axum::Json;
use axum::extract::{Path, State, rejection::JsonRejection};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use rusqlite::OptionalExtension;
use std::collections::HashMap;
use std::path::Path as FsPath;

#[derive(Debug, Clone, PartialEq, Eq)]
struct HoldingFlight {
    tower_id: String,
    callsign: Callsign,
    terminal: String,
}

fn lookup_holding_flight(
    store: &Store,
    flight_id: &FlightId,
) -> Result<Option<HoldingFlight>, StoreError> {
    store.with_conn(|conn| {
        conn.query_row(
            "SELECT f.tower_id, f.callsign, past.terminal
             FROM flights f
             JOIN agents pa ON pa.flight_id = f.id AND pa.kind = 'pilot'
             JOIN agent_state past ON past.agent_id = pa.id
             WHERE f.id = ?1",
            [flight_id.as_str()],
            |r| {
                Ok(HoldingFlight {
                    tower_id: r.get(0)?,
                    callsign: Callsign::new(r.get::<_, String>(1)?),
                    terminal: r.get(2)?,
                })
            },
        )
        .optional()
        .map_err(internal)
    })
}

fn check_ticket_holder(
    tower_id: &str,
    flights: &[FlightRecord],
    flight: &FlightRecord,
    ticket: &Ticket,
    holder_flight: Option<&HoldingFlight>,
    live: &HashMap<String, Terminal>,
    now: i64,
) -> Result<(), Response> {
    if ticket.state == TicketState::Done {
        return Ok(());
    }
    let Some(holder_fid) = ticket.holding_flight_id.as_ref() else {
        return match ticket.holder.as_deref() {
            None => Ok(()),
            Some(holder) => Err(conflict(format!(
                "ticket #{} is held by {holder}",
                ticket.id
            ))),
        };
    };
    if holder_fid == &flight.id {
        return Ok(());
    }
    if let Some(owner) = flights.iter().find(|o| &o.id == holder_fid) {
        let ended = session_state_of_terminal(
            flight_terminal(live, tower_id, &owner.callsign, &owner.terminal),
            owner.launched,
            now,
        ) == SessionState::Ended;
        if ended && matches!(ticket.state, TicketState::Claimed | TicketState::Blocked) {
            return Ok(());
        }
        let label = format_flight_label(&owner.callsign, &owner.id);
        let did = format!(
            "ticket #{} is held by {label} via {}",
            ticket.id, owner.terminal
        );
        let msg = if ended {
            format!(
                "{did}: the session of flight {label} has ended: close that flight, or start it again on the user's yes"
            )
        } else {
            format!("{did}: ask its pilot to let it go")
        };
        return Err(conflict(msg));
    }
    let Some(other) = holder_flight else {
        return Err(conflict(format!(
            "ticket #{} is held by a flight of another tower: bring it to the user",
            ticket.id
        )));
    };
    let runs = flight_terminal(live, &other.tower_id, &other.callsign, &other.terminal)
        .is_some_and(|i| i.state == TerminalState::Live);
    if !runs {
        return Ok(());
    }
    let msg = if other.tower_id == tower_id {
        format!(
            "ticket #{} is held by a session whose terminal {} may still run: end it in Herdr",
            ticket.id, other.terminal
        )
    } else {
        format!(
            "ticket #{} is held by a flight of another tower: bring it to the user",
            ticket.id
        )
    };
    Err(conflict(msg))
}

fn rival_warning_suffix(
    tower_id: &str,
    flights: &[FlightRecord],
    flight: &FlightRecord,
    assigned_flight_id: Option<&airport_protocol::FlightId>,
    live: &HashMap<String, Terminal>,
    now: i64,
) -> String {
    let Some(assigned_id) = assigned_flight_id else {
        return String::new();
    };
    if assigned_id == &flight.id {
        return String::new();
    }
    match flights.iter().find(|o| o.id == *assigned_id) {
        Some(r)
            if session_state_of_terminal(
                flight_terminal(live, tower_id, &r.callsign, &r.terminal),
                r.launched,
                now,
            ) != SessionState::Ended =>
        {
            format!(
                "; it was assigned to {} too, which has not claimed it: tell its pilot with `flight send`",
                format_flight_label(&r.callsign, &r.id)
            )
        }
        _ => String::new(),
    }
}

fn format_assign_response(
    res: &AssignTicketResponse,
    flight_label: &str,
    ticket: i64,
    also: &str,
    holder_callsign: Option<&Callsign>,
) -> Result<String, Response> {
    if let Some(outcome) = res.delivery_outcome
        && let Err(msg) = wait_outcome_error(Some(outcome), flight_label, false)
    {
        return Err(conflict(msg));
    }
    if !res.recorded {
        let why = if res.ticket.state == TicketState::Closed {
            "it was closed meanwhile".to_string()
        } else if let Some(id) = &res.ticket.holding_flight_id {
            match holder_callsign {
                Some(callsign) => format!("{} holds it now", format_flight_label(callsign, id)),
                None => format!("{id} holds it now"),
            }
        } else {
            let holder = res.ticket.holder.as_deref().unwrap_or("");
            format!("{holder} holds it now")
        };
        return Err(conflict(format!(
            "#{ticket} was not assigned to {flight_label} and nothing was sent: {why}"
        )));
    }
    let head = if res.sent_back {
        format!("sent #{ticket} back to {flight_label}")
    } else {
        format!("assigned #{ticket} to {flight_label}")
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
    let flight_label = format_flight_label(&flight.callsign, &flight.id);
    let sessions = match sessions_store::list_sessions_for_agent(
        &state.store,
        &tower_id,
        &flight.pilot_agent_id,
    ) {
        Ok(s) => s,
        Err(e) => return map_err(e),
    };
    let Some(row) = sessions
        .into_iter()
        .find(|s| s.terminal.as_deref() == Some(flight.terminal.as_str()))
    else {
        let msg = if now - flight.launched < STARTING_MS {
            format!("flight {flight_label} is still starting: try again shortly")
        } else {
            format!(
                "flight {flight_label}'s session did not report in: close the flight and make it again"
            )
        };
        return conflict(msg);
    };
    let Some(wt) = row.worktree.as_deref().filter(|w| !w.is_empty()) else {
        return conflict(format!(
            "flight {flight_label} is still starting: try again shortly"
        ));
    };
    if is_main(flight, FsPath::new(wt)) {
        return conflict(format!(
            "flight {flight_label} got no worktree: start it again"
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
    let holder_flight = match view.ticket.holding_flight_id.as_ref() {
        Some(fid)
            if view.ticket.state != TicketState::Done
                && fid != &flight.id
                && !flights.iter().any(|o| &o.id == fid) =>
        {
            match lookup_holding_flight(&state.store, fid) {
                Ok(info) => info,
                Err(e) => return map_err(e),
            }
        }
        _ => None,
    };
    if let Err(resp) = check_ticket_holder(
        &tower_id,
        &flights,
        flight,
        &view.ticket,
        holder_flight.as_ref(),
        &live,
        now,
    ) {
        return resp;
    }
    let also = rival_warning_suffix(
        &tower_id,
        &flights,
        flight,
        view.ticket.assigned_flight_id.as_ref(),
        &live,
        now,
    );
    let assign_req = AssignTicketRequest {
        flight_id: flight.id.clone(),
        text: (!text.is_empty()).then_some(text),
        seen_holder: view.ticket.holder,
    };
    let res = match assign_ticket_op(&state, &auth, req.ticket, assign_req, true).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let race_callsign = if !res.recorded && res.ticket.state != TicketState::Closed {
        match res.ticket.holding_flight_id.as_ref() {
            Some(fid) => match flights.iter().find(|f| &f.id == fid) {
                Some(f) => Some(f.callsign.clone()),
                None => match lookup_holding_flight(&state.store, fid) {
                    Ok(info) => info.map(|h| h.callsign),
                    Err(e) => return map_err(e),
                },
            },
            None => None,
        }
    } else {
        None
    };
    let formatted = match format_assign_response(
        &res,
        &flight_label,
        req.ticket,
        &also,
        race_callsign.as_ref(),
    ) {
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
