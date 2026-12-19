//! `airport send`, matching `program/flights/messages.ts` and `program/server-store.ts`,
//! including clean delivery withdrawal on SIGTERM/SIGINT.

use crate::auth::is_flight_env;
use crate::flight_state::{
    SESSION_ENDED, SessionState, is_main, others_in_worktree, session_state_of,
};
use crate::herdr::{TerminalInfo, live_terminals};
use crate::http::{ClientError, HttpClient, ServerConfig, Transport, encode_segment};
use crate::ops::{TowerContext, flight_of};
use crate::plan_format::trim_js;
use crate::run::CommandRunner;
use crate::text::{CONTROLLER_SENDER, check_text, unfit_sender};
use crate::{AirportError, Clock, Env};
use airport_protocol::{
    CreateDeliveryRequest, CreateDeliveryResponse, CreateMessageBoardTopicRequest, Delivery,
    DeliveryKind, DeliveryListResponse, DeliveryState, FlightRecord, ReleaseAllTicketsRequest,
    ReleaseAllTicketsResponse, SessionListResponse, WaitOutcome,
};
use serde::de::IgnoredAny;
use serde_json::Value;
use std::collections::HashMap;
use std::io::{self, Read};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

pub const DELIVERY_MS: i64 = 5_000;
pub const STOPPED_SEND: &str = "the send was stopped: nothing was delivered";
const STOP_POLL_INTERVAL: Duration = Duration::from_millis(15);

pub struct Runtime<'a> {
    pub runner: &'a dyn CommandRunner,
    pub env: &'a dyn Env,
    pub clock: &'a dyn Clock,
    pub stop: &'a AtomicBool,
}

static PROCESS_STOPPED: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn handle_stop_signal(_sig: libc::c_int) {
    PROCESS_STOPPED.store(true, Ordering::SeqCst);
}

/// Installs one-shot `SIGTERM` and `SIGINT` handlers (`SA_RESETHAND`, no `SA_RESTART`) that set
/// `PROCESS_STOPPED`, restoring the previous handlers on drop. A second signal kills the process.
pub struct StopGuard {
    #[cfg(unix)]
    prev_term: libc::sigaction,
    #[cfg(unix)]
    prev_int: libc::sigaction,
}

impl StopGuard {
    pub fn install() -> Self {
        PROCESS_STOPPED.store(false, Ordering::SeqCst);
        #[cfg(unix)]
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = handle_stop_signal as *const () as usize;
            action.sa_flags = libc::SA_RESETHAND;
            libc::sigemptyset(&mut action.sa_mask);
            let mut prev_term: libc::sigaction = std::mem::zeroed();
            let mut prev_int: libc::sigaction = std::mem::zeroed();
            libc::sigaction(libc::SIGTERM, &action, &mut prev_term);
            libc::sigaction(libc::SIGINT, &action, &mut prev_int);
            Self {
                prev_term,
                prev_int,
            }
        }
        #[cfg(not(unix))]
        Self {}
    }

    pub fn flag(&self) -> &'static AtomicBool {
        &PROCESS_STOPPED
    }
}

#[cfg(unix)]
impl Drop for StopGuard {
    fn drop(&mut self) {
        unsafe {
            libc::sigaction(libc::SIGTERM, &self.prev_term, std::ptr::null_mut());
            libc::sigaction(libc::SIGINT, &self.prev_int, std::ptr::null_mut());
        }
    }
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
                let mut buf = String::new();
                io::stdin()
                    .read_to_string(&mut buf)
                    .map_err(|e| AirportError::new(e.to_string()))?;
                buf
            }
        };
        trim_js(&raw).to_string()
    };
    if flight.is_empty() || text.is_empty() {
        return Err(AirportError::new("send needs flight, text"));
    }
    Ok((flight.to_string(), text))
}

fn may_have_arrived_message(flight_id: &str) -> String {
    format!(
        "flight {flight_id} took the message but did not confirm it: it may have arrived; check its status before you send it again"
    )
}

