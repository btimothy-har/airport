use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use airport_machine::{
    CoreInfo, EventStream, FinishReason, Foreground, HerdrClient, HerdrEndpoint, HerdrError,
    ReconnectPolicy, RpcErrorKind, StatusState, StreamEvent, Terminal, TerminalEnd, TerminalState,
    TerminalStatus, Timeouts,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::oneshot;
use tokio::time::Instant;

struct TempDir(PathBuf);
impl TempDir {
    fn new(tag: &str) -> Self {
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = PathBuf::from(format!(
            "/tmp/am-{}-{}-{tag}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn read_req(r: &mut BufReader<OwnedReadHalf>) -> Option<Value> {
    let mut line = String::new();
    matches!(r.read_line(&mut line).await, Ok(n) if n > 0)
        .then(|| serde_json::from_str(line.trim()).unwrap())
}

async fn send_line(w: &mut OwnedWriteHalf, s: &str) {
    let _ = w.write_all(format!("{s}\n").as_bytes()).await;
}

fn hello_ok(id: u64, generation: u32) -> String {
    format!(
        r#"{{"jsonrpc":"2.0","id":{id},"result":{{"generation":{generation},"version":"0.1.23","core":{{"id":"c1","name":"host"}},"framed":false,"methods":[],"features":[]}}}}"#
    )
}

fn subscribe_ok(id: u64, seq: u64, terms_json: &str) -> String {
    format!(
        r#"{{"jsonrpc":"2.0","id":{id},"result":{{"channel":null,"seq":{seq},"terminals":{terms_json}}}}}"#
    )
}

fn term_raw(addr: &str, state: &str, labels: &str) -> String {
    format!(
        r#"{{"address":"{addr}","name":"n-{addr}","state":"{state}","labels":{labels},"parent":"t0","foreground":{{"pid":12,"name":"sh","argv":["sh"],"cwd":"/w"}},"status":{{"app":"omp","state":"idle"}},"status_ms":100,"pid":10,"argv":["/bin/sh"],"cwd":"/w","keep":false}}"#
    )
}

fn ev_raw(seq: u64, term: &str, kind: &str, data: &str) -> String {
    format!(
        r#"{{"jsonrpc":"2.0","method":"event","params":{{"seq":{seq},"terminal":"{term}","type":"{kind}","data":{data}}}}}"#
    )
}

async fn accept_sub(
    listener: &UnixListener,
    seq: u64,
    terms_json: &str,
) -> (BufReader<OwnedReadHalf>, OwnedWriteHalf) {
    let (s, _) = listener.accept().await.unwrap();
    let (r, mut w) = s.into_split();
    let mut r = BufReader::new(r);
    let r1 = read_req(&mut r).await.unwrap();
    assert_eq!(r1["method"], "hello");
    send_line(&mut w, &hello_ok(r1["id"].as_u64().unwrap(), 1)).await;
    let r2 = read_req(&mut r).await.unwrap();
    assert_eq!(r2["method"], "events.subscribe");
    send_line(
        &mut w,
        &subscribe_ok(r2["id"].as_u64().unwrap(), seq, terms_json),
    )
    .await;
    (r, w)
}

async fn next_ev(stream: &mut EventStream) -> StreamEvent {
    tokio::time::timeout(Duration::from_secs(2), stream.next())
        .await
        .unwrap()
        .unwrap()
}

#[test]
fn resolves_herdr_socket_path_from_environment_variables() {
    for (label, sock, s, rt, st, home, exp) in [
        (
            "HC_SOCKET set wins",
            Some("/custom/core.sock"),
            Some("dev"),
            Some("/run/u"),
            Some("/st"),
            Some("/h"),
            Some(Path::new("/custom/core.sock")),
        ),
        (
            "empty HC_SOCKET falls back to runtime dir",
            Some(""),
            Some("dev"),
            Some("/run/u"),
            Some("/st"),
            Some("/h"),
            Some(Path::new("/run/u/herdr-core/dev.sock")),
        ),
        (
            "runtime dir wins",
            None,
            Some("dev"),
            Some("/run/u"),
            Some("/st"),
            Some("/h"),
            Some(Path::new("/run/u/herdr-core/dev.sock")),
        ),
        (
            "state home default session",
            None,
            None,
            None,
            Some("/st"),
            Some("/h"),
            Some(Path::new("/st/herdr-core/default/default.sock")),
        ),
        (
            "state home named session",
            None,
            Some("dev"),
            None,
            Some("/st"),
            Some("/h"),
            Some(Path::new("/st/herdr-core/dev/dev.sock")),
        ),
        (
            "home fallback ignores empties",
            None,
            Some(""),
            Some(""),
            Some(""),
            Some("/h"),
            Some(Path::new("/h/.local/state/herdr-core/default/default.sock")),
        ),
        ("all missing", None, None, None, None, None, None),
    ] {
        let got = HerdrEndpoint::resolve_from_vars(sock, s, rt, st, home);
        match exp {
            Some(p) => assert_eq!(got.expect(label).socket_path(), p, "{label}"),
            None => assert!(matches!(got, Err(HerdrError::MissingSocketPath)), "{label}"),
        }
    }
}

#[tokio::test]
async fn delivers_picture_odd_terminals_status_and_typed_events_in_order() {
    let tmp = TempDir::new("events");
    let sock = tmp.path("h.sock");
    let listener = UnixListener::bind(&sock).unwrap();

    let status_rows = [
        (
            12,
            r#"{"status":{"app":"omp","state":"working"},"status_ms":201}"#,
            Some(TerminalStatus {
                app: Some("omp".into()),
                state: StatusState::Working,
            }),
            Some(201),
        ),
        (
            13,
            r#"{"status":{"app":"omp","state":"done"},"status_ms":202}"#,
            Some(TerminalStatus {
                app: Some("omp".into()),
                state: StatusState::Done,
            }),
            Some(202),
        ),
        (
            14,
            r#"{"status":{"app":"omp","state":"blocked"},"status_ms":203}"#,
            Some(TerminalStatus {
                app: Some("omp".into()),
                state: StatusState::Blocked,
            }),
            Some(203),
        ),
        (
            15,
            r#"{"status":{"app":"omp","state":"error"},"status_ms":204}"#,
            Some(TerminalStatus {
                app: Some("omp".into()),
                state: StatusState::Error,
            }),
            Some(204),
        ),
        (
            16,
            r#"{"status":{"state":"paused"},"status_ms":205}"#,
            Some(TerminalStatus {
                app: None,
                state: StatusState::Other("paused".into()),
            }),
            Some(205),
        ),
        (
            17,
            r#"{"status":{},"status_ms":206}"#,
            Some(TerminalStatus {
                app: None,
                state: StatusState::Other(String::new()),
            }),
            Some(206),
        ),
        (18, r#"{"status":null,"status_ms":207}"#, None, Some(207)),
    ];
    let status_wire: Vec<(u64, String)> = status_rows
        .iter()
        .map(|(s, d, _, _)| (*s, (*d).to_string()))
        .collect();

    let server = tokio::spawn(async move {
        // Picture holds: normal terminal, unknown-state terminal with missing foreground.pid,
        // terminal with null fields and stateless status, and one non-object entry that must be skipped.
        let odd_fg = r#"{"address":"t5","state":"starting","labels":null,"argv":null,"cwd":null,"foreground":{"name":"sh","argv":["sh"],"cwd":"/w"},"status":{}}"#;
        let init = format!("[{},{odd_fg},42]", term_raw("t1", "live", r#"{"a":"1"}"#));
        let (mut r, mut w) = accept_sub(&listener, 4, &init).await;
        for note in [
            ev_raw(5, "t2", "created", &term_raw("t2", "live", "{}")),
            ev_raw(6, "t2", "finished", r#"{"reason":"exited","exit_code":42,"signal":null,"finished_ms":1000}"#),
            ev_raw(7, "t3", "lost", r#"{"reason":"signaled","exit_code":null,"signal":9,"finished_ms":null}"#),
            ev_raw(8, "t3", "restarted", &term_raw("t3", "live", r#"{"kept":"1"}"#)),
            ev_raw(9, "t1", "foreground", r#"{"pid":null,"name":"vim","argv":["vim","a.rs"],"cwd":"/w"}"#),
            r#"{"jsonrpc":"2.0","method":"heartbeat","params":{}}"#.to_string(),
            // Unknown event type with NO `terminal` field (like `doc`) must be ignored without reconnecting.
            r#"{"jsonrpc":"2.0","method":"event","params":{"seq":10,"type":"doc","data":{"name":"herdr-app"}}}"#.to_string(),
            ev_raw(11, "t1", "foreground", "null"),
        ] {
            send_line(&mut w, &note).await;
        }
        for (seq, data) in status_wire {
            send_line(&mut w, &ev_raw(seq, "t1", "status", &data)).await;
        }
        send_line(
            &mut w,
            &ev_raw(19, "t1", "labels", r#"{"labels":{"k":"v"}}"#),
        )
        .await;
        send_line(
            &mut w,
            &ev_raw(
                20,
                "t4",
                "finished",
                r#"{"reason":"future_reason","exit_code":null,"signal":null,"finished_ms":2000}"#,
            ),
        )
        .await;
        let _ = read_req(&mut r).await;
    });

    let mut stream = HerdrClient::new(HerdrEndpoint::from_socket(&sock)).subscribe();
    let expected_t1 = Terminal {
        address: "t1".into(),
        name: Some("n-t1".into()),
        state: TerminalState::Live,
        labels: BTreeMap::from([("a".into(), "1".into())]),
        parent: Some("t0".into()),
        foreground: Some(Foreground {
            pid: Some(12),
            name: "sh".into(),
            argv: vec!["sh".into()],
            cwd: "/w".into(),
        }),
        status: Some(TerminalStatus {
            app: Some("omp".into()),
            state: StatusState::Idle,
        }),
        status_ms: Some(100),
        pid: Some(10),
        argv: vec!["/bin/sh".into()],
        cwd: "/w".into(),
        keep: false,
        end: None,
    };
    match next_ev(&mut stream).await {
        StreamEvent::Connected(snap) => {
            assert_eq!(
                snap.core,
                CoreInfo {
                    id: "c1".into(),
                    name: "host".into()
                }
            );
            assert_eq!(snap.seq, 4);
            assert_eq!(snap.terminals.len(), 2);
            assert_eq!(snap.terminals[0], expected_t1);
            assert_eq!(
                snap.terminals[1].state,
                TerminalState::Other("starting".into())
            );
            assert_eq!(snap.terminals[1].foreground.as_ref().unwrap().pid, None);
            assert_eq!(
                snap.terminals[1].status,
                Some(TerminalStatus {
                    app: None,
                    state: StatusState::Other(String::new())
                })
            );
        }
        other => panic!("expected Connected, got {other:?}"),
    }
    assert!(
        matches!(next_ev(&mut stream).await, StreamEvent::TerminalStarted(t) if t.address == "t2")
    );
    assert_eq!(
        next_ev(&mut stream).await,
        StreamEvent::TerminalEnded {
            terminal: "t2".into(),
            end: TerminalEnd {
                reason: Some(FinishReason::Exited),
                exit_code: Some(42),
                signal: None,
                finished_ms: Some(1000)
            },
        }
    );
    assert_eq!(
        next_ev(&mut stream).await,
        StreamEvent::TerminalLost {
            terminal: "t3".into(),
            end: TerminalEnd {
                reason: Some(FinishReason::Signaled),
                exit_code: None,
                signal: Some(9),
                finished_ms: None
            },
        }
    );
    assert!(
        matches!(next_ev(&mut stream).await, StreamEvent::TerminalRestarted(t) if t.address == "t3" && t.labels.get("kept").map(String::as_str) == Some("1"))
    );
    assert_eq!(
        next_ev(&mut stream).await,
        StreamEvent::ForegroundChanged {
            terminal: "t1".into(),
            foreground: Foreground {
                pid: None,
                name: "vim".into(),
                argv: vec!["vim".into(), "a.rs".into()],
                cwd: "/w".into()
            },
        }
    );
    for (_, _, exp_status, exp_ms) in status_rows {
        assert_eq!(
            next_ev(&mut stream).await,
            StreamEvent::StatusChanged {
                terminal: "t1".into(),
                status: exp_status,
                status_ms: exp_ms
            }
        );
    }
    assert_eq!(
        next_ev(&mut stream).await,
        StreamEvent::LabelsChanged {
            terminal: "t1".into(),
            labels: BTreeMap::from([("k".into(), "v".into())])
        }
    );
    assert_eq!(
        next_ev(&mut stream).await,
        StreamEvent::TerminalEnded {
            terminal: "t4".into(),
            end: TerminalEnd {
                reason: Some(FinishReason::Other("future_reason".into())),
                exit_code: None,
                signal: None,
                finished_ms: Some(2000)
            },
        }
    );
    drop(stream);
    let _ = server.await;
}

#[tokio::test]
async fn missed_snapshot_replaces_picture_drops_stale_seq_and_malformed_event_triggers_reconnect() {
    let tmp = TempDir::new("missed");
    let sock = tmp.path("h.sock");
    let listener = UnixListener::bind(&sock).unwrap();

    let server = tokio::spawn(async move {
        let (mut r, mut w) = accept_sub(&listener, 10, "[]").await;
        let finished_t = r#"{"address":"t1","state":"finished","labels":{"fresh":"1"},"argv":[],"cwd":"/w","reason":"exited","exit_code":7,"finished_ms":999}"#;
        send_line(&mut w, &format!(r#"{{"jsonrpc":"2.0","method":"missed","params":{{"seq":20,"terminals":[{finished_t},"corrupt"]}}}}"#)).await;
        for (seq, k, v) in [(19, "stale", "19"), (20, "stale", "20"), (21, "ok", "21")] {
            send_line(
                &mut w,
                &ev_raw(
                    seq,
                    "t1",
                    "labels",
                    &format!(r#"{{"labels":{{"{k}":"{v}"}}}}"#),
                ),
            )
            .await;
        }
        send_line(&mut w, &ev_raw(22, "t1", "labels", "{}")).await;
        let _ = read_req(&mut r).await;
        let (mut r2, _w2) = accept_sub(&listener, 25, "[]").await;
        let _ = read_req(&mut r2).await;
    });

    let mut stream = HerdrClient::new(HerdrEndpoint::from_socket(&sock))
        .with_reconnect_policy(ReconnectPolicy {
            initial_delay: Duration::from_millis(10),
            max_delay: Duration::from_millis(20),
            multiplier: 2,
        })
        .subscribe();

    assert!(matches!(next_ev(&mut stream).await, StreamEvent::Connected(s) if s.seq == 10));
    match next_ev(&mut stream).await {
        StreamEvent::Missed(s) => {
            assert_eq!(s.seq, 20);
            assert_eq!(s.terminals.len(), 1);
            assert_eq!(
                s.terminals[0].end,
                Some(TerminalEnd {
                    reason: Some(FinishReason::Exited),
                    exit_code: Some(7),
                    signal: None,
                    finished_ms: Some(999)
                })
            );
        }
        other => panic!("expected Missed, got {other:?}"),
    }
    assert_eq!(
        next_ev(&mut stream).await,
        StreamEvent::LabelsChanged {
            terminal: "t1".into(),
            labels: BTreeMap::from([("ok".into(), "21".into())])
        }
    );
    assert!(matches!(next_ev(&mut stream).await, StreamEvent::Reconnected(s) if s.seq == 25));
    drop(stream);
    let _ = server.await;
}

#[tokio::test(start_paused = true)]
async fn reconnects_with_bounded_backoff_floor_and_resets_sequence_after_disconnect() {
    let tmp = TempDir::new("reconn");
    let sock = tmp.path("h.sock");
    let listener = UnixListener::bind(&sock).unwrap();

    let server = tokio::spawn(async move {
        let mut ts = Vec::new();
        drop(accept_sub(&listener, 21, "[]").await);
        ts.push(Instant::now());
        for _ in 0..3 {
            let (s, _) = listener.accept().await.unwrap();
            ts.push(Instant::now());
            drop(s);
        }
        let (r4, mut w4) = accept_sub(&listener, 0, "[]").await;
        ts.push(Instant::now());
        send_line(
            &mut w4,
            &ev_raw(1, "t9", "created", &term_raw("t9", "live", "{}")),
        )
        .await;
        drop((r4, w4));
        ts.push(Instant::now());
        let (mut r5, _w5) = accept_sub(&listener, 2, "[]").await;
        ts.push(Instant::now());
        let _ = read_req(&mut r5).await;
        ts
    });

    let mut stream = HerdrClient::new(HerdrEndpoint::from_socket(&sock))
        .with_reconnect_policy(ReconnectPolicy {
            initial_delay: Duration::from_millis(20),
            max_delay: Duration::from_millis(50),
            multiplier: 2,
        })
        .subscribe();

    assert!(matches!(next_ev(&mut stream).await, StreamEvent::Connected(s) if s.seq == 21));
    assert!(matches!(next_ev(&mut stream).await, StreamEvent::Reconnected(s) if s.seq == 0));
    assert!(
        matches!(next_ev(&mut stream).await, StreamEvent::TerminalStarted(t) if t.address == "t9")
    );
    assert!(matches!(next_ev(&mut stream).await, StreamEvent::Reconnected(s) if s.seq == 2));
    drop(stream);

    let ts = server.await.unwrap();
    assert_eq!(ts[1] - ts[0], Duration::from_millis(20));
    assert_eq!(ts[2] - ts[1], Duration::from_millis(40));
    assert_eq!(ts[3] - ts[2], Duration::from_millis(50));
    assert_eq!(ts[4] - ts[3], Duration::from_millis(50));
    assert_eq!(ts[6] - ts[5], Duration::from_millis(20));

    // Clamping: initial_delay > max_delay clamps to 25ms, multiplier 0 keeps 25ms,
    // and zero delays/feed_idle are floored at 10ms so the loop never spins.
    for (tag, policy, timeouts, exp_w1, exp_w2) in [
        (
            "clamp",
            ReconnectPolicy {
                initial_delay: Duration::from_millis(200),
                max_delay: Duration::from_millis(25),
                multiplier: 0,
            },
            Timeouts::default(),
            Duration::from_millis(25),
            Duration::from_millis(25),
        ),
        (
            "floor",
            ReconnectPolicy {
                initial_delay: Duration::ZERO,
                max_delay: Duration::ZERO,
                multiplier: 1,
            },
            Timeouts {
                request: Duration::from_secs(1),
                feed_idle: Duration::ZERO,
            },
            Duration::from_millis(10),
            Duration::from_millis(10),
        ),
    ] {
        let s_path = tmp.path(&format!("{tag}.sock"));
        let l = UnixListener::bind(&s_path).unwrap();
        let srv = tokio::spawn(async move {
            drop(accept_sub(&l, 0, "[]").await);
            let t0 = Instant::now();
            let (s_fail, _) = l.accept().await.unwrap();
            let t1 = Instant::now();
            drop(s_fail);
            let (mut r, _w) = accept_sub(&l, 0, "[]").await;
            let t2 = Instant::now();
            let _ = read_req(&mut r).await;
            (t1 - t0, t2 - t1)
        });
        let mut st = HerdrClient::new(HerdrEndpoint::from_socket(&s_path))
            .with_reconnect_policy(policy)
            .with_timeouts(timeouts)
            .subscribe();
        assert!(
            matches!(next_ev(&mut st).await, StreamEvent::Connected(_)),
            "{tag}"
        );
        assert!(
            matches!(next_ev(&mut st).await, StreamEvent::Reconnected(_)),
            "{tag}"
        );
        drop(st);
        let (w1, w2) = srv.await.unwrap();
        assert_eq!((w1, w2), (exp_w1, exp_w2), "{tag}");
    }
}

#[tokio::test]
async fn timeouts_bound_silent_label_calls_handshakes_and_idle_feeds_while_heartbeats_keep_feed_alive()
 {
    let tmp = TempDir::new("timeout");
    let sock = tmp.path("h.sock");
    let listener = UnixListener::bind(&sock).unwrap();

    let client = HerdrClient::new(HerdrEndpoint::from_socket(&sock))
        .with_reconnect_policy(ReconnectPolicy {
            initial_delay: Duration::from_millis(15),
            max_delay: Duration::from_millis(30),
            multiplier: 2,
        })
        .with_timeouts(Timeouts {
            request: Duration::from_millis(50),
            feed_idle: Duration::from_millis(70),
        });

    let (res, _) = tokio::join!(client.read_labels("t1"), async {
        let (_s, _) = listener.accept().await.unwrap();
        tokio::time::sleep(Duration::from_millis(150)).await;
    });
    assert!(matches!(res, Err(HerdrError::Io(e)) if e.kind() == io::ErrorKind::TimedOut));

    let server = tokio::spawn(async move {
        // Attempt 1: silent handshake past request timeout (50ms).
        let (_hung, _) = listener.accept().await.unwrap();
        // Attempt 2: 3 heartbeats 40ms apart (120ms total > 70ms feed_idle) keep the feed alive
        // so the label event arrives before any reconnect; then silence triggers Reconnected.
        let (r2, mut w2) = accept_sub(&listener, 1, "[]").await;
        for _ in 0..3 {
            tokio::time::sleep(Duration::from_millis(40)).await;
            send_line(
                &mut w2,
                r#"{"jsonrpc":"2.0","method":"heartbeat","params":{}}"#,
            )
            .await;
        }
        send_line(
            &mut w2,
            &ev_raw(2, "t1", "labels", r#"{"labels":{"alive":"1"}}"#),
        )
        .await;
        let (mut r3, _w3) = accept_sub(&listener, 10, "[]").await;
        drop((r2, w2));
        let _ = read_req(&mut r3).await;
    });

    let mut stream = client.subscribe();
    assert!(matches!(next_ev(&mut stream).await, StreamEvent::Connected(s) if s.seq == 1));
    assert_eq!(
        next_ev(&mut stream).await,
        StreamEvent::LabelsChanged {
            terminal: "t1".into(),
            labels: BTreeMap::from([("alive".into(), "1".into())])
        }
    );
    assert!(matches!(next_ev(&mut stream).await, StreamEvent::Reconnected(s) if s.seq == 10));
    drop(stream);
    let _ = server.await;
}

#[tokio::test]
async fn waits_until_socket_appears_closes_socket_on_drop_and_opens_no_more() {
    let tmp = TempDir::new("delay");
    let sock = tmp.path("h.sock");
    let accepts = Arc::new(AtomicUsize::new(0));
    let (eof_tx, eof_rx) = oneshot::channel();

    let mut stream = HerdrClient::new(HerdrEndpoint::from_socket(&sock))
        .with_reconnect_policy(ReconnectPolicy {
            initial_delay: Duration::from_millis(20),
            max_delay: Duration::from_millis(40),
            multiplier: 2,
        })
        .subscribe();

    tokio::time::sleep(Duration::from_millis(50)).await;
    let listener = UnixListener::bind(&sock).unwrap();
    let accepts_bg = Arc::clone(&accepts);
    let server = tokio::spawn(async move {
        let mut eof_tx = Some(eof_tx);
        while let Ok((s, _)) = listener.accept().await {
            accepts_bg.fetch_add(1, Ordering::SeqCst);
            let (r, mut w) = s.into_split();
            let mut r = BufReader::new(r);
            if let Some(r1) = read_req(&mut r).await {
                send_line(&mut w, &hello_ok(r1["id"].as_u64().unwrap(), 1)).await;
                if let Some(r2) = read_req(&mut r).await {
                    send_line(&mut w, &subscribe_ok(r2["id"].as_u64().unwrap(), 0, "[]")).await;
                    let tx = eof_tx.take();
                    tokio::spawn(async move {
                        let _ = read_req(&mut r).await;
                        drop(w);
                        if let Some(tx) = tx {
                            let _ = tx.send(());
                        }
                    });
                }
            }
        }
    });

    assert!(matches!(
        next_ev(&mut stream).await,
        StreamEvent::Connected(_)
    ));
    let before_drop = accepts.load(Ordering::SeqCst);
    drop(stream);
    tokio::time::timeout(Duration::from_millis(200), eof_rx)
        .await
        .expect("server never observed EOF on held feed socket after drop")
        .unwrap();
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(accepts.load(Ordering::SeqCst), before_drop);
    server.abort();
}

#[tokio::test]
async fn reads_sets_and_removes_terminal_labels_without_disturbing_live_stream() {
    let tmp = TempDir::new("labels");
    let sock = tmp.path("h.sock");
    let listener = UnixListener::bind(&sock).unwrap();

    let server = tokio::spawn(async move {
        let mut labels =
            BTreeMap::from([("a".to_string(), "1".to_string()), ("b".into(), "2".into())]);
        for _ in 0..3 {
            let (s, _) = listener.accept().await.unwrap();
            let (r, mut w) = s.into_split();
            let mut r = BufReader::new(r);
            let r1 = read_req(&mut r).await.unwrap();
            send_line(&mut w, &hello_ok(r1["id"].as_u64().unwrap(), 1)).await;
            let r2 = read_req(&mut r).await.unwrap();
            let id2 = r2["id"].as_u64().unwrap();
            match r2["method"].as_str().unwrap() {
                "events.subscribe" => {
                    send_line(&mut w, &subscribe_ok(id2, 0, "[]")).await;
                    tokio::spawn(async move {
                        let _ = read_req(&mut r).await;
                        drop(w);
                    });
                }
                "terminal.get" => {
                    assert_eq!(r2["params"]["terminal"], "t1");
                    let t = term_raw("t1", "starting", &json!(labels).to_string());
                    send_line(
                        &mut w,
                        &format!(r#"{{"jsonrpc":"2.0","id":{id2},"result":{t}}}"#),
                    )
                    .await;
                }
                "terminal.label" => {
                    assert_eq!(r2["params"]["terminal"], "t1");
                    for (k, v) in r2["params"]["labels"].as_object().unwrap() {
                        match v.as_str().unwrap() {
                            "" => {
                                labels.remove(k);
                            }
                            val => {
                                labels.insert(k.clone(), val.into());
                            }
                        }
                    }
                    let t = term_raw("t1", "live", &json!(labels).to_string());
                    send_line(
                        &mut w,
                        &format!(r#"{{"jsonrpc":"2.0","id":{id2},"result":{t}}}"#),
                    )
                    .await;
                }
                other => panic!("unexpected: {other}"),
            }
        }
    });

    let client = HerdrClient::new(HerdrEndpoint::from_socket(&sock));
    let mut stream = client.subscribe();
    assert!(matches!(
        next_ev(&mut stream).await,
        StreamEvent::Connected(_)
    ));
    assert_eq!(
        client.read_labels("t1").await.unwrap(),
        BTreeMap::from([("a".into(), "1".into()), ("b".into(), "2".into())])
    );
    assert_eq!(
        client
            .set_labels("t1", [("a", "9"), ("b", "")])
            .await
            .unwrap(),
        BTreeMap::from([("a".into(), "9".into())])
    );
    drop(stream);
    let _ = server.await;
}

#[tokio::test]
async fn rejects_empty_terminal_names_and_maps_connect_io_protocol_and_rpc_errors() {
    let tmp = TempDir::new("errs");
    let missing = tmp.path("missing.sock");
    let missing_client = HerdrClient::new(HerdrEndpoint::from_socket(&missing));
    for bad in ["", "   "] {
        assert!(matches!(
            missing_client.read_labels(bad).await,
            Err(HerdrError::InvalidInput(_))
        ));
        assert!(matches!(
            missing_client.set_labels(bad, [("a", "1")]).await,
            Err(HerdrError::InvalidInput(_))
        ));
    }
    assert!(
        matches!(missing_client.read_labels("t1").await, Err(HerdrError::Connect { path, .. }) if path == missing)
    );

    let sock = tmp.path("err.sock");
    let listener = UnixListener::bind(&sock).unwrap();
    let client = HerdrClient::new(HerdrEndpoint::from_socket(&sock));

    async fn once(l: &UnixListener, f: impl FnOnce(UnixStream) -> tokio::task::JoinHandle<()>) {
        f(l.accept().await.unwrap().0).await.unwrap();
    }

    let (res, _) = tokio::join!(
        client.read_labels("t1"),
        once(&listener, |s| tokio::spawn(async move {
            let (r, mut w) = s.into_split();
            let mut r = BufReader::new(r);
            let r1 = read_req(&mut r).await.unwrap();
            send_line(&mut w, &hello_ok(r1["id"].as_u64().unwrap(), 1)).await;
            let _ = read_req(&mut r).await;
        }))
    );
    assert!(matches!(res, Err(HerdrError::Io(e)) if e.kind() == io::ErrorKind::UnexpectedEof));

    for raw in [
        hello_ok(1, 2),
        hello_ok(99, 1),
        r#"{"jsonrpc":"2.0","id":1}"#.into(),
        "{not-json".into(),
    ] {
        let raw_send = raw.clone();
        let (res, _) = tokio::join!(
            client.read_labels("t1"),
            once(&listener, move |s| tokio::spawn(async move {
                let (r, mut w) = s.into_split();
                let _ = read_req(&mut BufReader::new(r)).await;
                send_line(&mut w, &raw_send).await;
            }))
        );
        assert!(
            matches!(res, Err(HerdrError::Protocol(_))),
            "for {raw}: {res:?}"
        );
    }

    for (data, msg, expected) in [
        (
            json!({"kind": "not_found"}),
            "no terminal \"t9\"",
            RpcErrorKind::NotFound,
        ),
        (
            json!({"kind": "invalid_params"}),
            "bad params",
            RpcErrorKind::InvalidParams,
        ),
        (
            json!({"kind": "unsupported_generation"}),
            "old gen",
            RpcErrorKind::UnsupportedGeneration,
        ),
        (
            json!({"kind": "machine_unknown"}),
            "no box",
            RpcErrorKind::MachineUnknown,
        ),
        (
            json!({"kind": "unavailable"}),
            "busy",
            RpcErrorKind::Unavailable,
        ),
        (
            json!({"kind": "rate_limited"}),
            "slow",
            RpcErrorKind::Other("rate_limited".into()),
        ),
        (
            json!("non-object-data"),
            "scalar",
            RpcErrorKind::Other(String::new()),
        ),
        (Value::Null, "opaque", RpcErrorKind::Other(String::new())),
    ] {
        let reply = if data.is_null() {
            json!({"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":msg}}).to_string()
        } else {
            json!({"jsonrpc":"2.0","id":2,"error":{"code":-32000,"data":data,"message":msg}})
                .to_string()
        };
        let (res, _) = tokio::join!(
            client.read_labels("t9"),
            once(&listener, move |s| tokio::spawn(async move {
                let (r, mut w) = s.into_split();
                let mut r = BufReader::new(r);
                let r1 = read_req(&mut r).await.unwrap();
                send_line(&mut w, &hello_ok(r1["id"].as_u64().unwrap(), 1)).await;
                let _ = read_req(&mut r).await;
                send_line(&mut w, &reply).await;
            }))
        );
        assert!(
            matches!(res, Err(HerdrError::Rpc { kind, message }) if kind == expected && message == msg)
        );
    }
}
