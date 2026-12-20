use crate::Clock;
use crate::flightplan::{deliver_plan_hold, format_answer_output};
use crate::http::{
    BaseUrl, ClientError, HttpClient, RawResponse, RetryPolicy, Transport, TransportError,
};
use airport_protocol::{
    CreateDeliveryRequest, DeliveryKind, Plan, PlanActor, PlanAnswerAction, PlanLogEntry,
    PlanLogWhat, PlanState, PlanStep, PlanStepKind, PlanStepState, PlanText,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct FixedClock;

impl Clock for FixedClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, _: Duration) {}
    fn epoch_ms(&self) -> i64 {
        1_000
    }
}

struct BlockingTransport {
    stop: &'static AtomicBool,
}

impl Transport for BlockingTransport {
    fn send(
        &self,
        _method: &str,
        _url: &str,
        _token: Option<&str>,
        _body: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        // Trigger stop once the wait request is in flight, then stay blocked long enough
        // for run_wait_interruptible to return StoppedInFlight.
        self.stop.store(true, Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(200));
        Err(TransportError::Fatal(ClientError::new(
            0, "stopped", "stopped",
        )))
    }
}

type RecordedCalls = Arc<Mutex<Vec<(String, String)>>>;

struct RecordingTransport {
    responses: Mutex<Vec<(String, String, RawResponse)>>,
    calls: RecordedCalls,
}

impl RecordingTransport {
    fn new(items: Vec<(&str, &str, u16, &str)>) -> (Self, RecordedCalls) {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let responses = items
            .into_iter()
            .map(|(m, suffix, status, body)| {
                (
                    m.to_string(),
                    suffix.to_string(),
                    RawResponse {
                        status,
                        reason: String::new(),
                        body: body.to_string(),
                    },
                )
            })
            .collect();
        (
            Self {
                responses: Mutex::new(responses),
                calls: Arc::clone(&calls),
            },
            calls,
        )
    }
}

impl Transport for RecordingTransport {
    fn send(
        &self,
        method: &str,
        url: &str,
        _token: Option<&str>,
        _body: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        self.calls
            .lock()
            .unwrap()
            .push((method.to_string(), url.to_string()));
        let (exp_method, exp_suffix, resp) = self.responses.lock().unwrap().remove(0);
        assert_eq!(method, exp_method, "unexpected method for {url}");
        assert!(
            url.ends_with(&exp_suffix),
            "expected {exp_suffix}, got {url}"
        );
        Ok(resp)
    }
}

fn plan_hold_request(payload: &str) -> CreateDeliveryRequest {
    CreateDeliveryRequest {
        tower_id: "sp1".to_string(),
        terminal_key: "t9".to_string(),
        kind: DeliveryKind::PlanHold,
        sender: "controller".to_string(),
        payload: serde_json::Value::String(payload.to_string()),
        ttl_ms: Some(5_000),
        expect_report: None,
    }
}

fn sample_plan(holds_at: i64) -> Plan {
    Plan {
        id: 1,
        omp_session_id: "omp-1".to_string(),
        base: "main".to_string(),
        filed: 0,
        closed: None,
        ended: None,
        hold: None,
        holds: 1,
        objectives: vec![PlanText("Ship parser".to_string())],
        tickets: vec![99999],
        state: PlanState::Active,
        steps: vec![PlanStep {
            id: "build".to_string(),
            kind: PlanStepKind::Build,
            state: PlanStepState::Open,
            goal: "Write parser".to_string(),
            criteria: vec![PlanText("tests pass".to_string())],
            spec: None,
            base_commit_at_start: None,
            result: None,
            dropped: None,
            fails: 2,
            holds_at,
            started: None,
            finished: None,
            checks: Vec::new(),
        }],
        log: vec![PlanLogEntry {
            seq: 1,
            at: 2_000,
            who: PlanActor::Controller,
            what: PlanLogWhat::Continued,
            step: Some("build".to_string()),
            text: String::new(),
        }],
    }
}

fn row_json(id: i64, payload: &str, state: &str) -> String {
    format!(
        r#"{{"id":{id},"tower_id":"sp1","terminal_key":"t9","kind":"plan_hold","sender":"controller","nonce":"0123456789ab","payload":{payload_json},"state":"{state}","ack_mode":null,"expect_report":false,"created_at":1,"expires_at":5001}}"#,
        payload_json = serde_json::to_string(payload).unwrap(),
    )
}

