//! `airport send` and `airport assign`, matching `program/flights/messages.ts` and
//! `program/server-store.ts`.

use crate::auth::is_flight_env;
use crate::delivery::{
    DELIVERY_MS, STOPPED_SEND, WaitCall, delivery_matches_assign, delivery_matches_send,
    is_delivered, run_wait_interruptible, throw_for_stopped_delivery, throw_for_wait_outcome,
};
use crate::flight_state::{
    SESSION_ENDED, STARTING_MS, SessionState, is_main, others_in_worktree, session_state_of,
};
use crate::herdr::{TerminalInfo, live_terminals};
use crate::http::{ServerConfig, encode_segment};
use crate::ops::{TowerContext, flight_of};
use crate::plan_format::trim_js;
use crate::run::CommandRunner;
use crate::text::{CONTROLLER_SENDER, check_text, unfit_sender};
use crate::ticket_format::{flight_of_session, parse_ticket_id};
use crate::{AirportError, Clock, Env};
use airport_protocol::{
    AssignTicketRequest, AssignTicketResponse, CreateDeliveryRequest, CreateDeliveryResponse,
    CreateMessageBoardTopicRequest, DeliveryKind, FlightRecord, ReleaseAllTicketsRequest,
    ReleaseAllTicketsResponse, SessionListResponse, TicketState, TicketView,
};
use serde::de::IgnoredAny;
use serde_json::Value;
use std::collections::HashMap;
use std::io::{self, Read};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

pub struct Runtime<'a> {
    pub runner: &'a dyn CommandRunner,
    pub env: &'a dyn Env,
    pub clock: &'a dyn Clock,
    pub stop: &'static AtomicBool,
}

pub fn parse_send_args(
    args: &[String],
    stdin: Option<&str>,
) -> Result<(String, String), AirportError> {
    let flight = args.first().map(String::as_str).unwrap_or("");
    let text = if args.len() > 1 {
        args[1..].join(" ")
    } else {
        let raw = match stdin {
            Some(s) => s.to_string(),
            None => {
                let mut bytes = Vec::new();
                io::stdin()
                    .read_to_end(&mut bytes)
                    .map_err(|e| AirportError::new(e.to_string()))?;
                String::from_utf8_lossy(&bytes).into_owned()
            }
        };
        trim_js(&raw).to_string()
    };
    if flight.is_empty() || text.is_empty() {
        return Err(AirportError::new("send needs flight, text"));
    }
    Ok((flight.to_string(), text))
}

