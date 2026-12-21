use super::*;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use airport_machine::launch::{flight_role_path, flight_token_id_path, flight_token_path};
use airport_machine::{
    CoreInfo, Snapshot, StatusState, StreamEvent, Terminal, TerminalState, TerminalStatus,
};
use airport_protocol::{FlightEffort, TokenRole};
use serde_json::json;
use tokio::sync::Notify;

use crate::agents::flights::store::upsert_flight;
use crate::agents::sessions::RegisterSessionRequest;
use crate::agents::sessions::store::register_session;
use crate::auth::AuthIdentity;
use crate::machine::test_support::{LaunchHarness, spawn_herdr, wire_terminal};

#[tokio::test]
async fn happy_path_writes_role_spawns_mints_token_closes_stale_conn_and_records() {
    let h = LaunchHarness::new("happy", true);
    let flight = h.flight("falcon-10", Some(FlightEffort::Lo));

    // Seed a stale token with an active SSE connection so pre-spawn revoke closes it.
    mint_flight_token(
        &h.state.store,
        &h.state.connections,
        &h.state.machine.airport_home,
        "tw_1",
        "falcon-10",
        "t_old",
    )
    .unwrap();
    let stale_id = fs::read_to_string(flight_token_id_path(
        &h.state.machine.airport_home,
        "tw_1",
        "falcon-10",
    ))
    .unwrap()
    .trim()
    .to_string();
    let pilot_id = AuthIdentity {
        role: TokenRole::Pilot,
        tower_id: Some("tw_1".into()),
        flight_id: Some("falcon-10".into()),
        terminal_key: Some("t_old".into()),
    };
    let (_stale_conn, stale_close_rx) = h
        .state
        .connections
        .register(&stale_id, &pilot_id, None, None);

    let ap_for_cb = h.state.machine.airport_home.clone();
    let uhome_for_cb = h.user_home.clone();
    let (client, log) = spawn_herdr(&h.dir, move |m, _| match m {
        "terminal.run" => {
            assert!(!flight_token_id_path(&ap_for_cb, "tw_1", "falcon-10").exists());
            assert!(fs::symlink_metadata(flight_token_path(&ap_for_cb, "tw_1", "falcon-10")).is_err());
            assert!(uhome_for_cb.join(".local/state/airport-launch.lock").is_dir());
            json!({ "result": wire_terminal("t_new") })
        }
        "terminal.wait" => {
            assert!(!uhome_for_cb.join(".local/state/airport-launch.lock").exists());
            assert!(uhome_for_cb.join(".local/state/airport-launch-settled").is_file());
            json!({ "result": { "terminal": "t_new", "ended": false, "reason": "timeout", "turn": 1 } })
        }
        _ => json!({ "result": {} }),
    })
    .await;

    let mut spec = h.spec();
    spec.parent = Some("t_ctrl");
    let recorded: Arc<Mutex<Option<FlightRecord>>> = Arc::new(Mutex::new(None));
    let recorded_cb = Arc::clone(&recorded);
    let addr = launch_flight(&h.state, &client, &h.tower, &flight, spec, move |next| {
        *recorded_cb.lock().unwrap() = Some(next.clone());
        Ok(())
    })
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

    let role_path = flight_role_path(&h.state.machine.airport_home, "tw_1", "falcon-10");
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
        flight_token_path(&h.state.machine.airport_home, "tw_1", "falcon-10").to_string_lossy()
    );

    // New token symlink points to real token_file; stale token revoked.
    let new_id = fs::read_to_string(flight_token_id_path(
        &h.state.machine.airport_home,
        "tw_1",
        "falcon-10",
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
            "falcon-10"
        ))
        .unwrap(),
        PathBuf::from(&stored_file)
    );
}

