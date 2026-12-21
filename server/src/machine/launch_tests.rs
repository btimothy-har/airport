use super::*;
use std::fs;
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use airport_machine::{
    CoreInfo, HerdrEndpoint, Snapshot, StatusState, StreamEvent, Terminal, TerminalState,
    TerminalStatus, env_of,
};
use airport_protocol::{PlaceRef, WorkingCopyKind, WorkingCopyRecord};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use tokio::sync::{broadcast, watch};

use crate::agents::flights::store::upsert_flight;
use crate::agents::sessions::RegisterSessionRequest;
use crate::agents::sessions::store::register_session;
use crate::connections::{ConnectionRegistry, PresenceConfig};
use crate::log::RequestLog;
use crate::machine::launch_files::{FLIGHT_TEMPLATE, flight_role_path, flight_token_id_path};
use crate::machine::{HerdrFeed, MachineRuntime};
use crate::restart::InFlightTracker;
use crate::store::{Store, StoreConfig};

type RpcLog = Arc<Mutex<Vec<(String, Value)>>>;

struct Harness {
    dir: PathBuf,
    state: AppState,
    tower: Tower,
    flight: FlightRecord,
    worktree: PathBuf,
    user_home: PathBuf,
}

impl Harness {
    fn new(tag: &str, with_template: bool) -> Self {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("ap-launch-{tag}-{}-{n}", std::process::id()));
        let (srv_home, ap_home, install, user_home, worktree) = (
            dir.join("srv"),
            dir.join("ap"),
            dir.join("install"),
            dir.join("user"),
            dir.join("wt"),
        );
        for d in [&srv_home, &worktree.join("sub"), &user_home] {
            fs::create_dir_all(d).unwrap();
        }
        if with_template {
            fs::create_dir_all(install.join("prompts/templates")).unwrap();
            fs::write(
                install.join(FLIGHT_TEMPLATE),
                "Role {{flight}} in {{tower}} ({{where}})",
            )
            .unwrap();
        }
        let store = Arc::new(
            Store::open(
                &srv_home.join("airport.db"),
                &srv_home,
                &srv_home.join("human-token"),
                false,
                StoreConfig::default(),
            )
            .unwrap(),
        );
        store
            .with_conn(|c| {
                c.execute(
                    "INSERT INTO towers (id, place_key, place_path, label, created_at) VALUES ('tw_1', '/repo', '/repo', 'repo-a', 1000)",
                    [],
                )
                .map_err(internal)
            })
            .unwrap();
        let tower = store.get_tower("tw_1").unwrap().unwrap();
        let (events_tx, _) = broadcast::channel(32);
        let (shutdown_tx, _) = watch::channel(false);
        let env = env_of(&[
            ("AIRPORT_HOME", &ap_home.to_string_lossy()),
            ("AIRPORT_INSTALL_DIR", &install.to_string_lossy()),
        ]);
        let herdr = HerdrFeed::new();
        let state = AppState {
            store: Arc::clone(&store),
            events_tx: events_tx.clone(),
            shutdown_tx,
            on_delivery_acked: None,
            request_log: RequestLog::noop(),
            in_flight: InFlightTracker::new(),
            connections: ConnectionRegistry::new(),
            presence: PresenceConfig::default(),
            inbox_notifier: Arc::new(crate::agents::towers::InboxNotifier::new(
                store,
                events_tx,
                crate::agents::towers::store::ClockConfig::default(),
                Arc::clone(&herdr),
            )),
            clock: crate::agents::towers::store::ClockConfig::default(),
            herdr,
            machine: Arc::new(MachineRuntime::from_env(
                &env,
                srv_home,
                "http://127.0.0.1:7777".into(),
                None,
                None,
            )),
        };
        let flight = FlightRecord {
            id: "falcon-10".into(),
            title: "Build launch".into(),
            charter: "Ship it".into(),
            effort: Some(FlightEffort::Lo),
            terminal: String::new(),
            launched: 0,
            repo: PlaceRef {
                key: "/repo".into(),
                label: "repo-a".into(),
                main: "/repo".into(),
                folder: None,
            },
            copy: WorkingCopyRecord {
                kind: WorkingCopyKind::Full,
                path: worktree.to_string_lossy().into_owned(),
                branch: "flight/falcon-10".into(),
                base: "main".into(),
                custom: None,
                subfolder: Some("sub".into()),
            },
        };
        Self {
            dir,
            state,
            tower,
            flight,
            worktree,
            user_home,
        }
    }

    fn spec<'a>(&'a self, restart: Option<&'a LaunchRestart>) -> LaunchSpec<'a> {
        LaunchSpec {
            tower_label: "repo-a",
            main: Path::new("/repo"),
            worktree: Some(&self.worktree),
            restart,
            parent: Some("ctrl_1"),
            user_home: Some(&self.user_home),
            wait_timeout: Duration::from_millis(50),
            launch_gap: Duration::ZERO,
            lock_wait: Duration::from_secs(2),
        }
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

async fn spawn_herdr<F>(dir: &Path, handler: F) -> (HerdrClient, RpcLog)
where
    F: Fn(&str, &Value) -> Value + Send + Sync + 'static,
{
    let sock = dir.join("hc.sock");
    let listener = UnixListener::bind(&sock).unwrap();
    let log: RpcLog = Arc::new(Mutex::new(Vec::new()));
    let (log_bg, handler) = (Arc::clone(&log), Arc::new(handler));
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let (log_c, h) = (Arc::clone(&log_bg), Arc::clone(&handler));
            tokio::spawn(async move {
                let (r, mut w) = stream.into_split();
                let mut lines = BufReader::new(r).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let req: Value = serde_json::from_str(&line).unwrap();
                    let method = req["method"].as_str().unwrap_or("").to_string();
                    log_c
                        .lock()
                        .unwrap()
                        .push((method.clone(), req["params"].clone()));
                    let mut resp = if method == "hello" {
                        json!({ "result": { "generation": 1, "core": { "id": "1", "name": "test" } } })
                    } else {
                        h(&method, &req["params"])
                    };
                    resp["jsonrpc"] = json!("2.0");
                    resp["id"] = req["id"].clone();
                    let _ = w.write_all(format!("{resp}\n").as_bytes()).await;
                }
            });
        }
    });
    (HerdrClient::new(HerdrEndpoint::from_socket(sock)), log)
}