pub(crate) fn live_flight<'a>(
    cfg: &ServerConfig,
    ctx: &'a TowerContext,
    id: &str,
    rt: &Runtime<'_>,
) -> Result<(&'a FlightRecord, HashMap<String, TerminalInfo>), AirportError> {
    let flight = flight_of(&ctx.flights, id)?;
    let live = live_terminals(rt.runner)?;
    let from_flight = is_flight_env(rt.env);
    let key = format!("{}/{}@{}", ctx.space, flight.id, flight.terminal);
    match session_state_of(&flight.terminal, flight.launched, &live, rt.clock) {
        SessionState::Ended => {
            if from_flight {
                return Err(AirportError::new(format!(
                    "flight {id}'s session has ended: send it to the controller instead"
                )));
            }
            let ctrl = cfg.controller_client(rt.env, &ctx.space)?;
            let req = ReleaseAllTicketsRequest {
                holder: key,
                reason: SESSION_ENDED.to_string(),
            };
            ctrl.post_json::<_, ReleaseAllTicketsResponse>(
                "/api/v1/tickets/release-all",
                &req,
                true,
            )
            .map_err(|e| AirportError::new(e.message))?;
            return Err(AirportError::new(format!(
                "flight {id}'s session has ended: start it again, on the user's yes"
            )));
        }
        SessionState::Starting => {
            let tail = if from_flight {
                "send it to the controller instead"
            } else {
                "try again shortly"
            };
            return Err(AirportError::new(format!(
                "flight {id} is still starting: {tail}"
            )));
        }
        SessionState::Live => {}
    }
    let sessions_path = format!(
        "/api/v1/towers/{}/sessions?prefix={}",
        encode_segment(&ctx.space),
        encode_segment(&key)
    );
    let listed: SessionListResponse = ctx
        .caller
        .request_json("GET", &sessions_path, true)
        .map_err(|e| AirportError::new(e.message))?;
    if let Some(wt) = listed
        .sessions
        .into_iter()
        .find(|s| s.key == key)
        .and_then(|s| s.worktree)
        .filter(|w| !w.is_empty())
        && !is_main(flight, Path::new(&wt))
    {
        let list_client = if cfg.resolve_host_token_file(rt.env).is_some() {
            cfg.admin_client(rt.env)?
        } else {
            cfg.caller_client(rt.env, &ctx.space)?
        };
        let others = others_in_worktree(
            rt.runner,
            &list_client,
            &ctx.tower,
            flight,
            Path::new(&wt),
            Some(&live),
        )?;
        if !others.is_empty() {
            let tail = if from_flight {
                "send it to the controller instead"
            } else {
                "bring it to the user"
            };
            return Err(AirportError::new(format!(
                "flight {id} shares its worktree {wt} with {}: {tail}",
                others.join(", ")
            )));
        }
    }
    Ok((flight, live))
}

pub fn run_send(
    cfg: &ServerConfig,
    ctx: &TowerContext,
    id: &str,
    mut text: String,
    rt: &Runtime<'_>,
) -> Result<String, AirportError> {
    let from = rt.env.get("AIRPORT_FLIGHT").filter(|v| !v.is_empty());
    if from.as_deref() == Some(CONTROLLER_SENDER) {
        return Err(AirportError::new("a flight cannot send as the controller"));
    }
    if let Some(sender) = &from
        && (unfit_sender(sender) || !ctx.flights.iter().any(|f| f.id == *sender))
    {
        return Err(AirportError::new(
            "send needs AIRPORT_FLIGHT to name a flight of this tower",
        ));
    }
    let from_flight = from.is_some();
    if let Some(sender) = &from {
        if id == sender {
            return Err(AirportError::new("a flight does not send to itself"));
        }
        text = trim_js(&text).to_string();
        check_text("send", &text, true, true)?;
        if id == CONTROLLER_SENDER {
            if rt
                .env
                .get("HC_TERMINAL_ID")
                .filter(|v| !v.is_empty())
                .is_none()
            {
                return Err(AirportError::new(
                    "a message to the controller needs HC_TERMINAL_ID",
                ));
            }
            let path = format!(
                "/api/v1/towers/{}/message-board/topics",
                encode_segment(&ctx.space)
            );
            let req = CreateMessageBoardTopicRequest {
                title: format!("flight {sender}"),
                text,
                ticket_id: None,
                mentions: None,
            };
            ctx.caller
                .post_json::<_, IgnoredAny>(&path, &req, true)
                .map_err(|e| AirportError::new(e.message))?;
            return Ok("sent to the controller: it reads it with its updates".to_string());
        }
    } else {
        check_text("send", &text, false, false)?;
    }

    let (flight, _live) = live_flight(cfg, ctx, id, rt)?;
    if rt.stop.load(Ordering::SeqCst) {
        return Err(AirportError::new(STOPPED_SEND));
    }

    let sender = from.unwrap_or_else(|| CONTROLLER_SENDER.to_string());
    let wait_client = if from_flight {
        cfg.caller_client(rt.env, &ctx.space)?
    } else {
        cfg.controller_client(rt.env, &ctx.space)?
    };
    let cleanup_client = if from_flight {
        cfg.caller_client(rt.env, &ctx.space)?
    } else {
        cfg.controller_client(rt.env, &ctx.space)?
    };
    let req = CreateDeliveryRequest {
        tower_id: ctx.space.clone(),
        terminal_key: flight.terminal.clone(),
        kind: DeliveryKind::Direct,
        sender: sender.clone(),
        payload: Value::String(text.clone()),
        ttl_ms: Some(DELIVERY_MS),
        expect_report: None,
    };
    let stop = rt.stop;
    let stopped_err = || {
        throw_for_stopped_delivery(&cleanup_client, &flight.terminal, &flight.id, |d| {
            delivery_matches_send(d, DeliveryKind::Direct, &sender, &text)
        })
    };
    let call = run_wait_interruptible(stop, move || {
        wait_client.post_json_stop::<_, CreateDeliveryResponse>(
            "/api/v1/deliveries?wait=true",
            &req,
            true,
            stop,
        )
    });
    finish_wait(
        call,
        stop,
        |res| !is_delivered(res.outcome),
        stopped_err,
        |res| {
            throw_for_wait_outcome(res.outcome, &flight.id, from_flight)?;
            Ok(format!("sent to {id}"))
        },
    )
}

