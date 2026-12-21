use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use airport_machine::{
    CoreInfo, EventStream, FinishReason, Foreground, HerdrClient, HerdrEndpoint, HerdrError,
    ReconnectPolicy, RpcErrorKind, Snapshot, StreamEvent, Terminal, TerminalEnd, TerminalState,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{UnixListener, UnixStream};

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
    let _ = w.flush().await;
}

fn hello_ok(id: u64, generation: u32) -> String {
    format!(
        r#"{{"jsonrpc":"2.0","id":{id},"result":{{"generation":{generation},"version":"0.1.23","core":{{"id":"c1","name":"host"}},"framed":false,"methods":[],"features":[]}}}}"#
    )
}

fn term_raw(addr: &str, state: &str, labels: &str) -> String {
    format!(
        r#"{{"address":"{addr}","name":"n-{addr}","state":"{state}","labels":{labels},"parent":"t0","foreground":{{"pid":12,"name":"sh","argv":["sh"],"cwd":"/w"}},"pid":10,"argv":["/bin/sh"],"cwd":"/w","keep":false}}"#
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
    let id2 = r2["id"].as_u64().unwrap();
    send_line(&mut w, &format!(r#"{{"jsonrpc":"2.0","id":{id2},"result":{{"channel":null,"seq":{seq},"terminals":{terms_json}}}}}"#)).await;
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
    for (label, s, rt, st, home, exp) in [
        (
            "runtime dir wins",
            Some("dev"),
            Some("/run/u"),
            Some("/st"),
            Some("/h"),
            Some(Path::new("/run/u/herdr-core/dev.sock")),
        ),
        (
            "state home fallback",
            None,
            None,
            Some("/st"),
            Some("/h"),
            Some(Path::new("/st/herdr-core/default/default.sock")),
        ),
        (
            "home fallback ignores empties",
            Some(""),
            Some(""),
            Some(""),
            Some("/h"),
            Some(Path::new("/h/.local/state/herdr-core/default/default.sock")),
        ),
        ("all missing", None, None, None, None, None),
    ] {
        let got = HerdrEndpoint::resolve_from_vars(s, rt, st, home);
        match exp {
            Some(p) => assert_eq!(got.expect(label).socket_path(), p, "{label}"),
            None => assert!(matches!(got, Err(HerdrError::MissingSocketPath)), "{label}"),
        }
    }
}

#[tokio::test]
async fn delivers_initial_picture_and_typed_events_in_order_while_skipping_unmapped_notifications()
{
    let tmp = TempDir::new("events");
    let sock = tmp.path("h.sock");
    let listener = UnixListener::bind(&sock).unwrap();

    let server = tokio::spawn(async move {
        let init = format!("[{}]", term_raw("t1", "live", r#"{"a":"1"}"#));
        let (mut r, mut w) = accept_sub(&listener, 4, &init).await;
        for note in [
            ev_raw(5, "t2", "created", &term_raw("t2", "live", "{}")),
            ev_raw(
                6,
                "t2",
                "finished",
                r#"{"reason":"exited","exit_code":42,"signal":null,"finished_ms":1000}"#,
            ),
            ev_raw(
                7,
                "t3",
                "lost",
                r#"{"reason":"signaled","exit_code":null,"signal":9,"finished_ms":null}"#,
            ),
            ev_raw(
                8,
                "t3",
                "restarted",
                &term_raw("t3", "live", r#"{"kept":"1"}"#),
            ),
            ev_raw(
                9,
                "t1",
                "foreground",
                r#"{"pid":55,"name":"vim","argv":["vim","a.rs"],"cwd":"/w"}"#,
            ),
            r#"{"jsonrpc":"2.0","method":"heartbeat","params":{}}"#.to_string(),
            ev_raw(10, "t1", "status", r#"{"state":"working"}"#),
            ev_raw(11, "t1", "labels", r#"{"labels":{"k":"v"}}"#),
            ev_raw(
                12,
                "t4",
                "finished",
                r#"{"reason":"future_reason","exit_code":null,"signal":null,"finished_ms":2000}"#,
            ),
        ] {
            send_line(&mut w, &note).await;
        }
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
            pid: 12,
            name: "sh".into(),
            argv: vec!["sh".into()],
            cwd: "/w".into(),
        }),
        pid: Some(10),
        argv: vec!["/bin/sh".into()],
        cwd: "/w".into(),
        keep: false,
        end: None,
    };
    assert_eq!(
        next_ev(&mut stream).await,
        StreamEvent::Connected(Snapshot {
            core: CoreInfo {
                id: "c1".into(),
                name: "host".into()
            },
            seq: 4,
            terminals: vec![expected_t1]
        })
    );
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
            }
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
            }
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
                pid: 55,
                name: "vim".into(),
                argv: vec!["vim".into(), "a.rs".into()],
                cwd: "/w".into()
            }
        }
    );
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
            }
        }
    );
    drop(stream);
    let _ = server.await;
}

