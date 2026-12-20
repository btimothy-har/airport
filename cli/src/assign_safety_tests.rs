use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::run::{CommandOutput, RunOptions};
use crate::test_env::env_of;
use crate::test_support::{FakeClock, RecordingHttp};
use airport_protocol::{
    FlightRecord, PlaceRef, Ticket, TicketState, Tower, WorkingCopyKind, WorkingCopyRecord,
};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::time::{SystemTime, UNIX_EPOCH};

type RunnerFn = Box<dyn Fn(&str, &[&str]) -> CommandOutput + Send + Sync>;

struct ScriptedRunner {
    calls: Mutex<Vec<Vec<String>>>,
    handler: RunnerFn,
}

impl ScriptedRunner {
    fn new<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync + 'static>(f: F) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            handler: Box::new(f),
        }
    }

    fn calls(&self) -> Vec<Vec<String>> {
        self.calls.lock().unwrap().clone()
    }
}

impl CommandRunner for ScriptedRunner {
    fn run(&self, prog: &str, args: &[&str], _opts: RunOptions<'_>) -> CommandOutput {
        self.calls.lock().unwrap().push(
            std::iter::once(prog)
                .chain(args.iter().copied())
                .map(String::from)
                .collect(),
        );
        (self.handler)(prog, args)
    }
}

fn out(code: i32, stdout: &str) -> CommandOutput {
    CommandOutput {
        code,
        stdout: stdout.into(),
        stderr: String::new(),
    }
}

fn info(state: &str, status: Option<&str>) -> TerminalInfo {
    TerminalInfo {
        state: state.into(),
        status: status.map(String::from),
    }
}

fn ctrl_env(url: &str, tok: &str) -> impl Env + use<> {
    env_of(&[
        (SERVER_URL_ENV, url),
        (TOKEN_FILE_ENV, tok),
        (ADMIN_TOKEN_FILE_ENV, tok),
        ("AIRPORT_SPACE", "sp1"),
    ])
}

fn flight(id: &str, terminal: &str, launched: i64, main: &str, wt: &str) -> FlightRecord {
    FlightRecord {
        id: id.into(),
        title: format!("flight {id}"),
        charter: "work".into(),
        repo: PlaceRef {
            key: main.into(),
            label: "alpha".into(),
            main: main.into(),
            folder: None,
        },
        effort: None,
        terminal: terminal.into(),
        launched,
        copy: WorkingCopyRecord {
            kind: WorkingCopyKind::Full,
            path: wt.into(),
            branch: format!("wt/{id}"),
            base: "refs/heads/main".into(),
            subfolder: None,
            custom: None,
        },
    }
}

fn tower_rec(id: &str, label: Option<&str>, place: &str) -> Tower {
    Tower {
        id: id.into(),
        place_key: place.into(),
        place_path: place.into(),
        repo_label: label.map(String::from),
        controller_terminal_key: None,
        taken_from: None,
        reports_enabled: false,
        created_at: 0,
        label: label.map(String::from),
        folder: None,
        space_folder: None,
        repo: None,
        controller: None,
    }
}

fn make_ctx(url: &str, space: &str, main: &str, flights: Vec<FlightRecord>) -> TowerContext {
    TowerContext {
        space: space.into(),
        tower: tower_rec(space, Some("alpha"), main),
        flights,
        caller: crate::http::HttpClient::new(crate::http::BaseUrl::Static(url.into()), None),
    }
}

fn temp_repo(tag: &str) -> (PathBuf, PathBuf, PathBuf, PathBuf) {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!(
        "airport-assign-safety-{tag}-{}-{n}",
        std::process::id()
    ));
    let (repo, wt) = (base.join("repo"), base.join("wt"));
    fs::create_dir_all(repo.join(".git")).unwrap();
    fs::create_dir_all(&wt).unwrap();
    fs::write(wt.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();
    fs::write(base.join("tok"), "fixture-token").unwrap();
    let base = fs::canonicalize(&base).unwrap();
    (
        base.clone(),
        base.join("repo"),
        base.join("wt"),
        base.join("tok"),
    )
}