pub(crate) fn finish_wait<R>(
    call: WaitCall<R>,
    stop: &AtomicBool,
    is_undelivered: impl FnOnce(&R) -> bool,
    on_stopped: impl FnOnce() -> AirportError,
    on_ok: impl FnOnce(R) -> Result<String, AirportError>,
) -> Result<String, AirportError> {
    match call {
        WaitCall::StoppedBeforeSend => Err(AirportError::new(STOPPED_SEND)),
        WaitCall::StoppedInFlight => Err(on_stopped()),
        WaitCall::Finished(Ok(res)) => {
            if is_undelivered(&res) && stop.load(Ordering::SeqCst) {
                return Err(on_stopped());
            }
            on_ok(res)
        }
        WaitCall::Finished(Err(err)) => Err(AirportError::new(err.message)),
    }
}

pub fn parse_assign_args(args: &[String]) -> Result<(String, i64, String), AirportError> {
    let flight = args.first().map(String::as_str).unwrap_or("");
    let ticket = parse_ticket_id(args.get(1).map(String::as_str));
    let Some(ticket) = ticket.filter(|_| !flight.is_empty()) else {
        return Err(AirportError::new("assign needs flight, ticket"));
    };
    let text = args.get(2..).unwrap_or(&[]).join(" ");
    Ok((flight.to_string(), ticket, text))
}

pub fn terminal_of_session(name: &str) -> Option<&str> {
    name.rfind('@').map(|at| &name[at + 1..])
}

pub fn may_take(taker: &str, holder: &str, flights: &[&str]) -> bool {
    let part = match taker.rfind('@') {
        Some(at) => &taker[..=at],
        None => "",
    };
    if !part.is_empty() && holder.starts_with(part) {
        return true;
    }
    let Some(slash) = taker.find('/') else {
        return false;
    };
    holder.starts_with(&taker[..=slash]) && !flights.contains(&flight_of_session(holder))
}

