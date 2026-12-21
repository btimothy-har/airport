//! Signal-safe delivery wait and clean withdrawal on SIGTERM/SIGINT, shared by `send` and `assign`.

use crate::AirportError;
use crate::http::{ClientError, HttpClient, Transport, encode_segment};
use airport_machine::Clock;
use airport_protocol::{Delivery, DeliveryKind, DeliveryListResponse, DeliveryState, WaitOutcome};
use serde::de::IgnoredAny;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

pub const DELIVERY_MS: i64 = 5_000;
pub const STOPPED_SEND: &str = "the send was stopped: nothing was delivered";

const STOP_POLL_INTERVAL: Duration = Duration::from_millis(15);
const STOP_RETRY_GRACE: Duration = Duration::from_millis(40);

static PROCESS_STOPPED: AtomicBool = AtomicBool::new(false);

pub fn stop_flag() -> &'static AtomicBool {
    &PROCESS_STOPPED
}

#[cfg(unix)]
extern "C" fn handle_stop_signal(_sig: libc::c_int) {
    PROCESS_STOPPED.store(true, Ordering::SeqCst);
}

/// Installs one-shot `SIGTERM` and `SIGINT` handlers (`SA_RESETHAND | SA_RESTART`) that set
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
            action.sa_flags = libc::SA_RESETHAND | libc::SA_RESTART;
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

fn may_have_arrived_message(flight_id: &str) -> String {
    format!(
        "flight {flight_id} took the message but did not confirm it: it may have arrived; check its status before you send it again"
    )
}

pub fn is_delivered(outcome: Option<WaitOutcome>) -> bool {
    matches!(
        outcome,
        Some(WaitOutcome::IdleStarted | WaitOutcome::QueuedAside)
    )
}

