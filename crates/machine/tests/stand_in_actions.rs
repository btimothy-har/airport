use std::sync::atomic::{AtomicUsize, Ordering};
use std::{collections::BTreeMap, io, path::PathBuf, time::Duration};

use airport_machine::{
    FinishReason, HerdrClient, HerdrEndpoint, HerdrError, RpcErrorKind, RunTerminal, SendOutcome,
    TerminalState, Timeouts, WaitReason,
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
async fn runs_terminal_with_env_and_omits_empty_env() {
    let (_tmp, l, c) = bind();
    let with_env = RunTerminal {
        argv: vec!["echo".into(), "hi".into()],
        cwd: Some("/tmp/w".into()),
        env: BTreeMap::from([("FOO".into(), "bar".into())]),
        ..Default::default()
    };
    let without_env = RunTerminal {
        argv: vec!["echo".into(), "hi".into()],
        cwd: Some("/tmp/w".into()),
        ..Default::default()
    };
    let srv = tokio::spawn(async move {
        let j1 =
            r#"{"address":"t11","state":"live","labels":{},"argv":["echo","hi"],"cwd":"/tmp/w"}"#;
        let j2 =
            r#"{"address":"t12","state":"live","labels":{},"argv":["echo","hi"],"cwd":"/tmp/w"}"#;
        (ok(&l, 0, j1).await, ok(&l, 0, j2).await)
    });

    assert_eq!(c.run_terminal(&with_env).await.unwrap().address, "t11");
    assert_eq!(c.run_terminal(&without_env).await.unwrap().address, "t12");

    let (r1, r2) = srv.await.unwrap();
    assert_eq!(
        r1["params"],
        json!({"argv": ["echo", "hi"], "cwd": "/tmp/w", "env": {"FOO": "bar"}})
    );
    assert_eq!(
        r2["params"],
        json!({"argv": ["echo", "hi"], "cwd": "/tmp/w"})
    );
}

#[tokio::test]
async fn reads_terminal_output_and_maps_not_found() {
    let (_tmp, l, c) = bind();
    let srv = tokio::spawn(async move {
        let r1 = ok(
            &l,
            0,
            r#"{"text":"Error: schema_violation","complete":true,"how":"history","why":null}"#,
        )
        .await;
        reply(
            &l,
            0,
            r#""error":{"code":-32000,"message":"not_found","data":{"kind":"not_found"}}"#,
        )
        .await;
        r1
    });

    let out = c.read_terminal("t4", 40).await.unwrap();
    assert_eq!(
        out,
        airport_machine::ReadOutcome {
            text: "Error: schema_violation".into(),
            complete: true,
            how: "history".into(),
            why: None,
        }
    );
    assert!(matches!(
        c.read_terminal("t99", 10).await,
        Err(HerdrError::Rpc {
            kind: RpcErrorKind::NotFound,
            ..
        })
    ));

    let r1 = srv.await.unwrap();
    assert_eq!(r1["method"], "terminal.read");
    assert_eq!(r1["params"], json!({"terminal": "t4", "lines": 40}));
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
        assert!(is_invalid(c.send_text(bad, "hi").await));
        assert!(is_invalid(c.kill_terminal(bad).await));
        assert!(is_invalid(c.read_terminal(bad, 10).await));
        assert!(is_invalid(c.remove_terminal(bad).await));
        assert!(is_invalid(c.end_terminal(bad, ms(1000)).await));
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
async fn maps_rpc_error_kinds() {
    let (_tmp, l, c) = bind();
    let cases = [
        ("name_taken", RpcErrorKind::NameTaken),
        ("spawn_failed", RpcErrorKind::SpawnFailed),
        ("live", RpcErrorKind::Live),
        ("finished", RpcErrorKind::Finished),
    ];
    let kinds: Vec<&'static str> = cases.iter().map(|(k, _)| *k).collect();
    let srv = tokio::spawn(async move {
        for k in kinds {
            let e = format!(r#""error":{{"code":-32000,"message":"{k}","data":{{"kind":"{k}"}}}}"#);
            reply(&l, 0, &e).await;
        }
    });

    let run = RunTerminal {
        argv: vec!["prog".into()],
        ..Default::default()
    };
    for (wire, expected) in cases {
        let err = match wire {
            "name_taken" | "spawn_failed" => c.run_terminal(&run).await.unwrap_err(),
            _ => c.kill_terminal("t1").await.unwrap_err(),
        };
        let HerdrError::Rpc { kind, .. } = err else {
            panic!("{wire}: {err:?}")
        };
        assert_eq!(kind, expected, "{wire}");
    }
    srv.await.unwrap();
}

#[tokio::test]
async fn sends_kills_and_removes_terminals_with_errors_and_timeouts() {
    let (_tmp, l, c) = bind();
    let c = c.with_timeouts(Timeouts {
        request: ms(60),
        feed_idle: ms(5000),
    });
    let err_body =
        |k: &str| format!(r#""error":{{"code":-32000,"message":"{k}","data":{{"kind":"{k}"}}}}"#);
    let srv = tokio::spawn(async move {
        let r_send1 = ok(&l, 0, r#"{"turn":3,"status":"idle","started":true}"#).await;
        let r_send2 = ok(&l, 0, r#"{"turn":4}"#).await;
        reply(&l, 0, &err_body("finished")).await;
        reply(&l, 0, &err_body("blocked")).await;
        let r_kill = ok(&l, 0, r#"{"address":"t1","state":"finished","reason":"killed","labels":{},"argv":[],"cwd":"/"}"#).await;
        reply(&l, 0, &err_body("not_found")).await;
        let r_rm = ok(&l, 0, r#"{"removed":"t7"}"#).await;
        reply(&l, 0, &err_body("live")).await;
        reply(&l, 0, &err_body("not_found")).await;
        for _ in 0..3 {
            let (silent, _) = l.accept().await.unwrap();
            tokio::time::sleep(ms(150)).await;
            drop(silent);
        }
        (r_send1, r_send2, r_kill, r_rm)
    });

    assert_eq!(
        c.send_text("t1", "echo hi").await.unwrap(),
        SendOutcome {
            turn: 3,
            status: Some("idle".into()),
            started: Some(true)
        }
    );
    assert_eq!(
        c.send_text("t1", "").await.unwrap(),
        SendOutcome {
            turn: 4,
            status: None,
            started: None
        }
    );
    assert!(matches!(
        c.send_text("t1", "x").await,
        Err(HerdrError::Rpc {
            kind: RpcErrorKind::Finished,
            ..
        })
    ));
    assert!(
        matches!(c.send_text("t1", "x").await, Err(HerdrError::Rpc { kind: RpcErrorKind::Other(ref k), .. }) if k == "blocked")
    );

    let killed = c.kill_terminal("t1").await.unwrap();
    assert_eq!(
        (killed.address.as_str(), killed.state),
        ("t1", TerminalState::Finished)
    );
    assert_eq!(
        killed.end.and_then(|e| e.reason),
        Some(FinishReason::Killed)
    );
    assert!(matches!(
        c.kill_terminal("t9").await,
        Err(HerdrError::Rpc {
            kind: RpcErrorKind::NotFound,
            ..
        })
    ));

    assert_eq!(c.remove_terminal("t1").await.unwrap(), "t7");
    assert!(matches!(
        c.remove_terminal("t1").await,
        Err(HerdrError::Rpc {
            kind: RpcErrorKind::Live,
            ..
        })
    ));
    assert!(matches!(
        c.remove_terminal("t9").await,
        Err(HerdrError::Rpc {
            kind: RpcErrorKind::NotFound,
            ..
        })
    ));

    for res in [
        c.send_text("t1", "x").await.map(|_| ()),
        c.kill_terminal("t1").await.map(|_| ()),
        c.remove_terminal("t1").await.map(|_| ()),
    ] {
        assert!(matches!(res, Err(HerdrError::Io(e)) if e.kind() == io::ErrorKind::TimedOut));
    }

    let (r_send1, r_send2, r_kill, r_rm) = srv.await.unwrap();
    assert_eq!(
        (&r_send1["method"], &r_send1["params"]),
        (
            &json!("terminal.send"),
            &json!({"terminal": "t1", "text": "echo hi"})
        )
    );
    assert_eq!(r_send2["params"], json!({"terminal": "t1", "text": ""}));
    assert_eq!(
        (&r_kill["method"], &r_kill["params"]),
        (&json!("terminal.kill"), &json!({"terminal": "t1"}))
    );
    assert_eq!(
        (&r_rm["method"], &r_rm["params"]),
        (&json!("terminal.rm"), &json!({"terminal": "t1"}))
    );
}

#[tokio::test]
async fn ends_terminal_running_all_steps_ignoring_not_found_and_keeping_first_error() {
    let (_tmp, l, c) = bind();
    let ok_kill = r#""result":{"address":"t1","state":"finished","reason":"killed","labels":{},"argv":[],"cwd":"/"}"#;
    let ok_wait =
        r#""result":{"terminal":"t1","ended":true,"reason":"exit","exit_code":0,"turn":0}"#;
    let wait_to = r#""result":{"terminal":"t1","ended":false,"reason":"timeout","exit_code":null,"status":null,"turn":0}"#;
    let ok_rm = r#""result":{"removed":"t1"}"#;
    let nf = r#""error":{"code":-32000,"message":"nf","data":{"kind":"not_found"}}"#;
    let fin = r#""error":{"code":-32000,"message":"fin","data":{"kind":"finished"}}"#;
    let unavail = r#""error":{"code":-32000,"message":"down","data":{"kind":"unavailable"}}"#;
    let live = r#""error":{"code":-32000,"message":"live","data":{"kind":"live"}}"#;

    let scenarios: Vec<(&str, u64, [&str; 3], Option<RpcErrorKind>)> = vec![
        ("happy path", 5000, [ok_kill, ok_wait, ok_rm], None),
        ("all not_found", 500, [nf, nf, nf], None),
        (
            "wait timeout then rm ok",
            500,
            [ok_kill, wait_to, ok_rm],
            None,
        ),
        (
            "wait timeout then rm live",
            500,
            [ok_kill, wait_to, live],
            Some(RpcErrorKind::Live),
        ),
        (
            "finished error is not ignored",
            500,
            [fin, ok_wait, ok_rm],
            Some(RpcErrorKind::Finished),
        ),
        (
            "kill error keeps first and runs rest",
            500,
            [unavail, ok_wait, live],
            Some(RpcErrorKind::Unavailable),
        ),
        (
            "kill nf then wait error then rm live",
            500,
            [nf, unavail, live],
            Some(RpcErrorKind::Unavailable),
        ),
    ];
    let replies: Vec<[&'static str; 3]> = scenarios.iter().map(|(_, _, r, _)| *r).collect();
    let srv = tokio::spawn(async move {
        let mut seen = Vec::new();
        for [b1, b2, b3] in replies {
            seen.push([
                reply(&l, 0, b1).await,
                reply(&l, 0, b2).await,
                reply(&l, 0, b3).await,
            ]);
        }
        seen
    });

    for (name, wait_ms, _, expected) in &scenarios {
        let res = c.end_terminal("t1", ms(*wait_ms)).await;
        match expected {
            None => assert!(res.is_ok(), "{name}: {res:?}"),
            Some(exp) => assert!(
                matches!(&res, Err(HerdrError::Rpc { kind, .. }) if kind == exp),
                "{name}: expected {exp:?}, got {res:?}"
            ),
        }
    }
    for ((_, wait_ms, _, _), [r1, r2, r3]) in scenarios.iter().zip(srv.await.unwrap()) {
        assert_eq!(r1["method"], "terminal.kill");
        assert_eq!(r1["params"], json!({"terminal": "t1"}));
        assert_eq!(r2["method"], "terminal.wait");
        assert_eq!(
            r2["params"],
            json!({"terminal": "t1", "timeout": (*wait_ms as f64) / 1000.0})
        );
        assert_eq!(r3["method"], "terminal.rm");
        assert_eq!(r3["params"], json!({"terminal": "t1"}));
    }
}
