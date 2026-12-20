use super::*;
use crate::cli::run_cli;
use crate::run::CommandOutput;
use crate::test_support::{FakeClock, RecordingHttp, ScriptedRunner};
use airport_protocol::{
    PlaceRef, Plan, PlanState, PlanStep, PlanStepKind, PlanStepState, SessionActivity,
    SessionPresence, TicketState, TowerStatusFlight, TowerStatusPlanSummary, TowerStatusQueue,
    TowerStatusResponse, TowerStatusTicketRef, WorkingCopyKind, WorkingCopyRecord,
};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT_DIR: AtomicU64 = AtomicU64::new(1);
fn env_of(pairs: &[(&str, String)]) -> HashMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).into(), v.clone()))
        .collect()
}

fn argv(words: &[&str]) -> Vec<String> {
    words.iter().map(|w| (*w).into()).collect()
}

fn ok_out(stdout: &str) -> CommandOutput {
    CommandOutput {
        code: 0,
        stdout: stdout.into(),
        stderr: String::new(),
    }
}

struct StatusFixture {
    root: PathBuf,
    home: PathBuf,
    server_home: PathBuf,
    token_file: PathBuf,
}

impl StatusFixture {
    fn new(tag: &str) -> Self {
        let n = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("airport-status-{tag}-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let home = root.join("home");
        let server_home = root.join("server");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&server_home).unwrap();
        let token_file = root.join("caller.token");
        fs::write(&token_file, "tok_caller_secret\n").unwrap();
        Self {
            root,
            home,
            server_home,
            token_file,
        }
    }

    fn controller_env(&self, url: &str) -> Vec<(&'static str, String)> {
        vec![
            ("AIRPORT_SERVER_URL", url.into()),
            ("AIRPORT_TOKEN_FILE", self.token_file.display().to_string()),
            ("AIRPORT_HOME", self.home.display().to_string()),
            (
                "AIRPORT_SERVER_HOME",
                self.server_home.display().to_string(),
            ),
            ("AIRPORT_ROLE", "controller".into()),
            ("AIRPORT_SPACE", "sp1".into()),
            ("HC_TERMINAL_ID", "t_ctrl".into()),
            ("OMPCODE", "1".into()),
        ]
    }

    fn flight_env(&self, url: &str) -> Vec<(&'static str, String)> {
        vec![
            ("AIRPORT_SERVER_URL", url.into()),
            ("AIRPORT_TOKEN_FILE", self.token_file.display().to_string()),
            ("AIRPORT_HOME", self.home.display().to_string()),
            (
                "AIRPORT_SERVER_HOME",
                self.server_home.display().to_string(),
            ),
            ("AIRPORT_FLIGHT", "owl-10".into()),
            ("AIRPORT_SPACE", "sp1".into()),
            ("HC_TERMINAL_ID", "t1".into()),
            ("OMPCODE", "1".into()),
        ]
    }

    fn human_env(&self, url: &str) -> Vec<(&'static str, String)> {
        vec![
            ("AIRPORT_SERVER_URL", url.into()),
            ("AIRPORT_TOKEN_FILE", self.token_file.display().to_string()),
            ("AIRPORT_HOME", self.home.display().to_string()),
            (
                "AIRPORT_SERVER_HOME",
                self.server_home.display().to_string(),
            ),
            ("HC_TERMINAL_ID", "t_human".into()),
        ]
    }
}

impl Drop for StatusFixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn place_ref() -> PlaceRef {
    PlaceRef {
        key: "/repo/alpha".into(),
        label: "alpha".into(),
        main: "/repo/alpha".into(),
        folder: None,
    }
}

fn ticket_ref(id: i64, state: TicketState) -> TowerStatusTicketRef {
    TowerStatusTicketRef {
        id,
        title: format!("Ticket {id}"),
        state,
        assigned_to: None,
        done_by: None,
    }
}

fn sample_status_flight(
    id: &str,
    terminal: &str,
    presence: Option<SessionPresence>,
    activity: Option<SessionActivity>,
    condition: Option<InboxCondition>,
) -> TowerStatusFlight {
    TowerStatusFlight {
        id: id.into(),
        title: format!("Title {id}"),
        terminal: terminal.into(),
        effort: None,
        launched: 1_000,
        repo: place_ref(),
        copy: WorkingCopyRecord {
            kind: WorkingCopyKind::Full,
            path: format!("/wt/{id}"),
            branch: format!("wt/{id}"),
            base: "refs/heads/main".into(),
            subfolder: None,
            custom: None,
        },
        presence,
        run_id: Some(format!("run-{id}")),
        worktree: Some(format!("/wt/{id}")),
        omp_session_id: Some(format!("omp-{id}")),
        presence_changed_at: None,
        grace_until: None,
        activity,
        activity_changed_at: None,
        condition,
        hold_number: None,
        plan: None,
        holds: vec![],
        assigned: vec![],
    }
}

