//! Shared `AppState` builder, Herdr JSON-RPC stand-in, and launch test harness for `server/src/machine/`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use airport_machine::launch::FLIGHT_TEMPLATE;
use airport_machine::{HerdrClient, HerdrEndpoint, env_of};
use airport_protocol::{
    AgentId, Callsign, FlightEffort, FlightId, FlightRecord, FlightStatus, PlaceRef, Tower,
    WorkingCopyKind, WorkingCopyRecord,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use tokio::sync::{broadcast, watch};

use crate::connections::ConnectionRegistry;
use crate::log::RequestLog;
use crate::machine::launch::LaunchSpec;
use crate::machine::{HerdrFeed, MachineRuntime};
use crate::restart::InFlightTracker;
use crate::routes::AppState;
use crate::store::{Store, StoreConfig, internal};

pub(crate) type RpcLog = Arc<Mutex<Vec<(String, Value)>>>;

pub(crate) fn unique_temp_dir(prefix: &str) -> PathBuf {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let base = if Path::new("/tmp").is_dir() {
        PathBuf::from("/tmp")
    } else {
        std::env::temp_dir()
    };
    loop {
        let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = base.join(format!("{prefix}-{}-{seq}", std::process::id()));
        match fs::create_dir(&dir) {
            Ok(()) => return dir,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => panic!("create {}: {e}", dir.display()),
        }
    }
}

pub(crate) fn build_test_app_state(
    dir: &Path,
    machine: Arc<MachineRuntime>,
    for_test_store: bool,
) -> AppState {
    let store = if for_test_store {
        Arc::new(Store::open_for_test(&dir.join("server.db"), dir, StoreConfig::default()).unwrap())
    } else {
        Arc::new(
            Store::open(
                &dir.join("airport.db"),
                dir,
                &dir.join("human-token"),
                false,
                StoreConfig::default(),
            )
            .unwrap(),
        )
    };
    let (events_tx, _) = broadcast::channel(32);
    let (shutdown_tx, _) = watch::channel(false);
    AppState {
        store: Arc::clone(&store),
        events_tx: events_tx.clone(),
        shutdown_tx: shutdown_tx.clone(),
        on_delivery_acked: None,
        request_log: RequestLog::noop(),
        in_flight: InFlightTracker::new(),
        connections: ConnectionRegistry::new(),
        inbox_notifier: Arc::new(crate::agents::towers::InboxNotifier::new(
            Arc::clone(&store),
            events_tx.clone(),
            crate::agents::towers::store::ClockConfig::default(),
            HerdrFeed::new(),
        )),
        clock: crate::agents::towers::store::ClockConfig::default(),
        herdr: HerdrFeed::new(),
        machine: Arc::clone(&machine),
        plan_checks: crate::machine::plan_checks::PlanCheckCoordinator::new(
            store,
            events_tx,
            shutdown_tx,
            HerdrFeed::new(),
            machine,
        ),
    }
}

pub(crate) fn wire_terminal(address: &str) -> Value {
    json!({
        "address": address,
        "state": "live",
        "labels": {},
        "argv": [],
        "cwd": "/w",
    })
}

pub(crate) async fn spawn_herdr<F>(dir: &Path, responder: F) -> (HerdrClient, RpcLog)
where
    F: Fn(&str, &Value) -> Value + Send + Sync + 'static,
{
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let id = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let sock = dir.join(format!("h-{id}.sock"));
    let listener = UnixListener::bind(&sock).unwrap();
    let log: RpcLog = Arc::new(Mutex::new(Vec::new()));
    let log_bg = Arc::clone(&log);
    let responder = Arc::new(responder);
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let log_conn = Arc::clone(&log_bg);
            let resp_conn = Arc::clone(&responder);
            tokio::spawn(async move {
                let (reader, mut writer) = stream.into_split();
                let mut lines = BufReader::new(reader).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let req: Value = match serde_json::from_str(&line) {
                        Ok(v) => v,
                        Err(_) => break,
                    };
                    let id = req["id"].clone();
                    let method = req["method"].as_str().unwrap_or("").to_string();
                    let params = req.get("params").cloned().unwrap_or(json!({}));
                    let reply = if method == "hello" {
                        json!({ "result": { "generation": 1, "core": { "id": "c1", "name": "test" } } })
                    } else {
                        log_conn
                            .lock()
                            .unwrap()
                            .push((method.clone(), params.clone()));
                        let resp_blocking = Arc::clone(&resp_conn);
                        let m = method.clone();
                        let p = params.clone();
                        tokio::task::spawn_blocking(move || resp_blocking(&m, &p))
                            .await
                            .unwrap()
                    };
                    let mut out = json!({ "jsonrpc": "2.0", "id": id });
                    if let Some(err) = reply.get("error") {
                        out["error"] = err.clone();
                    } else {
                        out["result"] = reply.get("result").cloned().unwrap_or(json!({}));
                    }
                    let mut bytes = serde_json::to_vec(&out).unwrap();
                    bytes.push(b'\n');
                    if writer.write_all(&bytes).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    (HerdrClient::new(HerdrEndpoint::from_socket(sock)), log)
}

pub(crate) struct LaunchHarness {
    pub(crate) dir: PathBuf,
    pub(crate) state: AppState,
    pub(crate) tower: Tower,
    pub(crate) main: PathBuf,
    pub(crate) worktree: PathBuf,
}

impl LaunchHarness {
    pub(crate) fn new(tag: &str, with_template: bool) -> Self {
        Self::with_launch_gap(tag, with_template, Duration::ZERO)
    }

    pub(crate) fn with_launch_gap(tag: &str, with_template: bool, launch_gap: Duration) -> Self {
        let dir = unique_temp_dir(&format!("ap-ml-{tag}"));
        let (srv_home, ap_home, install, user_home, main, worktree) = (
            dir.join("srv"),
            dir.join("ap"),
            dir.join("install"),
            dir.join("uhome"),
            dir.join("repo"),
            dir.join("wt"),
        );
        for d in [&srv_home, &ap_home, &install, &user_home, &main, &worktree] {
            fs::create_dir_all(d).unwrap();
        }
        if with_template {
            fs::create_dir_all(install.join("prompts/templates")).unwrap();
            fs::write(
                install.join(FLIGHT_TEMPLATE),
                "Role {{flight}} on {{tower}} ({{where}})",
            )
            .unwrap();
        }
        let env = env_of(&[
            ("AIRPORT_HOME", ap_home.to_str().unwrap()),
            ("AIRPORT_INSTALL_DIR", install.to_str().unwrap()),
            ("HOME", user_home.to_str().unwrap()),
        ]);
        let machine = Arc::new(
            MachineRuntime::from_env(
                &env,
                srv_home.clone(),
                "http://127.0.0.1:7420".into(),
                None,
                None,
            )
            .with_launch_gap(launch_gap),
        );
        let state = build_test_app_state(&srv_home, machine, false);
        let main_s = main.to_string_lossy().into_owned();
        state
            .store
            .with_conn(|c| {
                c.execute(
                    "INSERT INTO towers (id, place_key, folder, label, created_at) VALUES ('tw_1', ?1, ?1, '', 1000)",
                    [&main_s],
                )
                .map_err(internal)?;
                c.execute(
                    "INSERT INTO tower_state (tower_id, ended_at) VALUES ('tw_1', NULL)",
                    [],
                )
                .map_err(internal)
            })
            .unwrap();
        let tower = state.store.get_tower("tw_1").unwrap().unwrap();
        Self {
            dir,
            state,
            tower,
            main,
            worktree,
        }
    }

    pub(crate) fn flight(&self, id: &str, effort: Option<FlightEffort>) -> FlightRecord {
        FlightRecord {
            id: FlightId::new(format!(
                "fl_{:016x}",
                id.bytes().fold(1u64, |acc, byte| acc
                    .wrapping_mul(31)
                    .wrapping_add(u64::from(byte)))
            )),
            pilot_agent_id: AgentId::new(format!(
                "ag_{:016x}",
                id.bytes().fold(2u64, |acc, byte| acc
                    .wrapping_mul(31)
                    .wrapping_add(u64::from(byte)))
            )),
            callsign: Callsign::new(id),
            status: FlightStatus::Open,
            closed_at: None,
            title: "Build launch".into(),
            charter: "Ship it".into(),
            effort,
            terminal: String::new(),
            launched: 0,
            repo: PlaceRef {
                key: self.main.to_string_lossy().into_owned(),
                label: "repo-a".into(),
                main: self.main.to_string_lossy().into_owned(),
                folder: None,
            },
            copy: WorkingCopyRecord {
                kind: WorkingCopyKind::Full,
                path: self.worktree.to_string_lossy().into_owned(),
                branch: format!("flight/{id}"),
                base: "main".into(),
                subfolder: None,
            },
        }
    }

    pub(crate) fn spec(&self) -> LaunchSpec<'_> {
        let mut s = LaunchSpec::new("repo-a", &self.main, Some(&self.worktree));
        s.wait_timeout = Duration::from_secs(2);
        s.turn_wait = Duration::from_millis(500);
        s
    }

    pub(crate) fn seed_claimed_ticket(&self, ticket_id: i64, holder: &str) {
        let main_s = self.main.to_string_lossy().into_owned();
        let (tower_id, rest) = holder.split_once('/').expect("holder tower/callsign@term");
        let (callsign, term) = rest.split_once('@').expect("holder callsign@term");
        self.state
            .store
            .with_conn(|c| {
                let found: Option<(String, String)> = c
                    .query_row(
                        "SELECT f.id, a.id FROM flights f
                         JOIN agents a ON a.flight_id = f.id AND a.kind = 'pilot'
                         JOIN agent_state ast ON ast.agent_id = a.id
                         WHERE f.tower_id = ?1 AND f.callsign = ?2 AND ast.terminal = ?3",
                        rusqlite::params![tower_id, callsign, term],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .ok();
                let (fid, aid) = if let Some(pair) = found {
                    pair
                } else {
                    let fid = format!("fl_{tower_id}_{callsign}_{term}");
                    let aid = format!("ag_{tower_id}_{callsign}_{term}");
                    c.execute(
                        "INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, effort, created_at)
                         VALUES (?1, ?2, ?3, ?3, 'c', '{\"key\":\"/k\",\"label\":\"p\",\"main\":\"/m\"}', 'med', 1000)",
                        rusqlite::params![fid, tower_id, callsign],
                    )
                    .map_err(internal)?;
                    let has_open: bool = c
                        .query_row(
                            "SELECT EXISTS(
                                SELECT 1 FROM flights f
                                JOIN flight_state fs ON fs.flight_id = f.id AND fs.status = 'open'
                                WHERE f.tower_id = ?1 AND f.callsign = ?2
                            )",
                            rusqlite::params![tower_id, callsign],
                            |r| r.get(0),
                        )
                        .unwrap_or(false);
                    let status = if has_open { "closed" } else { "open" };
                    c.execute(
                        "INSERT INTO flight_state (flight_id, status, copy_json, launched, closed_at)
                         VALUES (?1, ?2, '{\"kind\":\"full\",\"path\":\"/w\",\"branch\":\"b\",\"base\":\"main\"}', 1000, CASE WHEN ?2 = 'closed' THEN 1000 ELSE NULL END)",
                        rusqlite::params![fid, status],
                    )
                    .map_err(internal)?;
                    c.execute(
                        "INSERT INTO agents (id, tower_id, flight_id, kind, created_at)
                         VALUES (?1, ?2, ?3, 'pilot', 1000)",
                        rusqlite::params![aid, tower_id, fid],
                    )
                    .map_err(internal)?;
                    c.execute(
                        "INSERT INTO agent_state (agent_id, present, since, terminal)
                         VALUES (?1, 1, 1000, ?2)",
                        rusqlite::params![aid, term],
                    )
                    .map_err(internal)?;
                    (fid, aid)
                };
                c.execute(
                    "INSERT INTO tickets (id, place_key, place_label, title, body, state, holder_kind, holding_flight_id, holding_agent_id, filed_by_kind, filed_by_agent_id, created_at, updated_at)
                     VALUES (?1, ?2, 'repo-a', 'T', 'B', 'claimed', 'flight', ?3, ?4, 'human', NULL, 1000, 1000)",
                    rusqlite::params![ticket_id, main_s, fid, aid],
                )
                .map_err(internal)
            })
            .unwrap();
    }

    pub(crate) fn ticket_state_and_holder(&self, ticket_id: i64) -> (String, Option<String>) {
        self.state
            .store
            .with_conn(|c| {
                c.query_row(
                    "SELECT t.state,
                            CASE t.holder_kind
                                WHEN 'human' THEN 'human'
                                WHEN 'controller' THEN 'controller:' || ha.tower_id
                                WHEN 'flight' THEN hf.tower_id || '/' || hf.callsign || '@' || COALESCE(hast.terminal, '')
                                ELSE NULL
                            END
                     FROM tickets t
                     LEFT JOIN agents ha ON ha.id = t.holding_agent_id
                     LEFT JOIN agent_state hast ON hast.agent_id = ha.id
                     LEFT JOIN flights hf ON hf.id = t.holding_flight_id
                     WHERE t.id = ?1",
                    [ticket_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(internal)
            })
            .unwrap()
    }
}

impl Drop for LaunchHarness {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// Makes `dir` a git repository and records its files as a check records them.
pub(crate) fn recorded_tree(dir: &Path) -> String {
    // The person's own git settings stay out: a file monitor's daemon would outlive the folder.
    for args in [
        &["init", "-q"][..],
        &["config", "core.fsmonitor", "false"][..],
    ] {
        let made = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .status();
        assert!(made.unwrap().success());
    }
    airport_machine::patch::capture_tree(dir, &airport_machine::run::SystemRunner).unwrap()
}

#[test]
fn unique_temp_dir_keeps_herdr_socket_path_under_sun_len() {
    let dir = unique_temp_dir("ap-ml-exited-kill-0");
    let sock = dir.join("h-999.sock");
    let len = sock.to_string_lossy().len();
    let _ = fs::remove_dir_all(&dir);
    assert!(
        len < 80,
        "socket path too long for macOS SUN_LEN (104): {len} bytes ({})",
        sock.display()
    );
}