#[test]
fn deliver_plan_hold_withdraws_pending_delivery_on_stop_and_formats_typescript_output() {
    static STOP: AtomicBool = AtomicBool::new(false);
    STOP.store(false, Ordering::SeqCst);

    let payload =
        "The controller approved your request, so the plan is now as you asked\nNext: end build";
    let base = BaseUrl::Static("http://127.0.0.1:7420".to_string());
    let wait_client = HttpClient::with_parts(
        BlockingTransport { stop: &STOP },
        FixedClock,
        base.clone(),
        None,
        RetryPolicy::default(),
    );
    let (cleanup_transport, calls) = RecordingTransport::new(vec![
        (
            "GET",
            "/api/v1/deliveries?terminal_key=t9",
            200,
            &format!(r#"{{"deliveries":[{}]}}"#, row_json(77, payload, "pending")),
        ),
        ("POST", "/api/v1/deliveries/77/withdraw", 200, "{}"),
        (
            "GET",
            "/api/v1/deliveries/77",
            200,
            &row_json(77, payload, "withdrawn"),
        ),
    ]);
    let cleanup_client = HttpClient::with_parts(
        cleanup_transport,
        FixedClock,
        base,
        None,
        RetryPolicy::default(),
    );

    let delivered = deliver_plan_hold(
        wait_client,
        &cleanup_client,
        plan_hold_request(payload),
        "owl-1",
        &STOP,
    );
    assert!(!delivered);

    let recorded = calls.lock().unwrap();
    assert_eq!(recorded.len(), 3);
    assert_eq!(recorded[0].0, "GET");
    assert!(
        recorded[0]
            .1
            .ends_with("/api/v1/deliveries?terminal_key=t9")
    );
    assert_eq!(recorded[1].0, "POST");
    assert!(recorded[1].1.ends_with("/api/v1/deliveries/77/withdraw"));
    assert_eq!(recorded[2].0, "GET");
    assert!(recorded[2].1.ends_with("/api/v1/deliveries/77"));

    // holds_at = 3 means the step has been continued 1 time (default holds_at is 2).
    let plan = sample_plan(3);
    assert_eq!(
        format_answer_output(PlanAnswerAction::Approve, &plan, "build", "owl-1", false),
        "answered, but flight owl-1 did not take the message: tell it with flight send"
    );
    assert_eq!(
        format_answer_output(PlanAnswerAction::Refuse, &plan, "build", "owl-1", false),
        "answered, but flight owl-1 did not take the message: tell it with flight send"
    );
    assert_eq!(
        format_answer_output(PlanAnswerAction::Continue, &plan, "build", "owl-1", false),
        "answered, but flight owl-1 did not take the message: tell it with flight send\nStep build has now been continued 1 time. Its next failed check holds the plan again; when it does, bring the step to the user instead of continuing it again."
    );
    assert_eq!(
        format_answer_output(PlanAnswerAction::Approve, &plan, "build", "owl-1", true),
        "answered"
    );
}

#[test]
fn deliver_plan_hold_posts_nothing_when_stopped_before_send() {
    static ALREADY_STOPPED: AtomicBool = AtomicBool::new(true);
    ALREADY_STOPPED.store(true, Ordering::SeqCst);

    let base = BaseUrl::Static("http://127.0.0.1:7420".to_string());
    let (wait_transport, wait_calls) = RecordingTransport::new(vec![]);
    let (cleanup_transport, cleanup_calls) = RecordingTransport::new(vec![]);
    let wait_client = HttpClient::with_parts(
        wait_transport,
        FixedClock,
        base.clone(),
        None,
        RetryPolicy::default(),
    );
    let cleanup_client = HttpClient::with_parts(
        cleanup_transport,
        FixedClock,
        base,
        None,
        RetryPolicy::default(),
    );

    let delivered = deliver_plan_hold(
        wait_client,
        &cleanup_client,
        plan_hold_request("stopped early"),
        "owl-1",
        &ALREADY_STOPPED,
    );
    assert!(!delivered);
    assert!(wait_calls.lock().unwrap().is_empty());
    assert!(cleanup_calls.lock().unwrap().is_empty());
}
