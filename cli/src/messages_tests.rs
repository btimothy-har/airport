use super::*;
use crate::http::{BaseUrl, RawResponse, RetryPolicy, TransportError};
use crate::text::check_text;
use std::sync::Mutex;
use std::time::Instant;

struct FixedClock(i64);
impl Clock for FixedClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn epoch_ms(&self) -> i64 {
        self.0
    }
    fn sleep(&self, _: Duration) {}
}

struct ScriptedTransport {
    responses: Mutex<Vec<(String, RawResponse)>>,
    seen: Mutex<Vec<(String, String)>>,
}

impl ScriptedTransport {
    fn new(items: Vec<(&str, u16, &str)>) -> Self {
        let responses = items
            .into_iter()
            .map(|(path, status, body)| {
                (
                    path.to_string(),
                    RawResponse {
                        status,
                        reason: String::new(),
                        body: body.to_string(),
                    },
                )
            })
            .collect();
        Self {
            responses: Mutex::new(responses),
            seen: Mutex::new(Vec::new()),
        }
    }

    fn seen_calls(&self) -> Vec<(String, String)> {
        self.seen.lock().unwrap().clone()
    }
}

impl Transport for ScriptedTransport {
    fn send(
        &self,
        method: &str,
        url: &str,
        _bearer: Option<&str>,
        _body: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        self.seen
            .lock()
            .unwrap()
            .push((method.to_string(), url.to_string()));
        let mut queue = self.responses.lock().unwrap();
        let (expected_suffix, resp) = queue.remove(0);
        assert!(
            url.ends_with(&expected_suffix),
            "expected url ending with {expected_suffix}, got {url}"
        );
        Ok(resp)
    }
}

fn sv(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_string()).collect()
}

#[test]
fn parses_send_args_and_validates_text_and_sender_ids() {
    assert_eq!(
        parse_send_args(&sv(&["owl-1", "hi", "there"]), None).unwrap(),
        ("owl-1".into(), "hi there".into())
    );
    assert_eq!(
        parse_send_args(&sv(&["owl-1"]), Some("  from stdin \n")).unwrap(),
        ("owl-1".into(), "from stdin".into())
    );
    for (args, stdin) in [
        (&[][..], Some("hi")),
        (&["owl-1"][..], Some("   \n")),
        (&["owl-1", ""][..], None),
    ] {
        assert_eq!(
            parse_send_args(&sv(args), stdin).unwrap_err().message,
            "send needs flight, text"
        );
    }

    assert!(check_text("send", &"a".repeat(2001), false, false).is_ok());
    assert_eq!(
        check_text("send", "   ", true, true).unwrap_err().message,
        "send needs a text of 1 to 2000 characters, not all blank, with no control character or line separator but newline and tab"
    );
    assert_eq!(
        check_text("send", "a\x1bb", false, false)
            .unwrap_err()
            .message,
        "send needs a text with no control character or line separator but newline and tab"
    );
    for tagged in [
        "<hc>",
        "</SYSTEM-reminder>",
        "<\u{200B}hc>",
        "\u{FF1C}system-note>",
    ] {
        assert_eq!(
            check_text("send", tagged, false, false)
                .unwrap_err()
                .message,
            "send needs a text with no <hc> or <system-…> tag"
        );
    }
    assert!(!unfit_sender("controller"));
    assert!(!unfit_sender("owl-1"));
    for bad in ["", "Owl-1", "1owl", "owl_1", "a".repeat(25).as_str()] {
        assert!(unfit_sender(bad), "expected unfit_sender({bad:?})");
    }
}

#[test]
fn maps_wait_outcomes_and_stopped_delivery_withdrawal() {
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
        "flight a took the message but did not confirm it: it may have arrived; check its status before you send it again"
    );

    let pending_json = r#"{"deliveries":[{"id":12,"tower_id":"sp1","terminal_key":"t1","kind":"direct","sender":"controller","nonce":"0123456789ab","payload":"hi","state":"pending","ack_mode":null,"expect_report":false,"created_at":1,"expires_at":5001}]}"#;
    let withdrawn_json = r#"{"id":12,"tower_id":"sp1","terminal_key":"t1","kind":"direct","sender":"controller","nonce":"0123456789ab","payload":"hi","state":"withdrawn","ack_mode":null,"expect_report":false,"created_at":1,"expires_at":5001}"#;
    let transport = ScriptedTransport::new(vec![
        ("/api/v1/deliveries?terminal_key=t1", 200, pending_json),
        ("/api/v1/deliveries/12/withdraw", 200, withdrawn_json),
        ("/api/v1/deliveries/12", 200, withdrawn_json),
    ]);
    let client = HttpClient::with_parts(
        &transport,
        FixedClock(1000),
        BaseUrl::Static("http://127.0.0.1:1".into()),
        None,
        RetryPolicy::default(),
    );
    let err = throw_for_stopped_delivery(&client, "t1", "a", |d| {
        delivery_matches_send(d, DeliveryKind::Direct, "controller", "hi")
    });
    assert_eq!(err.message, STOPPED_SEND);
    assert_eq!(transport.seen_calls().len(), 3);

    // Pre-aborted stop flag returns Stopped without running op.
    let stop = AtomicBool::new(true);
    let called = std::sync::Arc::new(AtomicBool::new(false));
    let called_clone = called.clone();
    let res = run_wait_interruptible(&stop, move || {
        called_clone.store(true, Ordering::SeqCst);
        Ok::<(), ClientError>(())
    });
    assert!(matches!(res, WaitCall::Stopped));
    assert!(!called.load(Ordering::SeqCst));
}
