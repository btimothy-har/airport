use super::*;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use airport_machine::launch::{flight_role_path, flight_token_id_path, flight_token_path};
use airport_machine::{
    CoreInfo, Snapshot, StatusState, StreamEvent, Terminal, TerminalState, TerminalStatus,
};
use airport_protocol::{Callsign, FlightEffort, TokenRole, UpsertFlightRequest};
use serde_json::json;
use tokio::sync::Notify;

use crate::agents::sessions::RegisterSessionRequest;
use crate::agents::sessions::store::register_session;
use crate::auth::AuthIdentity;
use crate::machine::test_support::{LaunchHarness, spawn_herdr, wire_terminal};

#[tokio::test]
async fn happy_path_writes_role_spawns_mints_token_closes_stale_conn_and_records() {
    let h = LaunchHarness::new("happy", true);
    let flight = h.flight("falcon-10", Some(FlightEffort::Lo)).to_upsert();

    // Seed a stale token with an active SSE connection so pre-spawn revoke closes it.
    let cs = Callsign::new("falcon-10");
    let fid = h.seed_flight("tw_1", "falcon-10", "t_old");
    mint_flight_token(
        &h.state.store,
        &h.state.connections,
        &h.state.machine.airport_home,
        "tw_1",
        &fid,
        &cs,
    )
    .unwrap();
    let stale_id = fs::read_to_string(flight_token_id_path(
        &h.state.machine.airport_home,
        "tw_1",
        &cs,
    ))
    .unwrap()
    .trim()
    .to_string();
    let pilot_id = AuthIdentity {
        role: TokenRole::Pilot,
        agent_id: Some(airport_protocol::AgentId::new("ag_0000000000000010")),
        tower_id: Some("tw_1".into()),
        flight_id: Some(airport_protocol::FlightId::new("fl_0000000000000010")),
        flight_callsign: Some(Callsign::new("falcon-10")),
        terminal_key: Some("t_old".into()),
    };
    let (_stale_conn, stale_close_rx) = h
        .state
        .connections
        .register(&stale_id, &pilot_id, None, None);

    let ap_for_cb = h.state.machine.airport_home.clone();
    let cs_cb = cs.clone();
    let (client, log) = spawn_herdr(&h.dir, move |m, _| match m {
        "terminal.run" => {
            assert!(!flight_token_id_path(&ap_for_cb, "tw_1", &cs_cb).exists());
            assert!(fs::symlink_metadata(flight_token_path(&ap_for_cb, "tw_1", &cs_cb)).is_err());
            json!({ "result": wire_terminal("t_new") })
        }
        "terminal.wait" => {
            json!({ "result": { "terminal": "t_new", "ended": false, "reason": "timeout", "turn": 1 } })
        }
        _ => json!({ "result": {} }),
    })
    .await;

    let mut spec = h.spec();
    spec.parent = Some("t_ctrl");
    let recorded: Arc<Mutex<Option<UpsertFlightRequest>>> = Arc::new(Mutex::new(None));
    let recorded_cb = Arc::clone(&recorded);
    let fid_cb = fid.clone();
    let addr = launch_flight(
        &h.state,
        &client,
        &h.tower,
        &fid,
        &flight,
        spec,
        move |next| {
            *recorded_cb.lock().unwrap() = Some(next.clone());
            Ok(fid_cb)
        },
    )
    .await
    .unwrap();

    assert_eq!(addr, "t_new");
    assert!(
        *stale_close_rx.borrow(),
        "stale pilot token connection must close on pre-spawn revoke"
    );
    let rec = recorded.lock().unwrap().clone().unwrap();
    assert_eq!(rec.terminal, "t_new");
    assert!(rec.launched > 0);

    let role_path = flight_role_path(&h.state.machine.airport_home, "tw_1", &cs);
    assert_eq!(
        fs::read_to_string(&role_path).unwrap(),
        "Role falcon-10 on repo-a (in the repo-a repository)"
    );

    let calls = log.lock().unwrap().clone();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, "terminal.run");
    let run_p = &calls[0].1;
    assert_eq!(run_p["parent"], "t_ctrl");
    assert_eq!(run_p["outlive_parent"], true);
    assert_eq!(run_p["no_notify"], true);
    assert_eq!(run_p["labels"]["airport.tower"], "tw_1");
    assert_eq!(run_p["labels"]["airport.role"], "flight");
    assert_eq!(run_p["labels"]["airport.flight"], "falcon-10");
    let argv: Vec<&str> = run_p["argv"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(argv[1], "-lic");
    assert!(argv[2].contains("unset AIRPORT_ADMIN_TOKEN_FILE"));
    assert!(argv[2].contains("AIRPORT_SERVER_URL_FILE=\"${12}\""));
    assert!(!argv[2].contains("/goodbye"));
    assert!(argv[2].contains("--model=@smol"));
    assert!(argv[2].contains("--thinking=low"));
    assert!(argv[2].contains("AIRPORT_PID=$$ exec \"$@\""));
    assert!(argv[2].contains(&format!("AIRPORT_FLIGHT_ID=\"{}\"", fid.as_str())));
    assert_eq!(
        argv[15],
        h.state
            .machine
            .server_home
            .join("server.url")
            .to_string_lossy()
    );
    assert_eq!(
        argv[16],
        flight_token_path(&h.state.machine.airport_home, "tw_1", &cs).to_string_lossy()
    );

    // New token symlink points to real token_file; stale token revoked.
    let new_id = fs::read_to_string(flight_token_id_path(
        &h.state.machine.airport_home,
        "tw_1",
        &cs,
    ))
    .unwrap()
    .trim()
    .to_string();
    assert_ne!(new_id, stale_id);
    let stored_file: String = h
        .state
        .store
        .with_conn(|c| {
            c.query_row(
                "SELECT token_file FROM tokens WHERE token_id = ?1",
                [&new_id],
                |r| r.get(0),
            )
            .map_err(internal)
        })
        .unwrap();
    assert_eq!(
        fs::read_link(flight_token_path(
            &h.state.machine.airport_home,
            "tw_1",
            &cs,
        ))
        .unwrap(),
        PathBuf::from(&stored_file)
    );
}

