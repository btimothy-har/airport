use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::test_env::env_of;
use crate::test_support::{FakeClock, RecordingHttp};
use airport_machine::run::{CommandOutput, RunOptions};
use airport_protocol::{FlightRecord, Ticket, TicketState, Tower};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::time::{SystemTime, UNIX_EPOCH};

type RunnerFn = Box<dyn Fn(&str, &[&str]) -> CommandOutput + Send + Sync>;

struct ScriptedRunner(Mutex<Vec<Vec<String>>>, RunnerFn);
impl ScriptedRunner {
    fn new<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync + 'static>(f: F) -> Self {
        Self(Mutex::new(Vec::new()), Box::new(f))
    }
    fn calls(&self) -> Vec<Vec<String>> {
        self.0.lock().unwrap().clone()
    }
}
impl CommandRunner for ScriptedRunner {
    fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
        self.0.lock().unwrap().push(
            std::iter::once(prog)
                .chain(args.iter().copied())
                .map(String::from)
                .collect(),
        );
        (self.1)(prog, args)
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

fn flight(id: &str, terminal: &str, launched: i64, main: &str, wt: &str) -> FlightRecord {
    serde_json::from_value(serde_json::json!({
        "id": id, "title": format!("flight {id}"), "charter": "work",
        "repo": {"key": main, "label": "alpha", "main": main},
        "effort": null, "terminal": terminal, "launched": launched,
        "copy": {"kind": "full", "path": wt, "branch": format!("wt/{id}"), "base": "refs/heads/main"}
    }))
    .unwrap()
}

fn tower_rec(id: &str, label: Option<&str>, place: &str) -> Tower {
    serde_json::from_value(serde_json::json!({
        "id": id, "place_key": place, "place_path": place, "repo_label": label,
        "controller_terminal_key": null, "taken_from": null, "reports_enabled": false,
        "created_at": 0, "label": label
    }))
    .unwrap()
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
    let arr: Vec<_> = items
        .iter()
        .map(|(a, s, st)| match st {
            Some(v) => serde_json::json!({"address": a, "state": s, "status": v}),
            None => serde_json::json!({"address": a, "state": s}),
        })
        .collect();
    serde_json::json!({"terminals": arr}).to_string()
}

fn sess_json(key: &str, term: &str, wt: Option<&str>) -> String {
    serde_json::json!({"sessions":[{"key":key,"terminal":term,"worktree":wt,"omp_session_id":null}]})
        .to_string()
}

fn towers_json(items: &[(&str, Option<&str>, &str)]) -> String {
    let list: Vec<_> = items
        .iter()
        .map(|(id, l, p)| tower_rec(id, *l, p))
        .collect();
    serde_json::json!({"towers": list}).to_string()
}

fn ticket_view_json(
    id: i64,
    place: &str,
    state: &str,
    holder: Option<&str>,
    waits: &[i64],
) -> String {
    let wf: Vec<_> = waits
        .iter()
        .map(|w| serde_json::json!({"id":w,"state":"ready","title":"dep","closed_as":null}))
        .collect();
    serde_json::json!({
        "ticket": {
            "id": id, "place_key": place, "place_label": "alpha", "title": "t", "body": "b",
            "state": state, "rank": null, "filed_by": "controller", "holder": holder,
            "assigned_to": null, "claimed_at": null, "branch": null, "pull": null,
            "closed_as": null, "parent": null, "created_at": 1, "updated_at": 1
        },
        "updates": [], "children": [], "parent_ref": null, "waits_for": wf, "labels": []
    })
    .to_string()
}

fn sample_ticket(id: i64, state: TicketState, holder: Option<&str>) -> Ticket {
    serde_json::from_value(serde_json::json!({
        "id": id, "place_key": "/repo", "place_label": "alpha", "title": "t", "body": "b",
        "state": state, "rank": null, "filed_by": "controller", "holder": holder,
        "assigned_to": null, "claimed_at": null, "branch": null, "pull": null,
        "closed_as": null, "parent": null, "created_at": 1, "updated_at": 1
    }))
    .unwrap()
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
    let env = env_of(&[
        (SERVER_URL_ENV, url),
        (TOKEN_FILE_ENV, tok),
        (ADMIN_TOKEN_FILE_ENV, tok),
        ("AIRPORT_SPACE", "sp1"),
    ]);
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
    let held = |h: &str, m: &str| Some(format!("ticket #99999 is held by {h}{m}"));
    let ask = |h: &str| held(h, ": ask its pilot to let it go");
    #[rustfmt::skip]
    let cases = [
        ("unheld ready", TicketState::Ready, None, None),
        ("done live", TicketState::Done, Some("sp1/owl-2@t2"), None),
        ("done ended", TicketState::Done, Some("sp1/owl-4@t4"), None),
        ("done closed live", TicketState::Done, Some("sp1/gone@t-closed-live"), None),
        ("own current", TicketState::Claimed, Some("sp1/owl-1@t1"), None),
        ("own earlier", TicketState::Claimed, Some("sp1/owl-1@t0"), None),
        ("claimed live", TicketState::Claimed, Some("sp1/owl-2@t2"), ask("sp1/owl-2@t2")),
        ("claimed starting", TicketState::Claimed, Some("sp1/owl-3@t3"), ask("sp1/owl-3@t3")),
        ("claimed ended", TicketState::Claimed, Some("sp1/owl-4@t4"), None),
        ("blocked ended", TicketState::Blocked, Some("sp1/owl-4@t4"), None),
        ("blocked live", TicketState::Blocked, Some("sp1/owl-2@t2"), ask("sp1/owl-2@t2")),
        ("blocked starting", TicketState::Blocked, Some("sp1/owl-3@t3"), ask("sp1/owl-3@t3")),
        ("ready ended listed", TicketState::Ready, Some("sp1/owl-4@t4"), held("sp1/owl-4@t4", ": the session of flight owl-4 has ended: close that flight, or start it again on the user's yes")),
        ("closed live", TicketState::Claimed, Some("sp1/gone@t-closed-live"), held("sp1/gone@t-closed-live", ", whose terminal t-closed-live may still run: end it in Herdr")),
        ("closed finished", TicketState::Claimed, Some("sp1/gone@t-closed-done"), None),
        ("closed gone", TicketState::Claimed, Some("sp1/gone@t-missing"), None),
        ("other tower live", TicketState::Claimed, Some("sp2/lark-1@t-other-live"), held("sp2/lark-1@t-other-live", ", a flight of another tower: bring it to the user")),
        ("other tower finished", TicketState::Claimed, Some("sp2/lark-1@t-other-done"), None),
        ("other tower gone", TicketState::Claimed, Some("sp2/lark-1@t-missing"), None),
        ("other listed earlier", TicketState::Claimed, Some("sp1/owl-2@t-earlier"), ask("sp1/owl-2@t-earlier")),
    ];
    for (label, state, holder, expected) in cases {
        let got = check_ticket_holder(&ctx, &f1, 99999, state, holder, &live, &clock);
        match expected {
            None => assert!(got.is_ok(), "{label}: expected Ok, got {got:?}"),
            Some(msg) => assert_eq!(got.unwrap_err().message, msg, "{label}"),
        }
    }
    let warn = |id: &str| {
        format!(
            "; it was assigned to {id} too, which has not claimed it: tell its pilot with `flight send`"
        )
    };
    for (label, assigned_to, expected) in [
        ("none", None, String::new()),
        ("own terminal", Some("t1"), String::new()),
        ("own earlier", Some("sp1/owl-1@t0"), String::new()),
        ("live rival", Some("t2"), warn("owl-2")),
        ("starting rival", Some("t3"), warn("owl-3")),
        ("ended rival", Some("t4"), String::new()),
        ("closed rival", Some("sp1/gone@t9"), String::new()),
        ("other tower", Some("sp2/lark-1@t8"), String::new()),
    ] {
        assert_eq!(
            rival_warning_suffix(&ctx, &f1, assigned_to, &live, &clock),
            expected,
            "{label}"
        );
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

    // 1. Invalid text, 2. prefix flight-id, 3. unreadable hc ls: each sends zero HTTP requests.
    for (label, fl, target, text, allow_hc, exact, expected) in [
        (
            "bad text",
            vec![],
            "nope",
            "bad\x1btext",
            false,
            true,
            "assign needs a text of at most 2000 characters, with no control character or line separator but newline and tab",
        ),
        (
            "prefix id",
            vec![flight("owl-10", "t1", 1000, &repo_s, &wt_s)],
            "owl-1",
            "",
            false,
            true,
            "no flight owl-1",
        ),
        (
            "bad hc ls",
            vec![flight("owl-1", "t1", 1000, &repo_s, &wt_s)],
            "owl-1",
            "",
            true,
            false,
            "hc ls",
        ),
    ] {
        let rec = RecordingHttp::start();
        let r = ScriptedRunner::new(move |_, _| {
            assert!(allow_hc, "{label}: hc must not run");
            out(1, "not json")
        });
        let err = run_op_with(
            "assign", &rec.url, &tok_s, &repo_s, fl, target, text, 200_000, &r, &STOP_OFF,
        )
        .unwrap_err();
        if exact {
            assert_eq!(err.message, expected, "{label}");
        } else {
            assert!(
                err.message.contains(expected),
                "{label}: got {}",
                err.message
            );
        }
        assert!(allow_hc || r.calls().is_empty(), "{label}");
        assert!(rec.finish().is_empty(), "{label}: expected zero HTTP");
    }

    // 4. Stop arriving while hc ls is read returns STOPPED_SEND with zero writes (recorded to end).
    {
        static STOP_DURING_LS: AtomicBool = AtomicBool::new(false);
        STOP_DURING_LS.store(false, Ordering::SeqCst);
        let r = ScriptedRunner::new(|_, _| {
            STOP_DURING_LS.store(true, Ordering::SeqCst);
            out(0, &hc_ls_json(&[("t1", "live", Some("idle"))]))
        });
        let rec = RecordingHttp::with_responses(vec![(200, r#"{"sessions":[]}"#.into())]);
        let fl = vec![flight("owl-1", "t1", 1000, &repo_s, &wt_s)];
        let err = run_op_with(
            "assign",
            &rec.url,
            &tok_s,
            &repo_s,
            fl,
            "owl-1",
            "",
            200_000,
            &r,
            &STOP_DURING_LS,
        )
        .unwrap_err();
        assert_eq!(err.message, STOPPED_SEND);
        let calls = rec.finish();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "GET");
        assert!(calls[0].1.starts_with("/api/v1/towers/sp1/sessions"));
    }

    let run_case =
        |now_ms: i64, ls: String, flights: Vec<FlightRecord>, routes: Vec<(&str, u16, String)>| {
            let prefixes: Vec<String> = routes.iter().map(|(p, _, _)| (*p).into()).collect();
            let rec =
                RecordingHttp::with_responses(routes.into_iter().map(|(_, s, b)| (s, b)).collect());
            let r = ScriptedRunner::new(move |_, _| out(0, &ls));
            let fl = if flights.is_empty() {
                vec![flight("owl-1", "t1", 100_000, &repo_s, &wt_s)]
            } else {
                flights
            };
            let res = run_op_with(
                "assign", &rec.url, &tok_s, &repo_s, fl, "owl-1", "", now_ms, &r, &STOP_OFF,
            );
            let reqs = rec.finish();
            assert_eq!(
                reqs.len(),
                prefixes.len(),
                "unexpected HTTP requests: {reqs:?}"
            );
            for ((m, p, _), exp) in reqs.iter().zip(&prefixes) {
                assert!(p.starts_with(exp), "expected {exp}, got {m} {p}");
            }
            (res, reqs)
        };

    let live_idle = hc_ls_json(&[("t1", "live", Some("idle"))]);
    let sp = "/api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-1%40t1";
    let empty_s = r#"{"sessions":[]}"#.to_string();
    let no_wt = sess_json("sp1/owl-1@t1", "t1", None);
    let main_wt = sess_json("sp1/owl-1@t1", "t1", Some(&repo_s));
    for (label, now_ms, body, expected) in [
        (
            "no row <120s",
            219_999,
            &empty_s,
            "flight owl-1 is still starting: try again shortly",
        ),
        (
            "no row >=120s",
            220_000,
            &empty_s,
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
            now_ms,
            live_idle.clone(),
            vec![],
            vec![(sp, 200, body.clone()), (sp, 200, body.clone())],
        );
        assert_eq!(res.unwrap_err().message, expected, "{label}");
    }

    // Shared worktree with labeled + unlabeled other towers and same flight id in another tower.
    let wt_row = sess_json("sp1/owl-1@t1", "t1", Some(&wt_s));
    let sp2_row = sess_json("sp2/owl-1@t8", "t8", Some(&wt_s));
    let sp3_row = sess_json("sp3/lark-2@t9", "t9", Some(&wt_s));
    let t3 = towers_json(&[
        ("sp1", Some("alpha"), &repo_s),
        ("sp2", Some("beta"), "/other"),
        ("sp3", None, ""),
    ]);
    let (res, _) = run_case(
        300_000,
        hc_ls_json(&[
            ("t1", "live", Some("idle")),
            ("t8", "live", Some("idle")),
            ("t9", "live", Some("idle")),
        ]),
        vec![],
        vec![
            (sp, 200, wt_row.clone()),
            ("/api/v1/towers", 200, t3),
            ("/api/v1/towers/sp1/sessions", 200, wt_row.clone()),
            ("/api/v1/towers/sp2/sessions", 200, sp2_row.clone()),
            ("/api/v1/towers/sp3/sessions", 200, sp3_row),
        ],
    );
    assert_eq!(
        res.unwrap_err().message,
        format!(
            "flight owl-1 shares its worktree {wt_s} with owl-1 of the beta tower (t8), lark-2 of another workspace (t9): bring it to the user"
        )
    );

    let t1 = towers_json(&[("sp1", Some("alpha"), &repo_s)]);
    let base_routes = |tail: Vec<(&'static str, u16, String)>| {
        let mut v = vec![
            (sp, 200, wt_row.clone()),
            ("/api/v1/towers", 200, t1.clone()),
            ("/api/v1/towers/sp1/sessions", 200, wt_row.clone()),
            (sp, 200, wt_row.clone()),
        ];
        v.extend(tail);
        v
    };

    // Ended row sharing worktree passes; place checked BEFORE closed AND live holder.
    let ls_ended = hc_ls_json(&[
        ("t1", "live", Some("idle")),
        ("t2", "live", Some("idle")),
        ("t8", "finished", None),
    ]);
    let two_fl = || {
        vec![
            flight("owl-1", "t1", 100_000, &repo_s, &wt_s),
            flight("owl-2", "t2", 100_000, &repo_s, "/wt-2"),
        ]
    };
    let t2 = towers_json(&[
        ("sp1", Some("alpha"), &repo_s),
        ("sp2", Some("beta"), "/other"),
    ]);
    for (label, state) in [("closed", "closed"), ("live holder", "claimed")] {
        let (res, reqs) = run_case(
            300_000,
            ls_ended.clone(),
            two_fl(),
            vec![
                (sp, 200, wt_row.clone()),
                ("/api/v1/towers", 200, t2.clone()),
                ("/api/v1/towers/sp1/sessions", 200, wt_row.clone()),
                ("/api/v1/towers/sp2/sessions", 200, sp2_row.clone()),
                (sp, 200, wt_row.clone()),
                (
                    "/api/v1/tickets/99999",
                    200,
                    ticket_view_json(99999, "/elsewhere", state, Some("sp1/owl-2@t2"), &[]),
                ),
            ],
        );
        assert_eq!(
            res.unwrap_err().message,
            "ticket #99999 is in another place",
            "{label}"
        );
        assert!(reqs.iter().all(|(m, _, _)| m == "GET"), "{label}: {reqs:?}");
    }

    // 404 pass-through; live-holder refusal records zero PUT/POST; waits_for non-gating + seen_holder forwarded.
    let (res, _) = run_case(
        300_000,
        ls_ended.clone(),
        vec![],
        base_routes(vec![(
            "/api/v1/tickets/99999",
            404,
            r#"{"error":"not_found","message":"ticket #99999 not found"}"#.into(),
        )]),
    );
    assert_eq!(res.unwrap_err().message, "ticket #99999 not found");

    let (res, reqs) = run_case(
        300_000,
        ls_ended.clone(),
        two_fl(),
        base_routes(vec![(
            "/api/v1/tickets/99999",
            200,
            ticket_view_json(99999, &repo_s, "claimed", Some("sp1/owl-2@t2"), &[]),
        )]),
    );
    assert_eq!(
        res.unwrap_err().message,
        "ticket #99999 is held by sp1/owl-2@t2: ask its pilot to let it go"
    );
    assert!(
        reqs.iter().all(|(m, _, _)| m == "GET"),
        "live-holder refusal must send no PUT/POST: {reqs:?}"
    );

    let ok_assign = serde_json::json!({
        "recorded": true, "sent_back": false, "ticket": sample_ticket(99999, TicketState::Ready, None),
        "delivery_id": 7, "delivery_outcome": "idle_started"
    })
    .to_string();
    let (res, reqs) = run_case(
        300_000,
        ls_ended,
        vec![],
        base_routes(vec![
            (
                "/api/v1/tickets/99999",
                200,
                ticket_view_json(99999, &repo_s, "claimed", Some("sp1/gone@t8"), &[88888]),
            ),
            ("/api/v1/tickets/99999/assignment?wait=true", 200, ok_assign),
        ]),
    );
    let assigned = res.unwrap();
    assert!(assigned.contains("#99999") && assigned.contains("owl-1"));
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
fn concurrent_restart_mid_command_acts_on_flight_as_first_read_for_assign_and_send() {
    let (base, repo, wt, tok) = temp_repo("race");
    let (repo_s, wt_s, tok_s) = (
        repo.display().to_string(),
        wt.display().to_string(),
        tok.display().to_string(),
    );
    static STOP_OFF: AtomicBool = AtomicBool::new(false);

    // Cases A & B: ended on t-old (release-all ONLY for t-old) and starting on t-old (zero HTTP) while t-new is live.
    for (ended, launched, old_state, expected) in [
        (
            true,
            1_000,
            "finished",
            "flight owl-1's session has ended: start it again, on the user's yes",
        ),
        (
            false,
            150_000,
            "live",
            "flight owl-1 is still starting: try again shortly",
        ),
    ] {
        for op in ["assign", "send"] {
            let resps = if ended {
                vec![(200, r#"{"tickets":[]}"#.into())]
            } else {
                vec![]
            };
            let rec = RecordingHttp::with_responses(resps);
            let ls = hc_ls_json(&[("t-old", old_state, None), ("t-new", "live", Some("idle"))]);
            let r = ScriptedRunner::new(move |_, _| out(0, &ls));
            let fl = vec![flight("owl-1", "t-old", launched, &repo_s, &wt_s)];
            let err = run_op_with(
                op, &rec.url, &tok_s, &repo_s, fl, "owl-1", "hello", 200_000, &r, &STOP_OFF,
            )
            .unwrap_err();
            assert_eq!(err.message, expected, "{op}");
            assert_eq!(
                r.calls(),
                vec![vec!["hc", "ls", "--all", "--json"]],
                "{op}: unexpected hc calls"
            );
            let reqs = rec.finish();
            if ended {
                assert_eq!(
                    reqs.len(),
                    1,
                    "{op}: expected only release-all, got {reqs:?}"
                );
                assert_eq!(reqs[0].1, "/api/v1/tickets/release-all");
                assert!(
                    reqs[0].2.contains("sp1/owl-1@t-old") && !reqs[0].2.contains("t-new"),
                    "{op}: {}",
                    reqs[0].2
                );
            } else {
                assert!(
                    reqs.is_empty(),
                    "{op}: expected zero HTTP requests, got {reqs:?}"
                );
            }
        }
    }

    // Case C: live on t-old while t-new is live -> delivery targets t-old only.
    {
        let wt_row = sess_json("sp1/owl-1@t-old", "t-old", Some(&wt_s));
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
            (200, wt_row.clone()),
            (200, towers_json(&[("sp1", Some("alpha"), &repo_s)])),
            (200, wt_row),
            (200, ok_deliv),
        ]);
        let ls = hc_ls_json(&[
            ("t-old", "live", Some("idle")),
            ("t-new", "live", Some("idle")),
        ]);
        let r = ScriptedRunner::new(move |_, _| out(0, &ls));
        let fl = vec![flight("owl-1", "t-old", 1_000, &repo_s, &wt_s)];
        let sent = run_op_with(
            "send", &rec.url, &tok_s, &repo_s, fl, "owl-1", "hi", 200_000, &r, &STOP_OFF,
        )
        .unwrap();
        assert!(sent.contains("owl-1"));
        let reqs = rec.finish();
        let pairs: Vec<(&str, &str)> = reqs
            .iter()
            .map(|(m, p, _)| (m.as_str(), p.as_str()))
            .collect();
        assert_eq!(
            pairs,
            vec![
                (
                    "GET",
                    "/api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-1%40t-old"
                ),
                ("GET", "/api/v1/towers"),
                ("GET", "/api/v1/towers/sp1/sessions"),
                ("POST", "/api/v1/deliveries?wait=true"),
            ]
        );
        let with_body: Vec<&str> = reqs
            .iter()
            .filter(|(_, _, b)| !b.is_empty())
            .map(|(_, _, b)| b.as_str())
            .collect();
        assert_eq!(with_body.len(), 1);
        assert!(
            with_body[0].contains("\"terminal_key\":\"t-old\"") && !with_body[0].contains("t-new")
        );
        assert_eq!(r.calls(), vec![vec!["hc", "ls", "--all", "--json"]]);
    }
    let _ = fs::remove_dir_all(&base);
}