pub fn throw_for_wait_outcome(
    outcome: Option<WaitOutcome>,
    flight_id: &str,
    from_flight: bool,
) -> Result<(), AirportError> {
    if is_delivered(outcome) {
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

pub fn delivery_matches_assign(d: &Delivery, ticket_id: i64) -> bool {
    if d.kind != DeliveryKind::Assignment {
        return false;
    }
    let parsed: Option<Value> = match &d.payload {
        Value::String(s) => serde_json::from_str(s).ok(),
        other => Some(other.clone()),
    };
    parsed
        .as_ref()
        .and_then(|v| v.as_object())
        .and_then(|obj| obj.get("ticket_id"))
        .and_then(Value::as_i64)
        == Some(ticket_id)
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
    StoppedBeforeSend,
    StoppedInFlight,
}

pub fn run_wait_interruptible<R: Send + 'static>(
    stop: &'static AtomicBool,
    op: impl FnOnce() -> Result<R, ClientError> + Send + 'static,
) -> WaitCall<R> {
    if stop.load(Ordering::SeqCst) {
        return WaitCall::StoppedBeforeSend;
    }
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(op());
    });
    loop {
        match rx.recv_timeout(STOP_POLL_INTERVAL) {
            Ok(Err(err)) if err.code == "stopped" => return WaitCall::StoppedBeforeSend,
            Ok(Err(_)) if stop.load(Ordering::SeqCst) => return WaitCall::StoppedInFlight,
            Ok(res) => return WaitCall::Finished(res),
            Err(RecvTimeoutError::Timeout) if stop.load(Ordering::SeqCst) => {
                return match rx.recv_timeout(STOP_RETRY_GRACE) {
                    Ok(Err(err)) if err.code == "stopped" => WaitCall::StoppedBeforeSend,
                    Ok(Err(_)) => WaitCall::StoppedInFlight,
                    Ok(res) => WaitCall::Finished(res),
                    Err(_) => WaitCall::StoppedInFlight,
                };
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return WaitCall::StoppedInFlight,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{BaseUrl, RawResponse, RetryPolicy, TransportError};
    use std::sync::Mutex;
    use std::time::Instant;

    struct FixedClock;
    impl Clock for FixedClock {
        fn now(&self) -> Instant {
            Instant::now()
        }
        fn epoch_ms(&self) -> i64 {
            1000
        }
        fn sleep(&self, _: Duration) {}
    }

    struct ScriptedTransport {
        responses: Mutex<Vec<(String, RawResponse)>>,
        seen: Mutex<usize>,
    }

    impl ScriptedTransport {
        fn new(items: Vec<(&str, u16, &str)>) -> Self {
            Self {
                responses: Mutex::new(
                    items
                        .into_iter()
                        .map(|(p, s, b)| {
                            (
                                p.to_string(),
                                RawResponse {
                                    status: s,
                                    reason: String::new(),
                                    body: b.to_string(),
                                },
                            )
                        })
                        .collect(),
                ),
                seen: Mutex::new(0),
            }
        }
    }

    impl Transport for ScriptedTransport {
        fn send(
            &self,
            _: &str,
            url: &str,
            _: Option<&str>,
            _: Option<&str>,
        ) -> Result<RawResponse, TransportError> {
            *self.seen.lock().unwrap() += 1;
            let (suffix, resp) = self.responses.lock().unwrap().remove(0);
            assert!(url.ends_with(&suffix), "expected {suffix}, got {url}");
            Ok(resp)
        }
    }

    fn row_json(id: i64, state: &str) -> String {
        format!(
            r#"{{"id":{id},"tower_id":"sp1","terminal_key":"t1","kind":"direct","sender":"controller","nonce":"0123456789ab","payload":"hi","state":"{state}","ack_mode":null,"expect_report":false,"created_at":1,"expires_at":5001}}"#
        )
    }

    #[test]
    fn maps_wait_outcomes_and_stopped_delivery_safety_table() {
        let may_have_arrived = may_have_arrived_message("a");
        assert!(throw_for_wait_outcome(Some(WaitOutcome::IdleStarted), "a", false).is_ok());
        assert!(throw_for_wait_outcome(Some(WaitOutcome::QueuedAside), "a", true).is_ok());
        assert_eq!(
            throw_for_wait_outcome(Some(WaitOutcome::Withdrawn), "a", false)
                .unwrap_err()
                .message,
            "flight a did not take the message within 5 s: it was withdrawn and will not arrive; try again shortly, or bring it to the user"
        );
        assert_eq!(
            throw_for_wait_outcome(Some(WaitOutcome::Withdrawn), "a", true)
                .unwrap_err()
                .message,
            "flight a did not take the message within 5 s: it was withdrawn and will not arrive; send it to the controller instead"
        );
        assert_eq!(
            throw_for_wait_outcome(Some(WaitOutcome::Failed), "a", false)
                .unwrap_err()
                .message,
            "flight a's session could not take the message: not delivered; try again shortly, or bring it to the user"
        );
        assert_eq!(
            throw_for_wait_outcome(Some(WaitOutcome::Unconfirmed), "a", false)
                .unwrap_err()
                .message,
            may_have_arrived
        );

        let list_of = |row: String| format!(r#"{{"deliveries":[{row}]}}"#);
        type StopCase<'a> = (&'a str, Vec<(&'a str, u16, String)>, usize, &'a str);
        let cases: Vec<StopCase<'_>> = vec![
            (
                "pending withdrawn",
                vec![
                    (
                        "/api/v1/deliveries?terminal_key=t1",
                        200,
                        list_of(row_json(12, "pending")),
                    ),
                    (
                        "/api/v1/deliveries/12/withdraw",
                        200,
                        row_json(12, "withdrawn"),
                    ),
                    ("/api/v1/deliveries/12", 200, row_json(12, "withdrawn")),
                ],
                3,
                STOPPED_SEND,
            ),
            (
                "delivered skips withdraw",
                vec![
                    (
                        "/api/v1/deliveries?terminal_key=t1",
                        200,
                        list_of(row_json(13, "delivered")),
                    ),
                    ("/api/v1/deliveries/13", 200, row_json(13, "delivered")),
                ],
                2,
                &may_have_arrived,
            ),
            (
                "claimed withdraw 409",
                vec![
                    (
                        "/api/v1/deliveries?terminal_key=t1",
                        200,
                        list_of(row_json(14, "pending")),
                    ),
                    (
                        "/api/v1/deliveries/14/withdraw",
                        409,
                        r#"{"error":"conflict","message":"claimed"}"#.into(),
                    ),
                    ("/api/v1/deliveries/14", 200, row_json(14, "claimed")),
                ],
                3,
                &may_have_arrived,
            ),
            (
                "list 403",
                vec![(
                    "/api/v1/deliveries?terminal_key=t1",
                    403,
                    r#"{"error":"forbidden","message":"no"}"#.into(),
                )],
                1,
                &may_have_arrived,
            ),
            (
                "no matching row",
                vec![(
                    "/api/v1/deliveries?terminal_key=t1",
                    200,
                    r#"{"deliveries":[]}"#.into(),
                )],
                1,
                &may_have_arrived,
            ),
        ];
        for (label, steps, expected_calls, expected_msg) in cases {
            let refs: Vec<(&str, u16, &str)> =
                steps.iter().map(|(p, s, b)| (*p, *s, b.as_str())).collect();
            let transport = ScriptedTransport::new(refs);
            let client = HttpClient::with_parts(
                &transport,
                FixedClock,
                BaseUrl::Static("http://127.0.0.1:1".into()),
                None,
                RetryPolicy::default(),
            );
            let err = throw_for_stopped_delivery(&client, "t1", "a", |d| {
                delivery_matches_send(d, DeliveryKind::Direct, "controller", "hi")
            });
            assert_eq!(err.message, expected_msg, "case: {label}");
            assert_eq!(
                *transport.seen.lock().unwrap(),
                expected_calls,
                "case: {label}"
            );
        }

        static PRE_STOPPED: AtomicBool = AtomicBool::new(true);
        let called = std::sync::Arc::new(AtomicBool::new(false));
        let c = called.clone();
        let res = run_wait_interruptible(&PRE_STOPPED, move || {
            c.store(true, Ordering::SeqCst);
            Ok::<(), ClientError>(())
        });
        assert!(matches!(res, WaitCall::StoppedBeforeSend));
        assert!(!called.load(Ordering::SeqCst));
    }
}