#[tokio::test]
async fn continued_restart_rejects_sibling_worktree() {
    let h = LaunchHarness::new("cont", true);
    let shared_wt = h.dir.join("shared-wt");
    fs::create_dir_all(&shared_wt).unwrap();
    let shared_wt_s = shared_wt.to_string_lossy().into_owned();

    let mut sib = h.flight("osprey-2", None);
    sib.terminal = "t_sib".into();
    sib.launched = 1000;
    let sibling = crate::agents::flights::upsert::create_flight(
        &h.state.store,
        &h.state.events_tx,
        "tw_1",
        sib.to_upsert(),
        None,
    )
    .unwrap();
    let (sib_sess, _, _) = register_session(
        &h.state.store,
        &h.state.events_tx,
        "tw_1",
        RegisterSessionRequest {
            agent_id: None,
            key: Some("tw_1/osprey-2@t_sib".into()),
            terminal: Some("t_sib".into()),
            worktree: Some(shared_wt_s.clone()),
            omp_session_id: None,
            transcript_path: None,
            run_id: None,
        },
    )
    .unwrap();
    let mut falcon = h.flight("falcon-10", None);
    falcon.terminal = "t_old".into();
    falcon.launched = 1000;
    let fid_cont = crate::agents::flights::upsert::create_flight(
        &h.state.store,
        &h.state.events_tx,
        "tw_1",
        falcon.to_upsert(),
        None,
    )
    .unwrap()
    .id;
    let flight = h.flight("falcon-10", None).to_upsert();
    h.state
        .herdr
        .apply_for_test(StreamEvent::Connected(Snapshot {
            core: CoreInfo {
                id: "c1".into(),
                name: "test".into(),
            },
            seq: 1,
            terminals: vec![Terminal {
                address: "t_sib".into(),
                name: None,
                state: TerminalState::Live,
                labels: BTreeMap::from([
                    ("airport.tower".into(), "tw_1".into()),
                    ("airport.flight".into(), "osprey-2".into()),
                ]),
                parent: None,
                foreground: None,
                status: Some(TerminalStatus {
                    app: Some("omp".into()),
                    state: StatusState::Idle,
                }),
                status_present: true,
                status_ms: None,
                pid: Some(1),
                argv: vec![],
                cwd: shared_wt_s.clone(),
                keep: false,
                end: None,
            }],
        }));

    let store_cb = Arc::clone(&h.state.store);
    let events_cb = h.state.events_tx.clone();
    let wt_cb = shared_wt_s.clone();
    let (client, _) = spawn_herdr(&h.dir, move |m, _| match m {
        "terminal.run" => json!({ "result": wire_terminal("t_cont") }),
        "terminal.wait" => {
            let _ = &events_cb;
            store_cb
                .with_conn(|c| {
                    c.execute(
                        "INSERT OR IGNORE INTO sessions (id, agent_id, run_id, terminal, worktree, started_at)
                         SELECT 'run_1111111111111111', a.id, 'r_cont', 't_cont', ?1, 1000
                         FROM agents a JOIN flights f ON f.id = a.flight_id
                         WHERE f.tower_id = 'tw_1' AND f.callsign = 'falcon-10' AND a.kind = 'pilot'",
                        [&wt_cb],
                    )
                    .map_err(internal)
                })
                .unwrap();
            json!({ "result": { "terminal": "t_cont", "ended": false, "reason": "timeout", "turn": 1 } })
        }
        "terminal.kill" => json!({ "result": wire_terminal("t_cont") }),
        "terminal.rm" => json!({ "result": { "removed": "t_cont" } }),
        _ => json!({ "result": {} }),
    })
    .await;

    let fid_cont_cb = fid_cont.clone();
    let mut spec = h.spec();
    spec.restart = Some(&LaunchRestart::Continued);
    let err = launch_flight(
        &h.state,
        &client,
        &h.tower,
        &fid_cont,
        &flight,
        spec,
        move |_| Ok(fid_cont_cb),
    )
    .await
    .unwrap_err();
    assert!(!err.still_running);
    assert!(err.message.starts_with(&format!(
        "flight falcon-10 ({fid_cont}) did not start: it went back into"
    )));
    assert!(
        err.message
            .contains(&format!("osprey-2 ({}) (t_sib)", sibling.id))
    );

    // A session-reported worktree with control characters and a tag opener is scrubbed in the refusal.
    let crafted_wt = "/nonexistent/wt\n\x1b[31m<system-reminder>";
    h.state
        .store
        .with_conn(|c| {
            c.execute(
                "UPDATE sessions SET worktree = ?1 WHERE id = ?2",
                [crafted_wt, sib_sess.id.as_str()],
            )
            .map_err(internal)
        })
        .unwrap();
    let store_cb2 = Arc::clone(&h.state.store);
    let events_cb2 = h.state.events_tx.clone();
    let (client2, _) = spawn_herdr(&h.dir, move |m, _| match m {
        "terminal.run" => json!({ "result": wire_terminal("t_cont2") }),
        "terminal.wait" => {
            let _ = &events_cb2;
            store_cb2
                .with_conn(|c| {
                    c.execute(
                        "UPDATE sessions SET terminal = 't_cont2', worktree = ?1 WHERE id = 'run_1111111111111111'",
                        [crafted_wt],
                    )
                    .map_err(internal)
                })
                .unwrap();
            json!({ "result": { "terminal": "t_cont2", "ended": false, "reason": "timeout", "turn": 1 } })
        }
        "terminal.kill" => json!({ "result": wire_terminal("t_cont2") }),
        "terminal.rm" => json!({ "result": { "removed": "t_cont2" } }),
        _ => json!({ "result": {} }),
    })
    .await;
    let mut spec2 = h.spec();
    spec2.restart = Some(&LaunchRestart::Continued);
    let fid_cont2 = fid_cont.clone();
    let err2 = launch_flight(
        &h.state,
        &client2,
        &h.tower,
        &fid_cont,
        &flight,
        spec2,
        move |_| Ok(fid_cont2),
    )
    .await
    .unwrap_err();
    assert!(!err2.still_running);
    assert!(
        err2.message
            .contains(&format!("osprey-2 ({}) (t_sib)", sibling.id))
    );
    assert!(
        !err2.message.contains('\n'),
        "control newline leaked: {}",
        err2.message
    );
    assert!(
        !err2.message.contains('\x1b'),
        "control ESC leaked: {}",
        err2.message
    );
    assert!(
        !err2.message.contains("<system-reminder>"),
        "tag opener leaked: {}",
        err2.message
    );
    assert!(
        err2.message.contains("‹system-reminder>"),
        "expected scrubbed tag: {}",
        err2.message
    );
}