fn wire_terminal(addr: &str) -> Value {
    json!({ "address": addr, "state": "live", "labels": {}, "cwd": "/repo", "pid": 123 })
}

#[tokio::test]
async fn happy_path_writes_role_spawns_mints_token_and_records() {
    let h = Harness::new("happy", true);
    let (client, log) = spawn_herdr(&h.dir, |m, _| match m {
        "terminal.run" => json!({ "result": wire_terminal("t_new") }),
        "terminal.wait" => json!({ "result": { "terminal": "t_new", "ended": false, "reason": "timeout", "turn": 1 } }),
        _ => json!({ "result": {} }),
    })
    .await;
    let mut recorded: Option<FlightRecord> = None;
    let addr = launch_flight(&h.state, &client, &h.tower, &h.flight, h.spec(None), |f| {
        recorded = Some(f.clone());
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(addr, "t_new");
    let role = fs::read_to_string(flight_role_path(
        &h.state.machine.airport_home,
        "tw_1",
        "falcon-10",
    ))
    .unwrap();
    assert!(role.contains("falcon-10") && role.contains("repo-a"));
    assert!(flight_token_id_path(&h.state.machine.airport_home, "tw_1", "falcon-10").is_file());
    assert!(
        h.user_home
            .join(".local/state/airport-launch-settled")
            .is_file()
    );
    assert!(
        !h.user_home
            .join(".local/state/airport-launch.lock")
            .exists()
    );
    let rec = recorded.expect("record called");
    assert_eq!(rec.terminal, "t_new");
    assert!(rec.launched > 0);
    let calls = log.lock().unwrap();
    let (_, run_p) = calls.iter().find(|(m, _)| m == "terminal.run").unwrap();
    assert_eq!(
        run_p["cwd"],
        h.worktree.join("sub").to_string_lossy().as_ref()
    );
    assert_eq!(run_p["labels"]["airport.flight"], "falcon-10");
    assert_eq!(run_p["parent"], "ctrl_1");
    let line = run_p["argv"][2].as_str().unwrap();
    assert!(
        line.contains("unset AIRPORT_ADMIN_TOKEN_FILE")
            && line.contains("--model=@smol")
            && line.contains("AIRPORT_SERVER_URL=")
    );
}

#[tokio::test]
async fn early_exit_record_failure_and_missing_template_rollback_cleanly() {
    // Missing template fails before calling Herdr.
    let h_miss = Harness::new("notpl", false);
    let (client_miss, log_miss) = spawn_herdr(&h_miss.dir, |_, _| json!({ "result": {} })).await;
    let err = launch_flight(
        &h_miss.state,
        &client_miss,
        &h_miss.tower,
        &h_miss.flight,
        h_miss.spec(None),
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    assert!(!err.still_running && log_miss.lock().unwrap().is_empty());

    // Early exit reads tail, revokes token, and releases claimed ticket.
    let h_exit = Harness::new("exit", true);
    h_exit
        .state
        .store
        .with_conn(|c| {
            c.execute(
                "INSERT INTO tickets (id, place_key, place_label, title, body, state, holder, filed_by, created_at, updated_at) VALUES (7, '/repo', 'repo-a', 'T', 'B', 'claimed', 'tw_1/falcon-10@t_dead', 'controller', 1000, 1000)",
                [],
            )
            .map_err(internal)
        })
        .unwrap();
    let (c_exit, _) = spawn_herdr(&h_exit.dir, |m, _| match m {
        "terminal.run" => json!({ "result": wire_terminal("t_dead") }),
        "terminal.wait" => json!({ "result": { "terminal": "t_dead", "ended": true, "reason": "exit", "exit_code": 1, "turn": 1 } }),
        "terminal.read" => json!({ "result": { "text": "boom line 1\nboom line 2", "complete": true, "how": "tail" } }),
        "terminal.kill" => json!({ "result": wire_terminal("t_dead") }),
        "terminal.rm" => json!({ "result": { "removed": "t_dead" } }),
        _ => json!({ "result": {} }),
    })
    .await;
    let err = launch_flight(
        &h_exit.state,
        &c_exit,
        &h_exit.tower,
        &h_exit.flight,
        h_exit.spec(None),
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    assert!(
        !err.still_running
            && err
                .message
                .contains("flight falcon-10 did not start (exit 1): boom line 1\nboom line 2")
    );
    assert!(
        fs::symlink_metadata(flight_token_path(
            &h_exit.state.machine.airport_home,
            "tw_1",
            "falcon-10"
        ))
        .is_err()
    );
    let st: String = h_exit
        .state
        .store
        .with_conn(|c| {
            c.query_row("SELECT state FROM tickets WHERE id = 7", [], |r| r.get(0))
                .map_err(internal)
        })
        .unwrap();
    assert_eq!(st, "ready");

    // Record failure + kill failure reports still_running: true and revokes token.
    let h_live = Harness::new("still", true);
    let (c_live, _) = spawn_herdr(&h_live.dir, |m, _| match m {
        "terminal.run" => json!({ "result": wire_terminal("t_live") }),
        "terminal.wait" => json!({ "result": { "terminal": "t_live", "ended": false, "reason": "timeout", "turn": 1 } }),
        "terminal.kill" => json!({ "error": { "code": -32000, "message": "kill failed" } }),
        "terminal.rm" => json!({ "result": { "removed": "t_live" } }),
        _ => json!({ "result": {} }),
    })
    .await;
    let err = launch_flight(
        &h_live.state,
        &c_live,
        &h_live.tower,
        &h_live.flight,
        h_live.spec(None),
        |_| Err("db write failed".into()),
    )
    .await
    .unwrap_err();
    assert!(
        err.still_running
            && err.message.contains("db write failed")
            && err.message.contains("terminal t_live may still run")
    );
    assert!(
        fs::symlink_metadata(flight_token_path(
            &h_live.state.machine.airport_home,
            "tw_1",
            "falcon-10"
        ))
        .is_err()
    );
}

#[tokio::test]
async fn continued_restart_rejects_sibling_worktree_and_launch_lock_spaces_and_times_out() {
    let h = Harness::new("cont", true);
    let shared_wt = h.dir.join("wt-hawk");
    fs::create_dir_all(&shared_wt).unwrap();
    let mut hawk = h.flight.clone();
    hawk.id = "hawk-2".into();
    hawk.terminal = "t_hawk".into();
    upsert_flight(
        &h.state.store,
        &h.state.events_tx,
        "tw_1",
        "hawk-2",
        hawk,
        None,
    )
    .unwrap();
    register_session(
        &h.state.store,
        &h.state.events_tx,
        "tw_1",
        RegisterSessionRequest {
            key: "tw_1/hawk-2@t_hawk".into(),
            terminal: "t_hawk".into(),
            worktree: Some(shared_wt.to_string_lossy().into_owned()),
            omp_session_id: None,
            run_id: None,
        },
    )
    .unwrap();
    h.state.store.with_conn(|c| {
        c.execute(
            "INSERT INTO sessions (tower_id, key, terminal, worktree, presence, presence_changed_at) VALUES ('tw_1', 'tw_1/falcon-10@t_cont', 't_cont', ?1, 'live', 1000)",
            [shared_wt.to_string_lossy().as_ref()],
        ).map_err(internal)
    }).unwrap();
    h.state
        .herdr
        .apply_for_test(StreamEvent::Connected(Snapshot {
            core: CoreInfo {
                id: "1".into(),
                name: "s".into(),
            },
            seq: 1,
            terminals: vec![Terminal {
                address: "t_hawk".into(),
                name: None,
                state: TerminalState::Live,
                labels: BTreeMap::new(),
                parent: None,
                foreground: None,
                status: Some(TerminalStatus {
                    app: Some("omp".into()),
                    state: StatusState::Idle,
                }),
                status_ms: None,
                pid: Some(1),
                argv: vec![],
                cwd: "/repo".into(),
                keep: false,
                end: None,
            }],
        }));
    let (client, log) = spawn_herdr(&h.dir, |m, _| match m {
        "terminal.run" => json!({ "result": wire_terminal("t_cont") }),
        "terminal.wait" => json!({ "result": { "terminal": "t_cont", "ended": false, "reason": "timeout", "turn": 1 } }),
        "terminal.kill" => json!({ "result": wire_terminal("t_cont") }),
        "terminal.rm" => json!({ "result": { "removed": "t_cont" } }),
        _ => json!({ "result": {} }),
    }).await;
    let err = launch_flight(
        &h.state,
        &client,
        &h.tower,
        &h.flight,
        h.spec(Some(&LaunchRestart::Continued)),
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    assert!(
        !err.still_running
            && err.message.contains(&format!(
                "went back into {}, the worktree of hawk-2 (t_hawk); bring it to the user",
                shared_wt.display()
            ))
    );
    assert!(
        log.lock()
            .unwrap()
            .iter()
            .find(|(m, _)| m == "terminal.run")
            .unwrap()
            .1["argv"][2]
            .as_str()
            .unwrap()
            .contains(" --continue")
    );

    // Cross-process launch lock timeout (E8) + wait + gap (E7).
    let state_dir = h.user_home.join(".local/state");
    fs::create_dir_all(&state_dir).unwrap();
    let lock_dir = state_dir.join("airport-launch.lock");
    fs::create_dir(&lock_dir).unwrap();
    let mut t_spec = h.spec(None);
    t_spec.lock_wait = Duration::from_millis(80);
    let err = launch_flight(&h.state, &client, &h.tower, &h.flight, t_spec, |_| Ok(()))
        .await
        .unwrap_err();
    assert_eq!(
        err.message,
        format!(
            "flight falcon-10 did not start: other launches held {} for a minute: try again shortly",
            lock_dir.display()
        )
    );

    let lock_bg = lock_dir.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(40)).await;
        let _ = fs::remove_dir_all(&lock_bg);
    });
    let mut g_spec = h.spec(None);
    g_spec.launch_gap = Duration::from_millis(40);
    let t0 = Instant::now();
    launch_flight(&h.state, &client, &h.tower, &h.flight, g_spec, |_| Ok(()))
        .await
        .unwrap();
    assert!(t0.elapsed() >= Duration::from_millis(35));
    let t1 = Instant::now();
    launch_flight(&h.state, &client, &h.tower, &h.flight, g_spec, |_| Ok(()))
        .await
        .unwrap();
    assert!(t1.elapsed() >= Duration::from_millis(35));
}