fn hc_ls_json(items: &[(&str, &str, Option<&str>)]) -> String {
    let arr: Vec<serde_json::Value> = items
        .iter()
        .map(|(addr, state, status)| {
            let mut obj = serde_json::json!({ "address": addr, "state": state });
            if let Some(st) = status {
                obj["status"] = serde_json::json!(st);
            }
            obj
        })
        .collect();
    serde_json::json!({ "terminals": arr }).to_string()
}

fn ticket_view_json(
    id: i64,
    place_key: &str,
    state: &str,
    holder: Option<&str>,
    assigned_to: Option<&str>,
    waits_for: &[i64],
) -> String {
    let waits: Vec<serde_json::Value> = waits_for
        .iter()
        .map(
            |w| serde_json::json!({ "id": w, "state": "ready", "title": "dep", "closed_as": null }),
        )
        .collect();
    serde_json::json!({
        "ticket": {
            "id": id, "place_key": place_key, "place_label": "alpha",
            "title": "t", "body": "b", "state": state, "rank": null,
            "filed_by": "controller", "holder": holder, "assigned_to": assigned_to,
            "claimed_at": null, "branch": null, "pull": null, "closed_as": null,
            "parent": null, "created_at": 1, "updated_at": 1
        },
        "updates": [], "children": [], "parent_ref": null, "waits_for": waits, "labels": []
    })
    .to_string()
}

fn sample_ticket(id: i64, state: TicketState, holder: Option<&str>) -> Ticket {
    Ticket {
        id,
        place_key: "/repo".into(),
        place_label: "alpha".into(),
        title: "t".into(),
        body: "b".into(),
        state,
        rank: None,
        filed_by: "controller".into(),
        holder: holder.map(String::from),
        assigned_to: None,
        claimed_at: None,
        branch: None,
        pull: None,
        closed_as: None,
        parent: None,
        created_at: 1,
        updated_at: 1,
    }
}

#[allow(clippy::too_many_arguments)]
fn run_op_with(
    op: &str,
    url: &str,
    tok: &str,
    repo: &str,
    flights: Vec<FlightRecord>,
    target: &str,
    text: &str,
    now_ms: i64,
    runner: &dyn CommandRunner,
    stop: &'static AtomicBool,
) -> Result<String, AirportError> {
    let env = ctrl_env(url, tok);
    let cfg = ServerConfig::require_from_env(&env).unwrap();
    let ctx = make_ctx(url, "sp1", repo, flights);
    let clock = FakeClock::new(now_ms);
    let rt = Runtime {
        runner,
        env: &env,
        clock: &clock,
        stop,
    };
    if op == "assign" {
        run_assign(&cfg, &ctx, target, 99999, text.into(), &rt)
    } else {
        run_send(&cfg, &ctx, target, text.into(), &rt)
    }
}