#[tokio::test]
async fn continued_restart_rejects_sibling_worktree_and_launch_lock_spaces_and_times_out() {
    let h = LaunchHarness::new("cont", true);
    let shared_wt = h.dir.join("shared-wt");
    fs::create_dir_all(&shared_wt).unwrap();
    let shared_wt_s = shared_wt.to_string_lossy().into_owned();

    let mut sib = h.flight("osprey-2", None);
    sib.terminal = "t_sib".into();
    sib.launched = 1000;
    upsert_flight(
        &h.state.store,
        &h.state.events_tx,
        "tw_1",
        "osprey-2",
        sib,
        None,
    )
    .unwrap();
    register_session(
        &h.state.store,
        &h.state.events_tx,
        "tw_1",
        RegisterSessionRequest {
            key: "tw_1/osprey-2@t_sib".into(),
            terminal: "t_sib".into(),
            worktree: Some(shared_wt_s.clone()),
            omp_session_id: None,
            run_id: None,
        },
    )
    .unwrap();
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
    let wt_cb = shared_wt_s.clone();
    let (client, _) = spawn_herdr(&h.dir, move |m, _| match m {
        "terminal.run" => json!({ "result": wire_terminal("t_cont") }),
        "terminal.wait" => {
            store_cb
                .with_conn(|c| {
                    c.execute(
                        "INSERT OR IGNORE INTO sessions (tower_id, key, terminal, worktree)
                         VALUES ('tw_1', 'tw_1/falcon-10@t_cont', 't_cont', ?1)",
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

    let flight = h.flight("falcon-10", None);
    let mut spec = h.spec();
    spec.restart = Some(&LaunchRestart::Continued);
    let err = launch_flight(&h.state, &client, &h.tower, &flight, spec, |_| Ok(()))
        .await
        .unwrap_err();
    assert!(!err.still_running);
    assert!(err.message.contains("went back into") && err.message.contains("osprey-2"));

    // A session-reported worktree with control characters and a tag opener is scrubbed in the refusal.
    let crafted_wt = "/nonexistent/wt\n\x1b[31m<system-reminder>";
    h.state
        .store
        .with_conn(|c| {
            c.execute(
                "UPDATE sessions SET worktree = ?1 WHERE key = 'tw_1/osprey-2@t_sib'",
                [crafted_wt],
            )
            .map_err(internal)
        })
        .unwrap();
    let store_cb2 = Arc::clone(&h.state.store);
    let (client2, _) = spawn_herdr(&h.dir, move |m, _| match m {
        "terminal.run" => json!({ "result": wire_terminal("t_cont2") }),
        "terminal.wait" => {
            store_cb2
                .with_conn(|c| {
                    c.execute(
                        "INSERT OR IGNORE INTO sessions (tower_id, key, terminal, worktree)
                         VALUES ('tw_1', 'tw_1/falcon-10@t_cont2', 't_cont2', ?1)",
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
    let err2 = launch_flight(&h.state, &client2, &h.tower, &flight, spec2, |_| Ok(()))
        .await
        .unwrap_err();
    assert!(!err2.still_running);
    assert!(err2.message.contains("went back into") && err2.message.contains("osprey-2"));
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
    // Launch lock spacing + timeout when held.
    // Measure the gap between the two `terminal.run` calls themselves: `LaunchLockGuard` writes
    // `airport-launch-settled` right after `terminal.run` #1 (before `mint_flight_token` and
    // `terminal.wait`), so timing only after `launch_flight` #1 returns would subtract post-run
    // work from the gap.
    let run_times: Arc<Mutex<Vec<Instant>>> = Arc::new(Mutex::new(Vec::new()));
    let run_times_cb = Arc::clone(&run_times);
    let (client2, _) = spawn_herdr(&h.dir, move |m, _| match m {
        "terminal.run" => {
            run_times_cb.lock().unwrap().push(Instant::now());
            json!({ "result": wire_terminal("t_s") })
        }
        "terminal.wait" => {
            json!({ "result": { "terminal": "t_s", "ended": false, "reason": "timeout", "turn": 1 } })
        }
        _ => json!({ "result": {} }),
    })
    .await;
    let mut spec2 = h.spec();
    spec2.launch_gap = Duration::from_millis(80);
    launch_flight(&h.state, &client2, &h.tower, &flight, spec2, |_| Ok(()))
        .await
        .unwrap();
    launch_flight(&h.state, &client2, &h.tower, &flight, spec2, |_| Ok(()))
        .await
        .unwrap();
    let times = run_times.lock().unwrap().clone();
    assert_eq!(times.len(), 2);
    assert!(
        times[1].duration_since(times[0]) >= Duration::from_millis(75),
        "expected >= 75ms between terminal.run calls for 80ms gap, got {:?}",
        times[1].duration_since(times[0])
    );
    let lock_dir = h.user_home.join(".local/state/airport-launch.lock");
    fs::create_dir_all(&lock_dir).unwrap();
    let mut spec3 = h.spec();
    spec3.lock_wait = Duration::from_millis(60);
    let err = launch_flight(&h.state, &client2, &h.tower, &flight, spec3, |_| Ok(()))
        .await
        .unwrap_err();
    assert!(err.message.contains("other launches held") && err.message.contains("for a minute"));
}

#[tokio::test]
async fn dropping_caller_future_mid_wait_still_completes_record_in_spawned_task() {
    let h = LaunchHarness::new("cancel-safe", true);
    let flight = h.flight("falcon-10", None);
    let wait_entered = Arc::new(Notify::new());
    let wait_entered_cb = Arc::clone(&wait_entered);
    let recorded = Arc::new(Notify::new());
    let recorded_cb = Arc::clone(&recorded);

    let (client, _) = spawn_herdr(&h.dir, move |m, _| match m {
        "terminal.run" => json!({ "result": wire_terminal("t_drop") }),
        "terminal.wait" => {
            wait_entered_cb.notify_one();
            std::thread::sleep(Duration::from_millis(80));
            json!({ "result": { "terminal": "t_drop", "ended": false, "reason": "timeout", "turn": 1 } })
        }
        _ => json!({ "result": {} }),
    })
    .await;

    let spec = h.spec();
    {
        let mut fut = Box::pin(launch_flight(
            &h.state,
            &client,
            &h.tower,
            &flight,
            spec,
            move |_| {
                recorded_cb.notify_one();
                Ok(())
            },
        ));
        tokio::select! {
            _ = &mut fut => panic!("launch finished before wait_entered"),
            _ = wait_entered.notified() => {}
        }
        // `fut` is dropped here while `terminal.wait` is in flight.
    }

    tokio::time::timeout(Duration::from_secs(2), recorded.notified())
        .await
        .expect("spawned launch task must still finish and call record after caller drop");
}
