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
    match run_wait_interruptible(stop, move || {
        wait_client.post_json_stop::<_, CreateDeliveryResponse>(
            "/api/v1/deliveries?wait=true",
            &req,
            true,
            stop,
        )
    }) {
        WaitCall::StoppedBeforeSend => Err(AirportError::new(STOPPED_SEND)),
        WaitCall::StoppedInFlight => Err(stopped_err()),
        WaitCall::Finished(Ok(res)) => {
            if !is_delivered(res.outcome) && stop.load(Ordering::SeqCst) {
                return Err(stopped_err());
            }
            throw_for_wait_outcome(res.outcome, &flight.id, from_flight)?;
            Ok(format!("sent to {id}"))
        }
        WaitCall::Finished(Err(err)) => Err(AirportError::new(err.message)),
    }
}

#[cfg(test)]
#[path = "messages_tests.rs"]
mod tests;