#[test]
fn check_ticket_holder_refuses_live_and_possibly_live_holders_and_allows_free_ones() {
    let f1 = flight("owl-1", "t1", 1_000, "/repo", "/wt-1");
    let ctx = make_ctx(
        "http://127.0.0.1:0",
        "sp1",
        "/repo",
        vec![
            f1.clone(),
            flight("owl-2", "t2", 1_000, "/repo", "/wt-2"),
            flight("owl-3", "t3", 50_000, "/repo", "/wt-3"),
            flight("owl-4", "t4", 1_000, "/repo", "/wt-4"),
        ],
    );
    let live = HashMap::from([
        ("t1".into(), info("live", Some("idle"))),
        ("t2".into(), info("live", Some("working"))),
        ("t3".into(), info("live", None)),
        ("t4".into(), info("finished", None)),
        ("t-closed-live".into(), info("live", Some("idle"))),
        ("t-closed-done".into(), info("finished", None)),
        ("t-other-live".into(), info("live", Some("idle"))),
        ("t-other-done".into(), info("finished", None)),
    ]);
    let clock = FakeClock::new(100_000);

    let cases: &[(&str, TicketState, Option<&str>, Option<&str>)] = &[
        ("unheld ready", TicketState::Ready, None, None),
        (
            "done by live listed",
            TicketState::Done,
            Some("sp1/owl-2@t2"),
            None,
        ),
        (
            "done by ended listed",
            TicketState::Done,
            Some("sp1/owl-4@t4"),
            None,
        ),
        (
            "done by closed live",
            TicketState::Done,
            Some("sp1/gone@t-closed-live"),
            None,
        ),
        (
            "own current session",
            TicketState::Claimed,
            Some("sp1/owl-1@t1"),
            None,
        ),
        (
            "own earlier session",
            TicketState::Claimed,
            Some("sp1/owl-1@t0"),
            None,
        ),
        (
            "claimed by live listed",
            TicketState::Claimed,
            Some("sp1/owl-2@t2"),
            Some("ticket #99999 is held by sp1/owl-2@t2: ask its pilot to let it go"),
        ),
        (
            "claimed by starting listed",
            TicketState::Claimed,
            Some("sp1/owl-3@t3"),
            Some("ticket #99999 is held by sp1/owl-3@t3: ask its pilot to let it go"),
        ),
        (
            "claimed by ended listed",
            TicketState::Claimed,
            Some("sp1/owl-4@t4"),
            None,
        ),
        (
            "blocked by ended listed",
            TicketState::Blocked,
            Some("sp1/owl-4@t4"),
            None,
        ),
        (
            "blocked by live listed",
            TicketState::Blocked,
            Some("sp1/owl-2@t2"),
            Some("ticket #99999 is held by sp1/owl-2@t2: ask its pilot to let it go"),
        ),
        (
            "blocked by starting listed",
            TicketState::Blocked,
            Some("sp1/owl-3@t3"),
            Some("ticket #99999 is held by sp1/owl-3@t3: ask its pilot to let it go"),
        ),
        (
            "ready with ended listed holder",
            TicketState::Ready,
            Some("sp1/owl-4@t4"),
            Some(
                "ticket #99999 is held by sp1/owl-4@t4: the session of flight owl-4 has ended: close that flight, or start it again on the user's yes",
            ),
        ),
        (
            "claimed by closed flight with live terminal",
            TicketState::Claimed,
            Some("sp1/gone@t-closed-live"),
            Some(
                "ticket #99999 is held by sp1/gone@t-closed-live, whose terminal t-closed-live may still run: end it in Herdr",
            ),
        ),
        (
            "claimed by closed finished",
            TicketState::Claimed,
            Some("sp1/gone@t-closed-done"),
            None,
        ),
        (
            "claimed by closed gone",
            TicketState::Claimed,
            Some("sp1/gone@t-missing"),
            None,
        ),
        (
            "claimed by live other tower",
            TicketState::Claimed,
            Some("sp2/lark-1@t-other-live"),
            Some(
                "ticket #99999 is held by sp2/lark-1@t-other-live, a flight of another tower: bring it to the user",
            ),
        ),
        (
            "claimed by finished other tower",
            TicketState::Claimed,
            Some("sp2/lark-1@t-other-done"),
            None,
        ),
        (
            "claimed by gone other tower",
            TicketState::Claimed,
            Some("sp2/lark-1@t-missing"),
            None,
        ),
        (
            "claimed by earlier session of another listed flight",
            TicketState::Claimed,
            Some("sp1/owl-2@t-earlier"),
            Some("ticket #99999 is held by sp1/owl-2@t-earlier: ask its pilot to let it go"),
        ),
    ];

    for (label, state, holder, expected) in cases {
        let got = check_ticket_holder(&ctx, &f1, 99999, *state, *holder, &live, &clock);
        match expected {
            None => assert!(got.is_ok(), "{label}: expected Ok, got {got:?}"),
            Some(msg) => assert_eq!(got.unwrap_err().message, *msg, "{label}"),
        }
    }
}