fn status_response(flights: Vec<TowerStatusFlight>) -> TowerStatusResponse {
    TowerStatusResponse {
        tower_id: "sp1".into(),
        label: Some("alpha".into()),
        place_key: "/repo/alpha".into(),
        place_path: "/repo/alpha".into(),
        server_commit: "abcdef123456".into(),
        controller_presence: Some(SessionPresence::Live),
        place: None,
        flights,
        queue: TowerStatusQueue {
            ready: vec![],
            fresh: vec![],
            done: vec![],
        },
    }
}

fn sample_plan(id: i64, omp: &str, objective: &str) -> Plan {
    Plan {
        id,
        omp_session_id: omp.into(),
        state: PlanState::Active,
        base: "main".into(),
        filed: 1_000,
        closed: None,
        ended: None,
        hold: None,
        holds: 0,
        objectives: vec![airport_protocol::PlanText(objective.into())],
        tickets: vec![10001],
        steps: vec![PlanStep {
            id: "build".into(),
            kind: PlanStepKind::Build,
            state: PlanStepState::Open,
            goal: "g".into(),
            criteria: vec![],
            spec: None,
            base_commit_at_start: None,
            result: None,
            dropped: None,
            fails: 0,
            holds_at: 2,
            started: None,
            finished: None,
            checks: vec![],
        }],
        log: vec![],
    }
}

#[test]
fn parses_status_flags_ignoring_other_arguments() {
    let cases = [
        (
            &[][..],
            StatusArgs {
                json: false,
                with_text: false,
            },
        ),
        (
            &["--json"],
            StatusArgs {
                json: true,
                with_text: false,
            },
        ),
        (
            &["--with-text"],
            StatusArgs {
                json: false,
                with_text: true,
            },
        ),
        (
            &["--json", "--with-text", "extra"],
            StatusArgs {
                json: true,
                with_text: true,
            },
        ),
    ];
    for (args, expected) in cases {
        let owned: Vec<String> = args.iter().map(|s| (*s).into()).collect();
        assert_eq!(parse_status_args(&owned), expected);
    }
}