pub fn check_ticket_holder(
    ctx: &TowerContext,
    flight: &FlightRecord,
    ticket: i64,
    state: TicketState,
    holder: Option<&str>,
    live: &HashMap<String, TerminalInfo>,
    clock: &dyn Clock,
) -> Result<(), AirportError> {
    let Some(by) = holder.filter(|_| state != TicketState::Done) else {
        return Ok(());
    };
    let name = format!("{}/{}@{}", ctx.space, flight.id, flight.terminal);
    let own_space = format!("{}/", ctx.space);
    let own_flight = format!("{}/{}@", ctx.space, flight.id);
    let owner_of = |session: &str| -> Option<&FlightRecord> {
        if session.starts_with(&own_space) {
            ctx.flights
                .iter()
                .find(|other| other.id == flight_of_session(session))
        } else {
            None
        }
    };
    let runs = terminal_of_session(by)
        .and_then(|t| live.get(t))
        .is_some_and(|info| info.state == "live");
    let ended_holder = owner_of(by).is_some_and(|owner| {
        format!("{}/{}@{}", ctx.space, owner.id, owner.terminal) == by
            && session_state_of(&owner.terminal, owner.launched, live, clock) == SessionState::Ended
    });
    let flight_ids: Vec<&str> = ctx.flights.iter().map(|f| f.id.as_str()).collect();
    let is_free = by.starts_with(&own_flight)
        || (matches!(state, TicketState::Claimed | TicketState::Blocked) && ended_holder)
        || (!runs && (may_take(&name, by, &flight_ids) || !by.starts_with(&own_space)));
    if is_free {
        return Ok(());
    }
    let did = format!("ticket #{ticket} is held by {by}");
    match owner_of(by) {
        None if by.starts_with(&own_space) => Err(AirportError::new(format!(
            "{did}, whose terminal {} may still run: end it in Herdr",
            terminal_of_session(by).unwrap_or("")
        ))),
        None => Err(AirportError::new(format!(
            "{did}, a flight of another tower: bring it to the user"
        ))),
        Some(owner) => {
            let reason = if session_state_of(&owner.terminal, owner.launched, live, clock)
                == SessionState::Ended
            {
                format!(
                    "the session of flight {} has ended: close that flight, or start it again on the user's yes",
                    owner.id
                )
            } else {
                "ask its pilot to let it go".to_string()
            };
            Err(AirportError::new(format!("{did}: {reason}")))
        }
    }
}

fn rival_warning_suffix(
    ctx: &TowerContext,
    flight: &FlightRecord,
    assigned_to: Option<&str>,
    live: &HashMap<String, TerminalInfo>,
    clock: &dyn Clock,
) -> String {
    let Some(assigned) = assigned_to else {
        return String::new();
    };
    let handed_to = ctx
        .flights
        .iter()
        .find(|f| f.terminal == assigned)
        .map(|f| format!("{}/{}@{}", ctx.space, f.id, f.terminal))
        .unwrap_or_else(|| assigned.to_string());
    let own_space = format!("{}/", ctx.space);
    let own_flight = format!("{}/{}@", ctx.space, flight.id);
    if handed_to.starts_with(&own_flight) || !handed_to.starts_with(&own_space) {
        return String::new();
    }
    let rival = ctx
        .flights
        .iter()
        .find(|other| other.id == flight_of_session(&handed_to));
    match rival {
        Some(r)
            if format!("{}/{}@{}", ctx.space, r.id, r.terminal) == handed_to
                && session_state_of(&r.terminal, r.launched, live, clock)
                    != SessionState::Ended =>
        {
            format!(
                "; it was assigned to {} too, which has not claimed it: tell its pilot with `flight send`",
                r.id
            )
        }
        _ => String::new(),
    }
}

pub fn format_assign_response(
    res: &AssignTicketResponse,
    flight_id: &str,
    ticket: i64,
    also: &str,
) -> Result<String, AirportError> {
    if let Some(outcome) = res.delivery_outcome {
        throw_for_wait_outcome(Some(outcome), flight_id, false)?;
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
        let delivered = res.delivery_id.is_some() || res.delivery_outcome.is_some();
        if !delivered {
            return Err(AirportError::new(format!(
                "#{ticket} was not assigned to {flight_id} and nothing was sent: {why}"
            )));
        }
        return Err(AirportError::new(format!(
            "told {flight_id} of #{ticket}, but {why}: nothing was recorded; tell {flight_id}'s pilot with `flight send` that #{ticket} is not its ticket"
        )));
    }
    let head = if res.sent_back {
        format!("sent #{ticket} back to {flight_id}")
    } else {
        format!("assigned #{ticket} to {flight_id}")
    };
    Ok(format!("{head}{also}"))
}

