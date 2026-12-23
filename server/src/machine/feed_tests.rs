use super::*;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;

async fn accept_sub(
    listener: &UnixListener,
    seq: u64,
    terminals_json: &str,
) -> tokio::net::UnixStream {
    let (mut sock, _) = listener.accept().await.unwrap();
    let (r, mut w) = sock.split();
    let mut r = BufReader::new(r);
    let mut line = String::new();
    r.read_line(&mut line).await.unwrap();
    let id1: serde_json::Value = serde_json::from_str(&line).unwrap();
    w.write_all(
        format!(
            r#"{{"jsonrpc":"2.0","id":{},"result":{{"generation":1,"core":{{"id":"c1","name":"h"}}}}}}"#,
            id1["id"]
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    w.write_all(b"\n").await.unwrap();
    line.clear();
    r.read_line(&mut line).await.unwrap();
    let id2: serde_json::Value = serde_json::from_str(&line).unwrap();
    w.write_all(
        format!(
            r#"{{"jsonrpc":"2.0","id":{},"result":{{"seq":{seq},"terminals":{terminals_json}}}}}"#,
            id2["id"]
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    w.write_all(b"\n").await.unwrap();
    w.flush().await.unwrap();
    sock
}

async fn wait_until(what: &str, mut pred: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
    while !pred() {
        assert!(tokio::time::Instant::now() < deadline, "timed out: {what}");
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

#[test]
fn socket_from_value_requires_non_empty_explicit_path() {
    assert_eq!(socket_from_value(None), None);
    assert_eq!(socket_from_value(Some("")), None);
    assert_eq!(socket_from_value(Some("   ")), None);
    assert_eq!(
        socket_from_value(Some(" /tmp/h.sock ")),
        Some(PathBuf::from("/tmp/h.sock"))
    );
}

#[tokio::test]
async fn spawn_without_socket_runs_no_task() {
    let feed = HerdrFeed::new();
    let (_tx, rx) = watch::channel(false);
    assert!(feed.spawn(None, rx, RequestLog::noop(), None).is_none());
}

#[tokio::test]
async fn spawn_attaches_clears_on_disconnect_replaces_on_reconnect_and_shuts_down() {
    let dir = std::env::temp_dir().join(format!("as-hf-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let sock = dir.join("h.sock");
    let listener = UnixListener::bind(&sock).unwrap();
    let (drop_tx, drop_rx) = tokio::sync::oneshot::channel::<()>();
    let (reconn_tx, reconn_rx) = tokio::sync::oneshot::channel::<()>();

    let srv = tokio::spawn(async move {
        let t1 = r#"{"address":"t1","state":"live","labels":{"airport.tower":"tw_1"},"argv":[],"cwd":"/w"}"#;
        let s1 = accept_sub(&listener, 1, &format!("[{t1}]")).await;
        let _ = drop_rx.await;
        drop(s1);
        let _ = reconn_rx.await;
        let t2 = r#"{"address":"t2","state":"live","labels":{},"argv":[],"cwd":"/w"}"#;
        let _s2 = accept_sub(&listener, 2, &format!("[{t2}]")).await;
        std::future::pending::<()>().await;
    });

    let feed = HerdrFeed::new();
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let handle = feed
        .spawn(Some(sock), shutdown_rx, RequestLog::noop(), None)
        .expect("feed task spawned");

    wait_until("initial connect", || {
        feed.read_table(TerminalTable::is_connected)
    })
    .await;
    assert_eq!(feed.read_table(|t| t.len()), 1);
    assert!(feed.read_table(|t| t.get("t1").is_some()));

    let _ = drop_tx.send(());
    wait_until("disconnect clears table", || {
        !feed.read_table(TerminalTable::is_connected) && feed.read_table(|t| t.is_empty())
    })
    .await;

    let _ = reconn_tx.send(());
    wait_until("reconnect replaces table", || {
        feed.read_table(|t| t.is_connected() && t.get("t2").is_some() && t.get("t1").is_none())
    })
    .await;

    let _ = shutdown_tx.send(true);
    tokio::time::timeout(std::time::Duration::from_secs(2), handle)
        .await
        .expect("feed task did not exit on shutdown")
        .unwrap();
    srv.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn terminal_activity_and_last_activity_transitions() {
    use airport_machine::{CoreInfo, Snapshot};
    let mk =
        |addr: &str, state: TerminalState, st: Option<StatusState>, ms: Option<u64>| Terminal {
            address: addr.into(),
            name: None,
            state,
            labels: Default::default(),
            parent: None,
            foreground: None,
            status: st.map(|state| TerminalStatus { app: None, state }),
            status_present: true,
            status_ms: ms,
            pid: None,
            argv: vec![],
            cwd: "/w".into(),
            keep: false,
            end: None,
        };
    let snap = |terms: Vec<Terminal>| Snapshot {
        core: CoreInfo {
            id: "c1".into(),
            name: "s".into(),
        },
        seq: 1,
        terminals: terms,
    };
    let feed = HerdrFeed::new();
    let mut last = HashMap::new();
    assert_eq!(feed.terminal_activity("pw"), (None, None));

    use SessionActivity as A;
    use StatusState as S;
    use TerminalState as T;
    let live = |a, st, ms| mk(a, T::Live, st, ms);
    feed.apply_for_test(StreamEvent::Connected(snap(vec![
        live("pw", Some(S::Working), Some(10)),
        live("pi", Some(S::Idle), Some(20)),
        live("pd", Some(S::Done), Some(30)),
        live("pb", Some(S::Blocked), Some(40)),
        live("pe", Some(S::Error), Some(50)),
        live("pn", None, None),
        live("po", Some(S::Other("x".into())), Some(60)),
        mk("pf", T::Finished, Some(S::Working), Some(70)),
    ])));
    for (a, exp) in [
        ("pw", (Some(A::Working), Some(10))),
        ("pi", (Some(A::Idle), Some(20))),
        ("pd", (Some(A::Idle), Some(30))),
        ("pb", (Some(A::Blocked), Some(40))),
        ("pe", (Some(A::Error), Some(50))),
        ("pn", (None, None)),
        ("po", (None, None)),
        ("pf", (None, None)),
    ] {
        assert_eq!(feed.terminal_activity(a), exp);
    }
    // Initial Connected seeds last_activity without clearing ack marks.
    assert_eq!(
        update_last_activity(&feed, &mut last, Some(&FeedAction::Snapshot)),
        (vec![], true)
    );
    let mut step = |ev: StreamEvent| {
        let action = classify_event(&ev);
        feed.apply_for_test(ev);
        update_last_activity(&feed, &mut last, action.as_ref())
    };
    // Idle -> Done keeps mapped activity unchanged (no clear).
    assert_eq!(
        step(StreamEvent::StatusChanged {
            terminal: "pi".into(),
            status: Some(TerminalStatus {
                app: None,
                state: S::Done
            }),
            status_ms: Some(25),
        }),
        (vec![], false)
    );
    // TerminalEnded prunes last_activity; TerminalRestarted treats unseen address as changed.
    assert_eq!(
        step(StreamEvent::TerminalEnded {
            terminal: "pw".into(),
            end: airport_machine::TerminalEnd {
                reason: None,
                exit_code: Some(0),
                signal: None,
                finished_ms: Some(26)
            },
        }),
        (vec![], false)
    );
    assert_eq!(
        step(StreamEvent::TerminalRestarted(live(
            "pw",
            Some(S::Working),
            Some(27)
        ))),
        (vec!["pw".into()], false)
    );
    // Disconnected suppresses reads while preserving last_activity.
    assert_eq!(step(StreamEvent::Disconnected), (vec![], true));
    assert_eq!(feed.terminal_activity("pw"), (None, None));
    // Reconnected with unchanged pi preserves ack; new px ignores; changed pb->Error clears pb only.
    assert_eq!(
        step(StreamEvent::Reconnected(snap(vec![
            live("pi", Some(S::Idle), Some(25)),
            live("pb", Some(S::Error), Some(99)),
            live("px", Some(S::Blocked), Some(100)),
        ]))),
        (vec!["pb".into()], true)
    );
    // Missed with changed pi->Working clears pi.
    assert_eq!(
        step(StreamEvent::Missed(snap(vec![live(
            "pi",
            Some(S::Working),
            Some(101)
        )]))),
        (vec!["pi".into()], true)
    );
}

#[tokio::test]
async fn clear_activity_marks_active_towers_only_and_logs_errors_without_stalling_feed() {
    let dir = std::env::temp_dir().join(format!("as-ha-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(
        crate::store::Store::open_for_test(
            &dir.join("airport.db"),
            &dir,
            crate::store::StoreConfig::default(),
        )
        .unwrap(),
    );
    store
        .with_conn(|c| {
            c.execute_batch(
                "INSERT INTO towers(id, place_key, folder, label, created_at) VALUES ('t1', '/p1', '/p1', '', 1), ('t_old', '/p2', '/p2', '', 1);
                 INSERT INTO tower_state(tower_id, ended_at) VALUES ('t1', NULL), ('t_old', 2);
                 INSERT INTO flights(id, tower_id, callsign, title, charter, repo_json, effort, created_at)
                   VALUES ('fl_0000000000000001', 't1', 'f1', 'a', 'c', '{}', 'med', 1),
                          ('fl_0000000000000002', 't1', 'f2', 'a', 'c', '{}', 'med', 1),
                          ('fl_0000000000000003', 't_old', 'fo', 'a', 'c', '{}', 'med', 1);
                 INSERT INTO flight_state(flight_id, status, copy_json, launched, closed_at)
                   VALUES ('fl_0000000000000001', 'open', '{}', 1, NULL),
                          ('fl_0000000000000002', 'open', '{}', 1, NULL),
                          ('fl_0000000000000003', 'open', '{}', 1, NULL);
                 INSERT INTO agents(id, tower_id, flight_id, kind, created_at)
                   VALUES ('ag_c1', 't1', NULL, 'controller', 1),
                          ('ag_c2', 't_old', NULL, 'controller', 1),
                          ('ag_p1', 't1', 'fl_0000000000000001', 'pilot', 1),
                          ('ag_p2', 't1', 'fl_0000000000000002', 'pilot', 1),
                          ('ag_p3', 't_old', 'fl_0000000000000003', 'pilot', 1);
                 INSERT INTO agent_state(agent_id, present, since, terminal)
                   VALUES ('ag_p1', 1, 1, 'p1'),
                          ('ag_p2', 1, 1, 'p2'),
                          ('ag_p3', 1, 1, 'p1');
                 INSERT INTO controller_condition_acks(agent_id, flight_id, condition, hold_number)
                   VALUES ('ag_c1', 'fl_0000000000000001', 'idle', NULL),
                          ('ag_c1', 'fl_0000000000000001', 'blocked', NULL),
                          ('ag_c1', 'fl_0000000000000001', 'error', NULL),
                          ('ag_c1', 'fl_0000000000000001', 'held', 1),
                          ('ag_c1', 'fl_0000000000000001', 'ended', NULL),
                          ('ag_c1', 'fl_0000000000000002', 'idle', NULL),
                          ('ag_c2', 'fl_0000000000000003', 'idle', NULL);",
            )
            .map_err(crate::store::internal)
        })
        .unwrap();

    assert_eq!(
        clear_terminal_activity_marks(&store, &["p1".into()]).unwrap(),
        vec!["t1"]
    );
    let remaining: Vec<(String, String, String)> = store
        .with_conn(|c| {
            let mut st = c.prepare("SELECT agent_id, flight_id, condition FROM controller_condition_acks ORDER BY agent_id, flight_id, condition").map_err(crate::store::internal)?;
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(crate::store::internal)?.collect::<Result<Vec<_>, _>>().map_err(crate::store::internal)
        })
        .unwrap();
    assert_eq!(
        remaining,
        vec![
            ("ag_c1".into(), "fl_0000000000000001".into(), "ended".into()),
            ("ag_c1".into(), "fl_0000000000000001".into(), "held".into()),
            ("ag_c1".into(), "fl_0000000000000002".into(), "idle".into()),
            ("ag_c2".into(), "fl_0000000000000003".into(), "idle".into()),
        ]
    );

    // Fault on clear_terminal_activity_marks logs job_error job=herdr_activity and feed stays alive.
    store
        .with_conn(|c| {
            c.execute_batch(
                "INSERT INTO controller_condition_acks(agent_id, flight_id, condition, hold_number) VALUES ('ag_c1', 'fl_0000000000000001', 'idle', NULL);
                 CREATE TRIGGER abort_fc BEFORE DELETE ON controller_condition_acks BEGIN SELECT RAISE(ABORT, 'fault'); END;",
            )
            .map_err(crate::store::internal)
        })
        .unwrap();
    let sock = dir.join("h.sock");
    let listener = UnixListener::bind(&sock).unwrap();
    let srv = tokio::spawn(async move {
        let t1 = r#"{"address":"p1","state":"live","status":{"state":"working"},"status_ms":10,"labels":{},"argv":[],"cwd":"/w"}"#;
        let mut s = accept_sub(&listener, 1, &format!("[{t1}]")).await;
        let ev1 = "{\"jsonrpc\":\"2.0\",\"method\":\"event\",\"params\":{\"seq\":2,\"terminal\":\"p1\",\"type\":\"status\",\"data\":{\"status\":{\"state\":\"idle\"},\"status_ms\":20}}}\n";
        let ev2 = "{\"jsonrpc\":\"2.0\",\"method\":\"event\",\"params\":{\"seq\":3,\"terminal\":\"p1\",\"type\":\"status\",\"data\":{\"status\":{\"state\":\"blocked\"},\"status_ms\":30}}}\n";
        s.write_all(ev1.as_bytes()).await.unwrap();
        s.write_all(ev2.as_bytes()).await.unwrap();
        std::future::pending::<()>().await;
    });
    let feed = HerdrFeed::new();
    let (events_tx, _) = tokio::sync::broadcast::channel(16);
    let deps = ReconcileDeps {
        store: Arc::clone(&store),
        events_tx: events_tx.clone(),
        connections: crate::connections::ConnectionRegistry::new(),
        feed: Arc::clone(&feed),
        machine: Arc::new(crate::machine::MachineRuntime::for_tests()),
    };
    let notifier = Arc::new(InboxNotifier::new(
        Arc::clone(&store),
        events_tx,
        crate::agents::towers::store::ClockConfig::default(),
        Arc::clone(&feed),
    ));
    let log = RequestLog::open(&dir, crate::log::LogConfig::default());
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let handle = feed
        .spawn(Some(sock), shutdown_rx, log, Some((deps, notifier)))
        .unwrap();
    wait_until("feed survived error and applied ev2", || {
        feed.terminal_activity("p1") == (Some(SessionActivity::Blocked), Some(30))
    })
    .await;
    let _ = shutdown_tx.send(true);
    let _ = handle.await;
    srv.abort();
    let log_text: String = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with("requests.log"))
        .filter_map(|e| std::fs::read_to_string(e.path()).ok())
        .collect();
    assert!(
        log_text.contains("job_error job=herdr_activity"),
        "log was: {log_text}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
