use std::sync::atomic::{AtomicUsize, Ordering};
use std::{collections::BTreeMap, io, path::PathBuf, time::Duration};

use airport_machine::{
    HerdrClient, HerdrEndpoint, HerdrError, RpcErrorKind, RunTerminal, TerminalState, Timeouts,
    WaitReason,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;

struct TempDir(PathBuf);
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn bind() -> (TempDir, UnixListener, HerdrClient) {
    static N: AtomicUsize = AtomicUsize::new(0);
    let n = N.fetch_add(1, Ordering::Relaxed);
    let dir = PathBuf::from(format!("/tmp/ama-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let sock = dir.join("h.sock");
    let l = UnixListener::bind(&sock).unwrap();
    let c = HerdrClient::new(HerdrEndpoint::from_socket(sock));
    (TempDir(dir), l, c)
}

fn is_invalid<T>(r: Result<T, HerdrError>) -> bool {
    matches!(r, Err(HerdrError::InvalidInput(_)))
}
fn ms(n: u64) -> Duration {
    Duration::from_millis(n)
}

async fn reply(l: &UnixListener, delay_ms: u64, body: &str) -> Value {
    let (stream, _) = l.accept().await.unwrap();
    let (r, mut w) = stream.into_split();
    let (mut r, mut line) = (BufReader::new(r), String::new());
    r.read_line(&mut line).await.unwrap();
    let hi: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(hi["method"], "hello");
    assert_eq!(hi["params"]["generation"], 1);
    let id = &hi["id"];
    let ok = format!(
        r#"{{"jsonrpc":"2.0","id":{id},"result":{{"generation":1,"core":{{"id":"c1","name":"t"}}}}}}"#
    );
    w.write_all(format!("{ok}\n").as_bytes()).await.unwrap();
    line.clear();
    r.read_line(&mut line).await.unwrap();
    let req: Value = serde_json::from_str(&line).unwrap();
    if delay_ms > 0 {
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
    }
    let resp = format!(r#"{{"jsonrpc":"2.0","id":{},{body}}}"#, req["id"]);
    w.write_all(format!("{resp}\n").as_bytes()).await.unwrap();
    req
}

async fn ok(l: &UnixListener, delay_ms: u64, result: &str) -> Value {
    reply(l, delay_ms, &format!(r#""result":{result}"#)).await
}

#[tokio::test]
async fn runs_terminal_with_full_and_minimal_params_and_decodes_terminal() {
    let (_tmp, l, c) = bind();
    let labels = BTreeMap::from([("airport.role".into(), "flight".into())]);
    let full = RunTerminal {
        argv: vec!["/bin/sh".into(), "-c".into(), "sleep 5".into()],
        cwd: Some("/work".into()),
        name: Some("f1".into()),
        labels: labels.clone(),
        parent: Some("t1".into()),
        outlive_parent: true,
        no_notify: true,
        ..Default::default()
    };
    let srv = tokio::spawn(async move {
        let j1 = r#"{"address":"t9","name":"f1","state":"live","labels":{"airport.role":"flight"},"parent":"t1","argv":["/bin/sh","-c","sleep 5"],"cwd":"/work"}"#;
        let j2 = r#"{"address":"t10","state":"live","labels":{},"argv":["prog"],"cwd":"/"}"#;
        (ok(&l, 0, j1).await, ok(&l, 0, j2).await)
    });

    let t = c.run_terminal(&full).await.unwrap();
    assert_eq!(t.address, "t9");
    assert_eq!(t.name.as_deref(), Some("f1"));
    assert_eq!(t.state, TerminalState::Live);
    assert_eq!(t.parent.as_deref(), Some("t1"));
    assert_eq!(
        (t.cwd.as_str(), t.labels, t.argv),
        ("/work", labels, full.argv)
    );

    let min = RunTerminal {
        argv: vec!["prog".into()],
        no_parent: true,
        rm: true,
        ..Default::default()
    };
    assert_eq!(c.run_terminal(&min).await.unwrap().address, "t10");

    let (r1, r2) = srv.await.unwrap();
    assert_eq!(r1["method"], "terminal.run");
    assert_eq!(r2["method"], "terminal.run");
    let exp = r#"{"argv":["/bin/sh","-c","sleep 5"],"cwd":"/work","name":"f1","labels":{"airport.role":"flight"},"parent":"t1","outlive_parent":true,"no_notify":true}"#;
    assert_eq!(r1["params"], serde_json::from_str::<Value>(exp).unwrap());
    assert_eq!(
        r2["params"],
        json!({"argv": ["prog"], "no_parent": true, "rm": true})
    );
}

#[tokio::test]
async fn rejects_invalid_inputs_before_connecting() {
    let ep = HerdrEndpoint::from_socket(PathBuf::from("/tmp/ama-none.sock"));
    let c = HerdrClient::new(ep);
    let mk = |argv: &[&str], parent: Option<&str>, no_parent: bool| RunTerminal {
        argv: argv.iter().map(|s| (*s).into()).collect(),
        parent: parent.map(Into::into),
        no_parent,
        ..Default::default()
    };
    for (case, req) in [
        ("empty argv", RunTerminal::default()),
        ("blank program", mk(&["  "], None, false)),
        ("blank parent", mk(&["prog"], Some("  "), false)),
        ("parent+no_parent", mk(&["prog"], Some("t1"), true)),
    ] {
        assert!(is_invalid(c.run_terminal(&req).await), "{case}");
    }
    for bad in ["", "   "] {
        assert!(is_invalid(c.wait_terminal(bad, ms(1000)).await));
        assert!(is_invalid(c.read_terminal(bad, 0).await));
    }
}

#[tokio::test]
async fn waits_for_exit_and_timeout_and_grants_request_timeout_headroom() {
    let (_tmp, l, c) = bind();
    let c = c.with_timeouts(Timeouts {
        request: ms(100),
        feed_idle: ms(5000),
    });
    let srv = tokio::spawn(async move {
        let j1 = r#"{"terminal":"t1","ended":true,"reason":"exit","exit_code":7,"signal":null,"status":null,"turn":0,"children":[]}"#;
        // 130 ms > max(wait 80 ms, request 100 ms), < wait + request (180 ms).
        let j2 = r#"{"terminal":"t1","ended":false,"reason":"timeout","exit_code":null,"signal":null,"status":"idle","turn":2,"children":[]}"#;
        let (r1, r2) = (ok(&l, 0, j1).await, ok(&l, 130, j2).await);
        let (silent, _) = l.accept().await.unwrap();
        tokio::time::sleep(ms(250)).await;
        drop(silent);
        (r1, r2)
    });

    let w1 = c.wait_terminal("t1", ms(5000)).await.unwrap();
    assert_eq!(
        (w1.terminal.as_str(), w1.ended, w1.exit_code),
        ("t1", true, Some(7))
    );
    assert_eq!(
        (w1.reason, w1.signal, w1.status, w1.turn),
        (WaitReason::Exit, None, None, 0)
    );

    let w2 = c.wait_terminal("t1", ms(80)).await.unwrap();
    assert_eq!(
        (w2.ended, w2.reason, w2.exit_code),
        (false, WaitReason::Timeout, None)
    );
    assert_eq!((w2.status.as_deref(), w2.turn), (Some("idle"), 2));

    let err = c.wait_terminal("t1", ms(40)).await.unwrap_err();
    assert!(matches!(err, HerdrError::Io(e) if e.kind() == io::ErrorKind::TimedOut));

    let (r1, r2) = srv.await.unwrap();
    assert_eq!(r1["method"], "terminal.wait");
    assert_eq!(r1["params"], json!({"terminal": "t1", "timeout": 5.0}));
    assert_eq!(r2["method"], "terminal.wait");
    assert_eq!(r2["params"], json!({"terminal": "t1", "timeout": 0.08}));
    let wr = |s: &str| WaitReason::from(s.to_owned());
    assert_eq!(wr("status"), WaitReason::Status);
    assert_eq!(wr("output"), WaitReason::Output);
    assert_eq!(wr("not_started"), WaitReason::NotStarted);
    assert_eq!(wr("x"), WaitReason::Other("x".into()));
}

#[tokio::test]
async fn reads_terminal_history_and_screen_and_maps_rpc_error_kinds() {
    let (_tmp, l, c) = bind();
    let cases = [
        ("name_taken", RpcErrorKind::NameTaken),
        ("spawn_failed", RpcErrorKind::SpawnFailed),
        ("live", RpcErrorKind::Live),
        ("finished", RpcErrorKind::Finished),
    ];
    let kinds: Vec<&'static str> = cases.iter().map(|(k, _)| *k).collect();
    let srv = tokio::spawn(async move {
        let j1 = r#"{"text":"line1\nline2","complete":true,"how":"history"}"#;
        let j2 = r#"{"text":"prompt>","complete":false,"how":"screen","why":"working"}"#;
        let (r1, r2) = (ok(&l, 0, j1).await, ok(&l, 0, j2).await);
        for k in kinds {
            let e = format!(r#""error":{{"code":-32000,"message":"{k}","data":{{"kind":"{k}"}}}}"#);
            reply(&l, 0, &e).await;
        }
        (r1, r2)
    });

    let o1 = c.read_terminal("t1", 20).await.unwrap();
    assert_eq!((o1.text.as_str(), o1.complete), ("line1\nline2", true));
    assert_eq!((o1.how.as_str(), o1.why), ("history", None));
    let o2 = c.read_terminal("t1", 0).await.unwrap();
    assert_eq!((o2.text.as_str(), o2.complete), ("prompt>", false));
    assert_eq!(
        (o2.how.as_str(), o2.why),
        ("screen", Some("working".into()))
    );

    let run = RunTerminal {
        argv: vec!["prog".into()],
        ..Default::default()
    };
    for (wire, expected) in cases {
        let err = match wire {
            "name_taken" | "spawn_failed" => c.run_terminal(&run).await.unwrap_err(),
            _ => c.read_terminal("t1", 0).await.unwrap_err(),
        };
        let HerdrError::Rpc { kind, .. } = err else {
            panic!("{wire}: {err:?}")
        };
        assert_eq!(kind, expected, "{wire}");
    }
    let (r1, r2) = srv.await.unwrap();
    assert_eq!(r1["method"], "terminal.read");
    assert_eq!(r1["params"], json!({"terminal": "t1", "lines": 20}));
    assert_eq!(r2["params"], json!({"terminal": "t1", "lines": 0}));
}