#[test]
fn run_assign_checks_text_id_ls_stop_worktree_shared_and_place_in_order() {
    let (base, repo, wt, tok) = temp_repo("order");
    let (repo_s, wt_s, tok_s) = (
        repo.display().to_string(),
        wt.display().to_string(),
        tok.display().to_string(),
    );
    static STOP_OFF: AtomicBool = AtomicBool::new(false);

    // 1. Invalid text refused BEFORE hc ls or HTTP, even for an unknown flight.
    {
        let rec = RecordingHttp::start();
        let runner = ScriptedRunner::new(|_, _| panic!("hc must not run before text validation"));
        let err = run_op_with(
            "assign",
            &rec.url,
            &tok_s,
            &repo_s,
            vec![],
            "nope",
            "bad\x1btext",
            200_000,
            &runner,
            &STOP_OFF,
        )
        .unwrap_err();
        assert!(err.message.contains("no control character"));
        assert!(runner.calls().is_empty());
        assert!(rec.finish().is_empty());
    }

    // 2. Prefix flight-id collision refused before hc ls or HTTP.
    {
        let rec = RecordingHttp::start();
        let runner = ScriptedRunner::new(|_, _| panic!("hc must not run for unknown prefix id"));
        let err = run_op_with(
            "assign",
            &rec.url,
            &tok_s,
            &repo_s,
            vec![flight("owl-10", "t1", 1000, &repo_s, &wt_s)],
            "owl-1",
            "",
            200_000,
            &runner,
            &STOP_OFF,
        )
        .unwrap_err();
        assert_eq!(err.message, "no flight owl-1");
        assert!(runner.calls().is_empty());
        assert!(rec.finish().is_empty());
    }

    // 3. Unreadable hc ls fails and makes zero HTTP calls (releases nothing).
    {
        let rec = RecordingHttp::start();
        let runner = ScriptedRunner::new(|_, _| out(1, "not json"));
        let err = run_op_with(
            "assign",
            &rec.url,
            &tok_s,
            &repo_s,
            vec![flight("owl-1", "t1", 1000, &repo_s, &wt_s)],
            "owl-1",
            "",
            200_000,
            &runner,
            &STOP_OFF,
        )
        .unwrap_err();
        assert!(err.message.contains("hc ls"), "got: {}", err.message);
        assert!(rec.finish().is_empty());
    }

    // 4. Stop arriving while hc ls is read returns STOPPED_SEND with zero writes.
    {
        static STOP_DURING_LS: AtomicBool = AtomicBool::new(false);
        STOP_DURING_LS.store(false, Ordering::SeqCst);
        let runner = ScriptedRunner::new(|_, _| {
            STOP_DURING_LS.store(true, Ordering::SeqCst);
            out(0, &hc_ls_json(&[("t1", "live", Some("idle"))]))
        });
        let rec = RecordingHttp::with_responses(vec![(200, r#"{"sessions":[]}"#.into())]);
        let err = run_op_with(
            "assign",
            &rec.url,
            &tok_s,
            &repo_s,
            vec![flight("owl-1", "t1", 1000, &repo_s, &wt_s)],
            "owl-1",
            "",
            200_000,
            &runner,
            &STOP_DURING_LS,
        )
        .unwrap_err();
        assert_eq!(err.message, STOPPED_SEND);
        let calls = rec.finish();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "GET");
        assert!(calls[0].1.starts_with("/api/v1/towers/sp1/sessions"));
    }

    // 5. Session row / worktree / shared worktree / place-before-state-holder / 404 / waits_for + seen_holder.
    let run_case = |launched: i64,
                    now_ms: i64,
                    ls_json: String,
                    flights: Vec<FlightRecord>,
                    routes: Vec<(String, u16, String)>| {
        let expected_prefixes: Vec<String> = routes.iter().map(|(p, _, _)| p.clone()).collect();
        let resps: Vec<(u16, String)> = routes.into_iter().map(|(_, s, b)| (s, b)).collect();
        let rec = RecordingHttp::with_responses(resps);
        let runner = ScriptedRunner::new(move |_, _| out(0, &ls_json));
        let all_flights = if flights.is_empty() {
            vec![flight("owl-1", "t1", launched, &repo_s, &wt_s)]
        } else {
            flights
        };
        let res = run_op_with(
            "assign",
            &rec.url,
            &tok_s,
            &repo_s,
            all_flights,
            "owl-1",
            "",
            now_ms,
            &runner,
            &STOP_OFF,
        );
        let reqs = rec.finish();
        assert_eq!(
            reqs.len(),
            expected_prefixes.len(),
            "unexpected HTTP requests: {reqs:?}"
        );
        for ((m, p, _), exp) in reqs.iter().zip(&expected_prefixes) {
            assert!(p.starts_with(exp), "expected {exp}, got {m} {p}");
        }
        (res, reqs)
    };

    let live_idle = hc_ls_json(&[("t1", "live", Some("idle"))]);
    let sess_prefix = "/api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-1%40t1".to_string();
    let empty_sess = r#"{"sessions":[]}"#.to_string();

    // 5a-5d: no row (<120s / >=120s), no worktree, main checkout.
    let no_wt = serde_json::json!({"sessions":[{"key":"sp1/owl-1@t1","terminal":"t1","worktree":null,"omp_session_id":null}]}).to_string();
    let main_wt = serde_json::json!({"sessions":[{"key":"sp1/owl-1@t1","terminal":"t1","worktree":repo_s,"omp_session_id":null}]}).to_string();
    for (label, now_ms, body, expected) in [
        (
            "no row <120s",
            219_999,
            &empty_sess,
            "flight owl-1 is still starting: try again shortly",
        ),
        (
            "no row >=120s",
            220_000,
            &empty_sess,
            "flight owl-1's session did not report in: close the flight and make it again",
        ),
        (
            "no worktree",
            300_000,
            &no_wt,
            "flight owl-1 is still starting: try again shortly",
        ),
        (
            "main checkout",
            300_000,
            &main_wt,
            "flight owl-1 got no worktree: start it again",
        ),
    ] {
        let (res, _) = run_case(
            100_000,
            now_ms,
            live_idle.clone(),
            vec![],
            vec![
                (sess_prefix.clone(), 200, body.clone()),
                (sess_prefix.clone(), 200, body.clone()),
            ],
        );
        assert_eq!(res.unwrap_err().message, expected, "{label}");
    }

    // 5e. Shared worktree with labeled and unlabeled other towers + same flight id in another tower.
    let wt_sess = serde_json::json!({"sessions":[{"key":"sp1/owl-1@t1","terminal":"t1","worktree":wt_s,"omp_session_id":null}]}).to_string();
    let sp2_sess = serde_json::json!({"sessions":[{"key":"sp2/owl-1@t8","terminal":"t8","worktree":wt_s,"omp_session_id":null}]}).to_string();
    let sp3_sess = serde_json::json!({"sessions":[{"key":"sp3/lark-2@t9","terminal":"t9","worktree":wt_s,"omp_session_id":null}]}).to_string();
    let towers3 = serde_json::json!({"towers":[
        tower_rec("sp1", Some("alpha"), &repo_s),
        tower_rec("sp2", Some("beta"), "/other-beta"),
        tower_rec("sp3", None, ""),
    ]})
    .to_string();
    let (res, _) = run_case(
        100_000,
        300_000,
        hc_ls_json(&[
            ("t1", "live", Some("idle")),
            ("t8", "live", Some("idle")),
            ("t9", "live", Some("idle")),
        ]),
        vec![],
        vec![
            (sess_prefix.clone(), 200, wt_sess.clone()),
            ("/api/v1/towers".into(), 200, towers3),
            ("/api/v1/towers/sp1/sessions".into(), 200, wt_sess.clone()),
            ("/api/v1/towers/sp2/sessions".into(), 200, sp2_sess.clone()),
            ("/api/v1/towers/sp3/sessions".into(), 200, sp3_sess),
        ],
    );
    assert_eq!(
        res.unwrap_err().message,
        format!(
            "flight owl-1 shares its worktree {wt_s} with owl-1 of the beta tower (t8), lark-2 of another workspace (t9): bring it to the user"
        )
    );

    // 5f. Only an ended row shares worktree -> allowed past shared check; place checked BEFORE closed AND live holder.
    let ls_ended = hc_ls_json(&[
        ("t1", "live", Some("idle")),
        ("t2", "live", Some("idle")),
        ("t8", "finished", None),
    ]);
    let towers2 = serde_json::json!({"towers":[tower_rec("sp1", Some("alpha"), &repo_s), tower_rec("sp2", Some("beta"), "/other")]}).to_string();
    for (label, state) in [("closed", "closed"), ("live holder", "claimed")] {
        let (res, reqs) = run_case(
            100_000,
            300_000,
            ls_ended.clone(),
            vec![
                flight("owl-1", "t1", 100_000, &repo_s, &wt_s),
                flight("owl-2", "t2", 100_000, &repo_s, "/wt-2"),
            ],
            vec![
                (sess_prefix.clone(), 200, wt_sess.clone()),
                ("/api/v1/towers".into(), 200, towers2.clone()),
                ("/api/v1/towers/sp1/sessions".into(), 200, wt_sess.clone()),
                ("/api/v1/towers/sp2/sessions".into(), 200, sp2_sess.clone()),
                (sess_prefix.clone(), 200, wt_sess.clone()),
                (
                    "/api/v1/tickets/99999".into(),
                    200,
                    ticket_view_json(99999, "/elsewhere", state, Some("sp1/owl-2@t2"), None, &[]),
                ),
            ],
        );
        assert_eq!(
            res.unwrap_err().message,
            "ticket #99999 is in another place",
            "{label}"
        );
        assert!(
            reqs.iter().all(|(m, _, _)| m == "GET"),
            "{label}: no write allowed"
        );
    }

    // 5g. Unknown ticket 404 passes server error message through.
    let towers1 =
        serde_json::json!({"towers":[tower_rec("sp1", Some("alpha"), &repo_s)]}).to_string();
    let (res, _) = run_case(
        100_000,
        300_000,
        ls_ended.clone(),
        vec![],
        vec![
            (sess_prefix.clone(), 200, wt_sess.clone()),
            ("/api/v1/towers".into(), 200, towers1.clone()),
            ("/api/v1/towers/sp1/sessions".into(), 200, wt_sess.clone()),
            (sess_prefix.clone(), 200, wt_sess.clone()),
            (
                "/api/v1/tickets/99999".into(),
                404,
                r#"{"error":"not_found","message":"ticket #99999 not found"}"#.into(),
            ),
        ],
    );
    assert_eq!(res.unwrap_err().message, "ticket #99999 not found");

    // 5h. Live holder in run_assign refuses and records ZERO PUT/POST requests on the server.
    let (res, reqs) = run_case(
        100_000,
        300_000,
        ls_ended.clone(),
        vec![
            flight("owl-1", "t1", 100_000, &repo_s, &wt_s),
            flight("owl-2", "t2", 100_000, &repo_s, "/wt-2"),
        ],
        vec![
            (sess_prefix.clone(), 200, wt_sess.clone()),
            ("/api/v1/towers".into(), 200, towers1.clone()),
            ("/api/v1/towers/sp1/sessions".into(), 200, wt_sess.clone()),
            (sess_prefix.clone(), 200, wt_sess.clone()),
            (
                "/api/v1/tickets/99999".into(),
                200,
                ticket_view_json(99999, &repo_s, "claimed", Some("sp1/owl-2@t2"), None, &[]),
            ),
        ],
    );
    assert_eq!(
        res.unwrap_err().message,
        "ticket #99999 is held by sp1/owl-2@t2: ask its pilot to let it go"
    );
    assert!(
        reqs.iter().all(|(m, _, _)| m == "GET"),
        "live-holder refusal must send no PUT/POST: {reqs:?}"
    );

    // 5i. waits_for never gates assignment, and seen_holder from GET is forwarded in PUT body.
    let ok_assign = serde_json::json!({
        "recorded": true, "sent_back": false,
        "ticket": sample_ticket(99999, TicketState::Ready, None),
        "delivery_id": 7, "delivery_outcome": "idle_started"
    })
    .to_string();
    let (res, reqs) = run_case(
        100_000,
        300_000,
        ls_ended,
        vec![],
        vec![
            (sess_prefix.clone(), 200, wt_sess.clone()),
            ("/api/v1/towers".into(), 200, towers1),
            ("/api/v1/towers/sp1/sessions".into(), 200, wt_sess.clone()),
            (sess_prefix, 200, wt_sess),
            (
                "/api/v1/tickets/99999".into(),
                200,
                ticket_view_json(
                    99999,
                    &repo_s,
                    "claimed",
                    Some("sp1/gone@t8"),
                    None,
                    &[88888],
                ),
            ),
            (
                "/api/v1/tickets/99999/assignment?wait=true".into(),
                200,
                ok_assign,
            ),
        ],
    );
    assert_eq!(res.unwrap(), "assigned #99999 to owl-1");
    let put = reqs.last().unwrap();
    assert_eq!(put.0, "PUT");
    assert!(
        put.2.contains("\"seen_holder\":\"sp1/gone@t8\""),
        "got {}",
        put.2
    );

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn format_assign_response_reports_told_but_nothing_recorded_after_delivery() {
    for (label, state, holder, why) in [
        (
            "claimed by another",
            TicketState::Claimed,
            Some("sp1/owl-2@t2"),
            "sp1/owl-2@t2 holds it now",
        ),
        (
            "closed meanwhile",
            TicketState::Closed,
            None,
            "it was closed meanwhile",
        ),
    ] {
        let res = AssignTicketResponse {
            recorded: false,
            sent_back: false,
            ticket: sample_ticket(99999, state, holder),
            delivery_id: Some(9),
            delivery_outcome: Some(airport_protocol::WaitOutcome::IdleStarted),
        };
        assert_eq!(
            format_assign_response(&res, "owl-1", 99999, "")
                .unwrap_err()
                .message,
            format!(
                "told owl-1 of #99999, but {why}: nothing was recorded; tell owl-1's pilot with `flight send` that #99999 is not its ticket"
            ),
            "{label}"
        );
    }
}

#[test]
fn rival_warning_suffix_names_only_live_or_starting_rivals_of_this_tower() {
    let f1 = flight("owl-1", "t1", 1_000, "/repo", "/wt-1");
    let ctx = make_ctx(
        "http://127.0.0.1:0",
        "sp1",
        "/repo",
        vec![
            f1.clone(),
            flight("owl-2", "t2", 1_000, "/repo", "/wt-2"),
            flight("owl-3", "t3", 50_000, "/repo", "/wt-3"),
            flight("owl-4", "t4", 1_000, "/repo", "/wt-4"),
        ],
    );
    let live = HashMap::from([
        ("t1".into(), info("live", Some("idle"))),
        ("t2".into(), info("live", Some("idle"))),
        ("t3".into(), info("live", None)),
        ("t4".into(), info("finished", None)),
    ]);
    let clock = FakeClock::new(100_000);

    let cases: &[(&str, Option<&str>, &str)] = &[
        ("none", None, ""),
        ("own terminal", Some("t1"), ""),
        ("own earlier session key", Some("sp1/owl-1@t0"), ""),
        (
            "live rival by terminal",
            Some("t2"),
            "; it was assigned to owl-2 too, which has not claimed it: tell its pilot with `flight send`",
        ),
        (
            "starting rival by terminal",
            Some("t3"),
            "; it was assigned to owl-3 too, which has not claimed it: tell its pilot with `flight send`",
        ),
        ("ended rival omitted", Some("t4"), ""),
        ("closed flight session omitted", Some("sp1/gone@t9"), ""),
        ("other tower flight omitted", Some("sp2/lark-1@t8"), ""),
    ];
    for (label, assigned_to, expected) in cases {
        assert_eq!(
            rival_warning_suffix(&ctx, &f1, *assigned_to, &live, &clock),
            *expected,
            "{label}"
        );
    }
}

#[test]
fn concurrent_restart_mid_command_acts_on_flight_as_first_read_for_assign_and_send() {
    let (base, repo, wt, tok) = temp_repo("race");
    let (repo_s, wt_s, tok_s) = (
        repo.display().to_string(),
        wt.display().to_string(),
        tok.display().to_string(),
    );
    static STOP_OFF: AtomicBool = AtomicBool::new(false);

    // Case A: flight ended on t-old while another command started t-new (live in hc ls).
    for op in ["assign", "send"] {
        let rec = RecordingHttp::with_responses(vec![(200, r#"{"tickets":[]}"#.into())]);
        let ls = hc_ls_json(&[("t-old", "finished", None), ("t-new", "live", Some("idle"))]);
        let runner = ScriptedRunner::new(move |_, _| out(0, &ls));
        let err = run_op_with(
            op,
            &rec.url,
            &tok_s,
            &repo_s,
            vec![flight("owl-1", "t-old", 1_000, &repo_s, &wt_s)],
            "owl-1",
            "hello",
            200_000,
            &runner,
            &STOP_OFF,
        )
        .unwrap_err();
        assert_eq!(
            err.message, "flight owl-1's session has ended: start it again, on the user's yes",
            "{op}"
        );
        let reqs = rec.finish();
        assert_eq!(reqs.len(), 1, "{op}: expected only release-all");
        assert_eq!(reqs[0].1, "/api/v1/tickets/release-all");
        assert!(
            reqs[0].2.contains("sp1/owl-1@t-old") && !reqs[0].2.contains("t-new"),
            "{op}: {}",
            reqs[0].2
        );
    }

    // Case B: flight starting on t-old while t-new is live idle -> zero HTTP requests.
    for op in ["assign", "send"] {
        let rec = RecordingHttp::start();
        let ls = hc_ls_json(&[("t-old", "live", None), ("t-new", "live", Some("idle"))]);
        let runner = ScriptedRunner::new(move |_, _| out(0, &ls));
        let err = run_op_with(
            op,
            &rec.url,
            &tok_s,
            &repo_s,
            vec![flight("owl-1", "t-old", 150_000, &repo_s, &wt_s)],
            "owl-1",
            "hello",
            200_000,
            &runner,
            &STOP_OFF,
        )
        .unwrap_err();
        assert_eq!(
            err.message, "flight owl-1 is still starting: try again shortly",
            "{op}"
        );
        assert!(rec.finish().is_empty(), "{op}: expected zero HTTP requests");
    }

    // Case C: flight live on t-old while t-new is also live -> delivery targets t-old only.
    {
        let wt_sess = serde_json::json!({"sessions":[{"key":"sp1/owl-1@t-old","terminal":"t-old","worktree":wt_s,"omp_session_id":null}]}).to_string();
        let towers =
            serde_json::json!({"towers":[tower_rec("sp1", Some("alpha"), &repo_s)]}).to_string();
        let ok_deliv = serde_json::json!({
            "delivery": {
                "id": 1, "tower_id": "sp1", "terminal_key": "t-old", "kind": "direct",
                "sender": "controller", "nonce": "0123456789ab", "payload": "hi",
                "state": "delivered", "ack_mode": "idle_started", "expect_report": false,
                "created_at": 1, "expires_at": 5001
            },
            "outcome": "idle_started"
        })
        .to_string();
        let rec = RecordingHttp::with_responses(vec![
            (200, wt_sess.clone()),
            (200, towers),
            (200, wt_sess),
            (200, ok_deliv),
        ]);
        let ls = hc_ls_json(&[
            ("t-old", "live", Some("idle")),
            ("t-new", "live", Some("idle")),
        ]);
        let runner = ScriptedRunner::new(move |_, _| out(0, &ls));
        assert_eq!(
            run_op_with(
                "send",
                &rec.url,
                &tok_s,
                &repo_s,
                vec![flight("owl-1", "t-old", 1_000, &repo_s, &wt_s)],
                "owl-1",
                "hi",
                200_000,
                &runner,
                &STOP_OFF,
            )
            .unwrap(),
            "sent to owl-1"
        );
        let reqs = rec.finish();
        let post = reqs.last().unwrap();
        assert_eq!(post.0, "POST");
        assert!(post.2.contains("\"terminal_key\":\"t-old\"") && !post.2.contains("t-new"));
    }

    let _ = fs::remove_dir_all(&base);
}