#[test]
fn controller_and_flight_status_make_zero_hc_calls_and_only_one_get() {
    let f = StatusFixture::new("zero-hc");
    let gone_dir = f.home.join("spaces/sp1/gone");
    fs::create_dir_all(&gone_dir).unwrap();
    let marker = gone_dir.join("owl-10");
    fs::write(&marker, "100000\nt1\n").unwrap();

    let fl = sample_status_flight(
        "owl-10",
        "t1",
        Some(SessionPresence::Live),
        Some(SessionActivity::Working),
        None,
    );
    let body = serde_json::to_string(&status_response(vec![fl])).unwrap();

    for (role_label, make_env) in [
        (
            "controller",
            Box::new(|u: &str| f.controller_env(u))
                as Box<dyn Fn(&str) -> Vec<(&'static str, String)>>,
        ),
        ("flight", Box::new(|u: &str| f.flight_env(u))),
    ] {
        let http = RecordingHttp::with_responses(vec![(200, body.clone())]);
        let env = env_of(&make_env(&http.url));
        let runner = ScriptedRunner::new(move |prog, args| {
            panic!("status for {role_label} must never invoke external command: {prog} {args:?}")
        });
        let out = run_cli(
            &argv(&["airport", "status"]),
            &env,
            None,
            &runner,
            &FakeClock::new(200_000),
        );
        let reqs = http.finish();
        assert_eq!(out.code, 0, "role={role_label} stderr={:?}", out.stderr);
        assert_eq!(
            reqs.iter()
                .map(|(m, p, _)| (m.as_str(), p.as_str()))
                .collect::<Vec<_>>(),
            vec![("GET", "/api/v1/towers/sp1/status")],
            "role={role_label}"
        );
        assert!(out.stdout[0].contains("Tower alpha"));
        assert!(out.stdout[0].contains("server abcdef1"));
        assert!(out.stdout[0].contains("- owl-10 [live] Title owl-10"));
        assert!(out.stdout[0].contains("terminal t1 (working)"));
        assert!(
            !out.stdout[0].contains(OUT_OF_CONTACT_HINT),
            "live flight must not show out-of-contact hint"
        );
        assert_eq!(
            fs::read_to_string(&marker).unwrap(),
            "100000\nt1\n",
            "status must never touch gone markers"
        );
    }
}

#[test]
fn human_status_uses_hc_get_only_for_space_and_never_runs_hc_ls_or_writes() {
    let f = StatusFixture::new("human-hc-get");
    let body = serde_json::to_string(&status_response(vec![])).unwrap();
    let http = RecordingHttp::with_responses(vec![(200, body)]);
    let env = env_of(&f.human_env(&http.url));
    let runner = ScriptedRunner::new(|prog, args| match (prog, args) {
        ("hc", ["get", "t_human", "--json"]) => ok_out(r#"{"labels":{"herdr.space":"sp1"}}"#),
        other => panic!("human status must never call {other:?}"),
    });
    let out = run_cli(
        &argv(&["airport", "status"]),
        &env,
        None,
        &runner,
        &FakeClock::new(200_000),
    );
    let reqs = http.finish();
    assert_eq!(out.code, 0);
    assert_eq!(
        reqs.iter()
            .map(|(m, p, _)| (m.as_str(), p.as_str()))
            .collect::<Vec<_>>(),
        vec![("GET", "/api/v1/towers/sp1/status")]
    );
    assert!(out.stdout[0].contains("no flights"));
}

#[test]
fn out_of_contact_renders_plainly_with_single_fixed_hint_in_text_and_in_json() {
    let f = StatusFixture::new("ooc");
    let fl = sample_status_flight(
        "owl-10",
        "t1",
        Some(SessionPresence::OutOfContact),
        Some(SessionActivity::Working),
        Some(InboxCondition::OutOfContact),
    );
    let body = serde_json::to_string(&status_response(vec![fl])).unwrap();

    // Text mode
    let http_txt = RecordingHttp::with_responses(vec![(200, body.clone())]);
    let runner = ScriptedRunner::new(|p, a| panic!("no hc calls: {p} {a:?}"));
    let out_txt = run_cli(
        &argv(&["airport", "status"]),
        &env_of(&f.controller_env(&http_txt.url)),
        None,
        &runner,
        &FakeClock::new(200_000),
    );
    let _ = http_txt.finish();
    assert_eq!(out_txt.code, 0);
    assert!(
        out_txt.stdout[0].contains("- owl-10 [out_of_contact] Title owl-10"),
        "stdout: {}",
        out_txt.stdout[0]
    );
    assert!(out_txt.stdout[0].contains("terminal t1 (working)"));
    assert!(out_txt.stdout[0].contains("condition: out_of_contact"));
    assert!(
        out_txt.stdout[0].contains(OUT_OF_CONTACT_HINT),
        "stdout: {}",
        out_txt.stdout[0]
    );
    assert_eq!(
        out_txt.stdout[0]
            .lines()
            .filter(|l| *l == OUT_OF_CONTACT_HINT)
            .count(),
        1
    );

    // JSON mode without --with-text
    let http_json = RecordingHttp::with_responses(vec![(200, body)]);
    let out_json = run_cli(
        &argv(&["airport", "status", "--json"]),
        &env_of(&f.controller_env(&http_json.url)),
        None,
        &runner,
        &FakeClock::new(200_000),
    );
    let reqs_json = http_json.finish();
    assert_eq!(out_json.code, 0);
    assert_eq!(reqs_json.len(), 1);
    let parsed: serde_json::Value = serde_json::from_str(&out_json.stdout[0]).unwrap();
    assert!(parsed.get("text").is_none());
    assert_eq!(parsed["flights"][0]["session"], "out_of_contact");
    assert_eq!(parsed["flights"][0]["condition"], "out_of_contact");
}

#[test]
fn unreported_activity_renders_as_unknown_and_never_idle() {
    let f = StatusFixture::new("unknown-activity");
    let fl = sample_status_flight("owl-10", "t1", Some(SessionPresence::Live), None, None);
    let body = serde_json::to_string(&status_response(vec![fl])).unwrap();

    let http_txt = RecordingHttp::with_responses(vec![(200, body.clone())]);
    let runner = ScriptedRunner::new(|p, a| panic!("no hc calls: {p} {a:?}"));
    let out_txt = run_cli(
        &argv(&["airport", "status"]),
        &env_of(&f.controller_env(&http_txt.url)),
        None,
        &runner,
        &FakeClock::new(200_000),
    );
    let _ = http_txt.finish();
    assert_eq!(out_txt.code, 0);
    assert!(
        out_txt.stdout[0].contains("- owl-10 [live] Title owl-10"),
        "stdout: {}",
        out_txt.stdout[0]
    );
    assert!(
        out_txt.stdout[0].contains("terminal t1 (unknown)"),
        "unreported activity must show as unknown, not idle: {}",
        out_txt.stdout[0]
    );
    assert!(!out_txt.stdout[0].contains("(idle)"));

    let http_json = RecordingHttp::with_responses(vec![(200, body)]);
    let out_json = run_cli(
        &argv(&["airport", "status", "--json"]),
        &env_of(&f.controller_env(&http_json.url)),
        None,
        &runner,
        &FakeClock::new(200_000),
    );
    let _ = http_json.finish();
    let parsed: serde_json::Value = serde_json::from_str(&out_json.stdout[0]).unwrap();
    assert_eq!(parsed["flights"][0]["activity"], "unknown");
}

#[test]
fn plan_lookup_runs_only_in_text_or_with_text_when_plan_is_present_and_filters_assigned() {
    let f = StatusFixture::new("plans-and-assigned");
    let mut fl_with_plan = sample_status_flight(
        "owl-10",
        "t1",
        Some(SessionPresence::Live),
        Some(SessionActivity::Working),
        Some(InboxCondition::Held),
    );
    fl_with_plan.plan = Some(TowerStatusPlanSummary {
        id: 1,
        state: PlanState::Active,
        holds: 2,
        active_step: Some("build".into()),
    });
    fl_with_plan.holds = vec![
        ticket_ref(10001, TicketState::Claimed),
        ticket_ref(10002, TicketState::Blocked),
    ];
    fl_with_plan.assigned = vec![
        ticket_ref(10001, TicketState::Claimed),
        ticket_ref(10003, TicketState::Ready),
        ticket_ref(10004, TicketState::New),
        ticket_ref(10005, TicketState::Done),
    ];
    let fl_without_plan = sample_status_flight(
        "jay-11",
        "t2",
        Some(SessionPresence::Live),
        Some(SessionActivity::Idle),
        None,
    );
    let status_body =
        serde_json::to_string(&status_response(vec![fl_with_plan, fl_without_plan])).unwrap();
    let plan_body = serde_json::to_string(&sample_plan(1, "omp-owl-10", "Ship cleanly")).unwrap();
    let runner = ScriptedRunner::new(|p, a| panic!("no hc calls: {p} {a:?}"));

    // --json without --with-text must NOT call /plans/by-session
    let http_json = RecordingHttp::with_responses(vec![(200, status_body.clone())]);
    let out_json = run_cli(
        &argv(&["airport", "status", "--json"]),
        &env_of(&f.controller_env(&http_json.url)),
        None,
        &runner,
        &FakeClock::new(5_000),
    );
    let reqs_json = http_json.finish();
    assert_eq!(out_json.code, 0);
    assert_eq!(reqs_json.len(), 1);
    let parsed_json: serde_json::Value = serde_json::from_str(&out_json.stdout[0]).unwrap();
    assert_eq!(parsed_json["flights"][0]["planHolds"], 2);
    assert_eq!(parsed_json["flights"][0]["condition"], "held");
    assert!(parsed_json["flights"][1].get("planHolds").is_none());

    // --json --with-text fetches ONLY the flight with plan.is_some()
    let http_wt = RecordingHttp::with_responses(vec![(200, status_body), (200, plan_body)]);
    let out_wt = run_cli(
        &argv(&["airport", "status", "--json", "--with-text"]),
        &env_of(&f.controller_env(&http_wt.url)),
        None,
        &runner,
        &FakeClock::new(5_000),
    );
    let reqs_wt = http_wt.finish();
    assert_eq!(out_wt.code, 0);
    assert_eq!(
        reqs_wt
            .iter()
            .map(|(m, p, _)| (m.as_str(), p.as_str()))
            .collect::<Vec<_>>(),
        vec![
            ("GET", "/api/v1/towers/sp1/status"),
            ("GET", "/api/v1/plans/by-session/omp-owl-10"),
        ]
    );
    let parsed_wt: serde_json::Value = serde_json::from_str(&out_wt.stdout[0]).unwrap();
    let text = parsed_wt["text"].as_str().unwrap();
    assert!(text.contains(PLAN_MARK));
    assert!(text.contains("plan 1 \"Ship cleanly\" (10001)"));
    assert!(
        text.find(PLAN_MARK).unwrap() < text.find("plan 1 \"Ship cleanly\"").unwrap(),
        "PLAN_MARK must precede plan line: {text}"
    );
    assert!(text.contains("holds: #10001 claimed, #10002 blocked"));
    assert!(
        text.contains("assigned, not claimed yet: #10003, #10004"),
        "assigned must keep only Ready/New not in holds: {text}"
    );
    assert!(!text.contains("#10005"));
}

#[test]
fn maps_older_server_404_and_405_and_missing_tower_404() {
    let f = StatusFixture::new("errors");
    let runner = ScriptedRunner::new(|p, a| panic!("no hc calls: {p} {a:?}"));

    for (code, body, expected) in [
        (404, "not found", SERVER_OLDER_MESSAGE),
        (405, "", SERVER_OLDER_MESSAGE),
        (
            404,
            r#"{"error":"not_found","message":"tower not found"}"#,
            "this workspace has no tower yet",
        ),
    ] {
        let http = RecordingHttp::with_responses(vec![(code, body.into())]);
        let out = run_cli(
            &argv(&["airport", "status"]),
            &env_of(&f.controller_env(&http.url)),
            None,
            &runner,
            &FakeClock::new(10_000),
        );
        let _ = http.finish();
        assert_eq!(out.code, 1);
        assert_eq!(out.stderr, vec![expected]);
    }
}

#[test]
fn run_status_skips_close_earlier_flights_when_session_token_is_set() {
    use crate::http::{SERVER_URL_ENV, TOKEN_FILE_ENV};
    use crate::run::CommandOutput;
    use crate::test_env::env_of;
    use crate::test_support::{FakeClock, RecordingHttp, ScriptedRunner};
    use std::fs;

    let dir = std::env::temp_dir().join(format!("airport-status-skip-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let tok = dir.join("ctrl.token");
    fs::write(&tok, "ctrl-secret").unwrap();
    let rec = RecordingHttp::with_responses(vec![
        (
            200,
            r#"{"id":"sp1","place_key":"/work/alpha","place_path":"/work/alpha","repo_label":"alpha","reports_enabled":false,"created_at":1}"#
                .into(),
        ),
        (200, r#"{"flights":[]}"#.into()),
        (
            200,
            r#"{"tickets":[{"ticket":{"id":99999,"place_key":"/work/alpha","place_label":"alpha","title":"earlier","body":"b","state":"claimed","rank":1,"filed_by":"controller","holder":"othertower/owl-1@t-dead","assigned_to":null,"claimed_at":1,"branch":null,"pull":null,"closed_as":null,"parent":null,"created_at":1,"updated_at":1},"labels":[],"open_waits_for":[]}]}"#
                .into(),
        ),
    ]);
    let runner = ScriptedRunner::new(|prog, args| match (prog, args) {
        ("hc", ["get", "t1", "--json"]) => CommandOutput {
            code: 0,
            stdout: r#"{"labels":{"herdr.space":"sp1"}}"#.into(),
            stderr: String::new(),
        },
        ("hc", ["ls", "--all", "--json"]) => CommandOutput {
            code: 0,
            stdout: r#"{"terminals":[]}"#.into(),
            stderr: String::new(),
        },
        other => panic!("unexpected command {other:?}"),
    });
    let env = env_of(&[
        (SERVER_URL_ENV, &rec.url),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        ("HC_TERMINAL_ID", "t1"),
        ("AIRPORT_SPACE", "sp1"),
        ("AIRPORT_HOME", dir.to_str().unwrap()),
    ]);
    let clock = FakeClock::new(10_000);
    let out = run_status(&["--json".into()], &env, None, &runner, &clock, None).unwrap();
    assert!(out.contains(r#""space":"sp1""#));
    let seen: Vec<(String, String)> = rec.finish().into_iter().map(|(m, p, _)| (m, p)).collect();
    assert_eq!(
        seen,
        vec![
            ("GET".into(), "/api/v1/towers/sp1".into()),
            ("GET".into(), "/api/v1/towers/sp1/flights".into()),
            (
                "GET".into(),
                "/api/v1/tickets?place=%2Fwork%2Falpha&state=claimed&state=blocked".into()
            ),
        ]
    );
    let _ = fs::remove_dir_all(&dir);
}