pub fn run_assign(
    cfg: &ServerConfig,
    ctx: &TowerContext,
    id: &str,
    ticket: i64,
    text: String,
    rt: &Runtime<'_>,
) -> Result<String, AirportError> {
    check_text("assign", &text, false, true)?;
    let (flight, live) = live_flight(cfg, ctx, id, rt)?;
    if rt.stop.load(Ordering::SeqCst) {
        return Err(AirportError::new(STOPPED_SEND));
    }
    let name = format!("{}/{}@{}", ctx.space, flight.id, flight.terminal);
    let sessions_path = format!(
        "/api/v1/towers/{}/sessions?prefix={}",
        encode_segment(&ctx.space),
        encode_segment(&name)
    );
    let listed: SessionListResponse = ctx
        .caller
        .request_json("GET", &sessions_path, true)
        .map_err(|e| AirportError::new(e.message))?;
    let Some(row) = listed.sessions.into_iter().find(|s| s.key == name) else {
        let msg = if rt.clock.epoch_ms() - flight.launched < STARTING_MS {
            format!("flight {id} is still starting: try again shortly")
        } else {
            format!("flight {id}'s session did not report in: close the flight and make it again")
        };
        return Err(AirportError::new(msg));
    };
    let Some(wt) = row.worktree.as_deref().filter(|w| !w.is_empty()) else {
        return Err(AirportError::new(format!(
            "flight {id} is still starting: try again shortly"
        )));
    };
    if is_main(flight, Path::new(wt)) {
        return Err(AirportError::new(format!(
            "flight {id} got no worktree: start it again"
        )));
    }
    let view: TicketView = ctx
        .caller
        .request_json("GET", &format!("/api/v1/tickets/{ticket}"), true)
        .map_err(|e| AirportError::new(e.message))?;
    if view.ticket.place_key != ctx.tower.place_key {
        return Err(AirportError::new(format!(
            "ticket #{ticket} is in another place"
        )));
    }
    if view.ticket.state == TicketState::New {
        return Err(AirportError::new(format!(
            "ticket #{ticket} is new: promote it with `ticket ready` first"
        )));
    }
    if view.ticket.state == TicketState::Closed {
        return Err(AirportError::new(format!("ticket #{ticket} is closed")));
    }
    check_ticket_holder(
        ctx,
        flight,
        ticket,
        view.ticket.state,
        view.ticket.holder.as_deref(),
        &live,
        rt.clock,
    )?;
    let also = rival_warning_suffix(
        ctx,
        flight,
        view.ticket.assigned_to.as_deref(),
        &live,
        rt.clock,
    );
    if rt.stop.load(Ordering::SeqCst) {
        return Err(AirportError::new(STOPPED_SEND));
    }
    let wait_client = cfg.controller_client(rt.env, &ctx.space)?;
    let cleanup_client = cfg.controller_client(rt.env, &ctx.space)?;
    let req = AssignTicketRequest {
        terminal_key: flight.terminal.clone(),
        text: (!text.is_empty()).then_some(text),
        seen_holder: view.ticket.holder,
    };
    let path = format!("/api/v1/tickets/{ticket}/assignment?wait=true");
    let stop = rt.stop;
    let stopped_err = || {
        throw_for_stopped_delivery(&cleanup_client, &flight.terminal, &flight.id, |d| {
            delivery_matches_assign(d, ticket)
        })
    };
    let call = run_wait_interruptible(stop, move || {
        wait_client.put_json_stop::<_, AssignTicketResponse>(&path, &req, true, stop)
    });
    finish_wait(
        call,
        stop,
        |res| res.delivery_outcome.is_some() && !is_delivered(res.delivery_outcome),
        stopped_err,
        |res| format_assign_response(&res, id, ticket, &also),
    )
}

#[cfg(test)]
#[path = "messages_tests.rs"]
mod tests;