pub fn throw_for_wait_outcome(
    outcome: Option<WaitOutcome>,
    flight_id: &str,
    from_flight: bool,
) -> Result<(), AirportError> {
    if matches!(
        outcome,
        Some(WaitOutcome::IdleStarted | WaitOutcome::QueuedAside)
    ) {
        return Ok(());
    }
    let tail = if from_flight {
        "send it to the controller instead"
    } else {
        "try again shortly, or bring it to the user"
    };
    match outcome {
        Some(WaitOutcome::Withdrawn) => Err(AirportError::new(format!(
            "flight {flight_id} did not take the message within {} s: it was withdrawn and will not arrive; {tail}",
            DELIVERY_MS / 1000
        ))),
        Some(WaitOutcome::Failed) => Err(AirportError::new(format!(
            "flight {flight_id}'s session could not take the message: not delivered; {tail}"
        ))),
        _ => Err(AirportError::new(may_have_arrived_message(flight_id))),
    }
}

pub fn delivery_matches_send(d: &Delivery, kind: DeliveryKind, sender: &str, text: &str) -> bool {
    d.kind == kind && d.sender == sender && d.payload.as_str() == Some(text)
}

pub fn throw_for_stopped_delivery<T: Transport, C: Clock>(
    client: &HttpClient<T, C>,
    terminal_key: &str,
    flight_id: &str,
    matches: impl Fn(&Delivery) -> bool,
) -> AirportError {
    let list_path = format!(
        "/api/v1/deliveries?terminal_key={}",
        encode_segment(terminal_key)
    );
    let Ok(listed) = client.request_json::<DeliveryListResponse>("GET", &list_path, true) else {
        return AirportError::new(may_have_arrived_message(flight_id));
    };
    let Some(row) = listed
        .deliveries
        .into_iter()
        .filter(|d| matches(d))
        .max_by_key(|d| d.id)
    else {
        return AirportError::new(may_have_arrived_message(flight_id));
    };
    if row.state == DeliveryState::Pending {
        let withdraw_path = format!("/api/v1/deliveries/{}/withdraw", row.id);
        let _ = client.request_json::<IgnoredAny>("POST", &withdraw_path, true);
    }
    let get_path = format!("/api/v1/deliveries/{}", row.id);
    let Ok(final_row) = client.request_json::<Delivery>("GET", &get_path, true) else {
        return AirportError::new(may_have_arrived_message(flight_id));
    };
    if matches!(
        final_row.state,
        DeliveryState::Withdrawn | DeliveryState::Failed
    ) {
        AirportError::new(STOPPED_SEND)
    } else {
        AirportError::new(may_have_arrived_message(flight_id))
    }
}

pub enum WaitCall<R> {
    Finished(Result<R, ClientError>),
    Stopped,
}

pub fn run_wait_interruptible<R: Send + 'static>(
    stop: &AtomicBool,
    op: impl FnOnce() -> Result<R, ClientError> + Send + 'static,
) -> WaitCall<R> {
    if stop.load(Ordering::SeqCst) {
        return WaitCall::Stopped;
    }
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(op());
    });
    loop {
        match rx.recv_timeout(STOP_POLL_INTERVAL) {
            Ok(res) => {
                if stop.load(Ordering::SeqCst) && res.is_err() {
                    return WaitCall::Stopped;
                }
                return WaitCall::Finished(res);
            }
            Err(RecvTimeoutError::Timeout) => {
                if stop.load(Ordering::SeqCst) {
                    return WaitCall::Stopped;
                }
            }
            Err(RecvTimeoutError::Disconnected) => return WaitCall::Stopped,
        }
    }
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
    match run_wait_interruptible(rt.stop, move || {
        wait_client.post_json::<_, CreateDeliveryResponse>(
            "/api/v1/deliveries?wait=true",
            &req,
            true,
        )
    }) {
        WaitCall::Finished(Ok(res)) => {
            throw_for_wait_outcome(res.outcome, &flight.id, from_flight)?;
            Ok(format!("sent to {id}"))
        }
        WaitCall::Stopped => Err(throw_for_stopped_delivery(
            &cleanup_client,
            &flight.terminal,
            &flight.id,
            |d| delivery_matches_send(d, DeliveryKind::Direct, &sender, &text),
        )),
        WaitCall::Finished(Err(err)) => Err(AirportError::new(err.message)),
    }
}

#[cfg(test)]
#[path = "messages_tests.rs"]
mod tests;