#[tokio::test]
async fn missed_snapshot_replaces_picture_and_drops_stale_sequence_events() {
    let tmp = TempDir::new("missed");
    let sock = tmp.path("h.sock");
    let listener = UnixListener::bind(&sock).unwrap();

    let server = tokio::spawn(async move {
        let (mut r, mut w) = accept_sub(&listener, 10, "[]").await;
        let t1 = term_raw("t1", "live", r#"{"fresh":"1"}"#);
        send_line(
            &mut w,
            &format!(
                r#"{{"jsonrpc":"2.0","method":"missed","params":{{"seq":20,"terminals":[{t1}]}}}}"#
            ),
        )
        .await;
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
        let _ = read_req(&mut r).await;
    });

    let mut stream = HerdrClient::new(HerdrEndpoint::from_socket(&sock)).subscribe();
    assert!(matches!(next_ev(&mut stream).await, StreamEvent::Connected(s) if s.seq == 10));
    assert!(
        matches!(next_ev(&mut stream).await, StreamEvent::Missed(s) if s.seq == 20 && s.terminals.len() == 1)
    );
    assert_eq!(
        next_ev(&mut stream).await,
        StreamEvent::LabelsChanged {
            terminal: "t1".into(),
            labels: BTreeMap::from([("ok".into(), "21".into())])
        }
    );
    drop(stream);
    let _ = server.await;
}

#[tokio::test]
async fn reconnects_with_bounded_backoff_and_resets_sequence_after_disconnect() {
    let tmp = TempDir::new("reconn");
    let sock = tmp.path("h.sock");
    let listener = UnixListener::bind(&sock).unwrap();

    let server = tokio::spawn(async move {
        let mut ts = Vec::new();
        drop(accept_sub(&listener, 21, "[]").await);
        ts.push(Instant::now());
        // Three rejected attempts: capped waits are 20, 40, 50, 50ms (uncapped would reach 160ms).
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
    let (d1, d2, d3, d4, d5) = (
        ts[1] - ts[0],
        ts[2] - ts[1],
        ts[3] - ts[2],
        ts[4] - ts[3],
        ts[6] - ts[5],
    );
    assert!(
        d1 >= Duration::from_millis(15)
            && d2 >= Duration::from_millis(30)
            && d3 >= Duration::from_millis(40)
            && d3 < Duration::from_millis(75)
            && d4 >= Duration::from_millis(40)
            && d4 < Duration::from_millis(100)
            && d5 < Duration::from_millis(40),
        "d1={d1:?} d2={d2:?} d3={d3:?} d4={d4:?} d5={d5:?}"
    );

    // Clamping: initial_delay > max_delay is clamped to max_delay and multiplier 0 behaves as 1.
    let clamp_sock = tmp.path("clamp.sock");
    let clamp_listener = UnixListener::bind(&clamp_sock).unwrap();
    let clamp_srv = tokio::spawn(async move {
        drop(accept_sub(&clamp_listener, 0, "[]").await);
        let dropped_at = Instant::now();
        let (mut r, _w) = accept_sub(&clamp_listener, 0, "[]").await;
        let reconnected_at = Instant::now();
        let _ = read_req(&mut r).await;
        reconnected_at - dropped_at
    });
    let mut clamp_stream = HerdrClient::new(HerdrEndpoint::from_socket(&clamp_sock))
        .with_reconnect_policy(ReconnectPolicy {
            initial_delay: Duration::from_millis(200),
            max_delay: Duration::from_millis(25),
            multiplier: 0,
        })
        .subscribe();
    assert!(matches!(
        next_ev(&mut clamp_stream).await,
        StreamEvent::Connected(_)
    ));
    assert!(matches!(
        next_ev(&mut clamp_stream).await,
        StreamEvent::Reconnected(_)
    ));
    drop(clamp_stream);
    let clamp_wait = clamp_srv.await.unwrap();
    assert!(
        clamp_wait < Duration::from_millis(100),
        "expected initial_delay clamped to max_delay (25ms), got {clamp_wait:?}"
    );
}

#[tokio::test]
async fn waits_with_backoff_until_socket_appears_and_stops_when_stream_dropped() {
    let tmp = TempDir::new("delay");
    let sock = tmp.path("h.sock");
    let accepts = Arc::new(AtomicUsize::new(0));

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
        while let Ok((s, _)) = listener.accept().await {
            accepts_bg.fetch_add(1, Ordering::SeqCst);
            let (r, mut w) = s.into_split();
            let mut r = BufReader::new(r);
            if let Some(r1) = read_req(&mut r).await {
                send_line(&mut w, &hello_ok(r1["id"].as_u64().unwrap(), 1)).await;
                if let Some(r2) = read_req(&mut r).await {
                    let id2 = r2["id"].as_u64().unwrap();
                    send_line(&mut w, &format!(r#"{{"jsonrpc":"2.0","id":{id2},"result":{{"channel":null,"seq":0,"terminals":[]}}}}"#)).await;
                }
            }
        }
    });

    assert!(matches!(
        next_ev(&mut stream).await,
        StreamEvent::Connected(_)
    ));
    drop(stream);
    tokio::time::sleep(Duration::from_millis(20)).await;
    let after = accepts.load(Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(accepts.load(Ordering::SeqCst), after);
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
                    send_line(&mut w, &format!(r#"{{"jsonrpc":"2.0","id":{id2},"result":{{"channel":null,"seq":0,"terminals":[]}}}}"#)).await;
                    tokio::spawn(async move {
                        let _ = read_req(&mut r).await;
                        drop(w);
                    });
                }
                "terminal.get" => {
                    let t = term_raw("t1", "live", &json!(labels).to_string());
                    send_line(
                        &mut w,
                        &format!(r#"{{"jsonrpc":"2.0","id":{id2},"result":{t}}}"#),
                    )
                    .await;
                }
                "terminal.label" => {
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

    for (wire_kind, msg, expected) in [
        (
            Some("not_found"),
            "no terminal \"t9\"",
            RpcErrorKind::NotFound,
        ),
        (
            Some("invalid_params"),
            "bad params",
            RpcErrorKind::InvalidParams,
        ),
        (
            Some("unsupported_generation"),
            "old gen",
            RpcErrorKind::UnsupportedGeneration,
        ),
        (
            Some("machine_unknown"),
            "no box",
            RpcErrorKind::MachineUnknown,
        ),
        (Some("unavailable"), "busy", RpcErrorKind::Unavailable),
        (
            Some("rate_limited"),
            "slow",
            RpcErrorKind::Other("rate_limited".into()),
        ),
        (None, "opaque", RpcErrorKind::Other(String::new())),
    ] {
        let reply = match wire_kind {
            Some(k) => json!({"jsonrpc":"2.0","id":2,"error":{"code":-32000,"data":{"kind":k},"message":msg}}).to_string(),
            None => json!({"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":msg}}).to_string(),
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