#[tokio::test]
async fn launch_turn_spaces_concurrent_and_failed_launches_across_towers() {
    let h = LaunchHarness::with_launch_gap("turn", true, Duration::from_millis(80));
    let other_main = h.dir.join("repo-b");
    fs::create_dir_all(&other_main).unwrap();
    let other_main_s = other_main.to_string_lossy().into_owned();
    h.state
        .store
        .with_conn(|c| {
            c.execute(
                "INSERT INTO towers (id, place_key, label, created_at) VALUES ('tw_2', ?1, '', 1000)",
                [&other_main_s],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO tower_state (tower_id, ended_at) VALUES ('tw_2', NULL)",
                [],
            )
            .map_err(internal)
        })
        .unwrap();
    let tower2 = h.state.store.get_tower("tw_2").unwrap().unwrap();

    let run_spans: Arc<Mutex<Vec<(Instant, Instant)>>> = Arc::new(Mutex::new(Vec::new()));
    let run_spans_cb = Arc::clone(&run_spans);
    let wait_ends: Arc<Mutex<Vec<Instant>>> = Arc::new(Mutex::new(Vec::new()));
    let wait_ends_cb = Arc::clone(&wait_ends);
    let fail_next = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let fail_next_cb = Arc::clone(&fail_next);
    let (client, _) = spawn_herdr(&h.dir, move |m, _| match m {
        "terminal.run" => {
            let started = Instant::now();
            std::thread::sleep(Duration::from_millis(120));
            let ended = Instant::now();
            run_spans_cb.lock().unwrap().push((started, ended));
            if fail_next_cb.swap(false, std::sync::atomic::Ordering::SeqCst) {
                json!({ "error": { "code": -32000, "message": "spawn failed" } })
            } else {
                json!({ "result": wire_terminal("t_s") })
            }
        }
        "terminal.wait" => {
            std::thread::sleep(Duration::from_millis(350));
            wait_ends_cb.lock().unwrap().push(Instant::now());
            json!({ "result": { "terminal": "t_s", "ended": false, "reason": "timeout", "turn": 1 } })
        }
        _ => json!({ "result": {} }),
    })
    .await;

    let fid1 = h.seed_flight("tw_1", "falcon-10", "t_0");
    let fid2 = h.seed_flight("tw_2", "heron-11", "t_0");
    let f1 = h.flight("falcon-10", None).to_upsert();
    let f2 = h.flight("heron-11", None).to_upsert();
    let spec = h.spec();

    // Two concurrent launches across two towers hold the turn across terminal.run, wait the gap
    // after terminal.run settles, and release the turn before terminal.wait finishes.
    let (r1, r2) = tokio::join!(
        launch_flight(&h.state, &client, &h.tower, &fid1, &f1, spec, {
            let id = fid1.clone();
            move |_| Ok(id)
        }),
        launch_flight(&h.state, &client, &tower2, &fid2, &f2, spec, {
            let id = fid2.clone();
            move |_| Ok(id)
        }),
    );
    r1.unwrap();
    r2.unwrap();

    // A launch whose terminal.run fails still sets the settle time so the next launch waits the gap.
    fail_next.store(true, std::sync::atomic::Ordering::SeqCst);
    let err = launch_flight(&h.state, &client, &h.tower, &fid1, &f1, spec, {
        let id = fid1.clone();
        move |_| Ok(id)
    })
    .await
    .unwrap_err();
    assert!(err.message.contains("spawn failed"));
    launch_flight(&h.state, &client, &tower2, &fid2, &f2, spec, {
        let id = fid2.clone();
        move |_| Ok(id)
    })
    .await
    .unwrap();

    let spans = run_spans.lock().unwrap().clone();
    let waits = wait_ends.lock().unwrap().clone();
    assert_eq!(spans.len(), 4);
    assert!(
        spans[1].0.duration_since(spans[0].1) >= Duration::from_millis(75),
        "expected run #2 to start >= 75ms after run #1 settled, got {:?}",
        spans[1].0.duration_since(spans[0].1)
    );
    assert!(
        spans[1].0 < waits[0],
        "expected run #2 to start before run #1's terminal.wait ended"
    );
    assert!(
        spans[3].0.duration_since(spans[2].1) >= Duration::from_millis(75),
        "expected >= 75ms after failed terminal.run settled, got {:?}",
        spans[3].0.duration_since(spans[2].1)
    );

    // While the in-memory launch turn is held, a waiter gives up with the refusal after turn_wait.
    let held = h
        .state
        .machine
        .launch_turn()
        .acquire("holder", Duration::from_secs(1))
        .await
        .unwrap();
    let mut spec_timeout = h.spec();
    spec_timeout.turn_wait = Duration::from_millis(60);
    let timeout_err = launch_flight(&h.state, &client, &h.tower, &fid1, &f1, spec_timeout, {
        let id = fid1.clone();
        move |_| Ok(id)
    })
    .await
    .unwrap_err();
    assert_eq!(
        timeout_err.message,
        format!(
            "flight falcon-10 ({fid1}) did not start: other launches held the launch turn for a minute: try again shortly"
        )
    );
    drop(held);
}

