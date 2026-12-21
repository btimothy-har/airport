use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use airport_machine::{
    CoreInfo, EventStream, FinishReason, Foreground, HerdrClient, HerdrEndpoint, StatusState,
    StreamEvent, Terminal, TerminalEnd, TerminalState, TerminalStatus,
};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};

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