#[tokio::test]
async fn dropping_caller_future_mid_run_still_completes_and_records_settle_time() {
    let h = LaunchHarness::with_launch_gap("cancel-safe", true, Duration::from_millis(400));
    let drop_fid = h.seed_flight("tw_1", "falcon-10", "t_0");
    let flight = h.flight("falcon-10", None).to_upsert();
    let run_entered = Arc::new(Notify::new());
    let run_entered_cb = Arc::clone(&run_entered);
    let recorded = Arc::new(Notify::new());
    let recorded_cb = Arc::clone(&recorded);
    let (client, _) = spawn_herdr(&h.dir, move |m, _| match m {
        "terminal.run" => {
            run_entered_cb.notify_one();
            std::thread::sleep(Duration::from_millis(100));
            json!({ "result": wire_terminal("t_drop") })
        }
        "terminal.wait" => {
            json!({ "result": { "terminal": "t_drop", "ended": false, "reason": "timeout", "turn": 1 } })
        }
        _ => json!({ "result": {} }),
    })
    .await;

    let spec = h.spec();
    let drop_fid_cb = drop_fid.clone();
    {
        let mut fut = Box::pin(launch_flight(
            &h.state,
            &client,
            &h.tower,
            &drop_fid,
            &flight,
            spec,
            move |_| {
                recorded_cb.notify_one();
                Ok(drop_fid_cb)
            },
        ));
        tokio::select! {
            _ = &mut fut => panic!("launch finished before run_entered"),
            _ = run_entered.notified() => {}
        }
        // `fut` is dropped here while `terminal.run` is still in flight, before the turn settles.
    }

    tokio::time::timeout(Duration::from_secs(2), recorded.notified())
        .await
        .expect("spawned launch task must still finish and call record after caller drop");

    let t0 = Instant::now();
    let _next = h
        .state
        .machine
        .launch_turn()
        .acquire("heron-11", Duration::from_secs(2))
        .await
        .unwrap();
    assert!(
        t0.elapsed() >= Duration::from_millis(200),
        "expected next launch to wait for remaining gap after dropped caller settled, got {:?}",
        t0.elapsed()
    );
}
