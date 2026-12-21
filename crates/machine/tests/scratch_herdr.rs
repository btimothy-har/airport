use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use airport_machine::{
    EventStream, FinishReason, HerdrClient, HerdrEndpoint, HerdrError, ReconnectPolicy,
    RpcErrorKind, RunTerminal, StatusState, StreamEvent, TerminalState, WaitReason,
};

struct ScratchHerdr {
    root: PathBuf,
    path_env: String,
    session: String,
}

impl ScratchHerdr {
    fn start() -> Option<Self> {
        let path_env = std::env::var("PATH").unwrap_or_default();
        let has_hc = Command::new("hc")
            .env_clear()
            .env("PATH", &path_env)
            .arg("--version")
            .output()
            .is_ok_and(|o| o.status.success());
        if !has_hc {
            if std::env::var("AIRPORT_REQUIRE_HERDR").as_deref() == Ok("1") {
                panic!("AIRPORT_REQUIRE_HERDR=1 but `hc` is not on PATH");
            }
            eprintln!("skipping scratch herdr-core test: `hc` is not on PATH");
            return None;
        }
        static N: AtomicUsize = AtomicUsize::new(0);
        let root = PathBuf::from(format!(
            "/tmp/amh-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        for sub in ["home", "tmp", "state", "config", "data", "run", "cache"] {
            std::fs::create_dir_all(root.join(sub)).unwrap();
        }
        let s = Self {
            root,
            path_env,
            session: "amtest".into(),
        };
        let out = s.hc(&["server", "start"]);
        assert!(out.status.success(), "hc server start failed: {out:?}");
        Some(s)
    }

    fn hc(&self, args: &[&str]) -> Output {
        Command::new("hc")
            .env_clear()
            .env("PATH", &self.path_env)
            .env("HOME", self.root.join("home"))
            .env("SHELL", "/bin/sh")
            .env("TMPDIR", self.root.join("tmp"))
            .env("HC_SESSION", &self.session)
            .env("XDG_STATE_HOME", self.root.join("state"))
            .env("XDG_CONFIG_HOME", self.root.join("config"))
            .env("XDG_DATA_HOME", self.root.join("data"))
            .env("XDG_RUNTIME_DIR", self.root.join("run"))
            .env("XDG_CACHE_HOME", self.root.join("cache"))
            .args(args)
            .output()
            .unwrap()
    }

    fn socket_path(&self) -> PathBuf {
        self.root
            .join("run/herdr-core")
            .join(format!("{}.sock", self.session))
    }
}

impl Drop for ScratchHerdr {
    fn drop(&mut self) {
        let _ = self.hc(&["server", "stop"]);
        std::thread::sleep(Duration::from_millis(200));
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

async fn wait_for(
    stream: &mut EventStream,
    allow_reconnect: bool,
    mut pred: impl FnMut(&StreamEvent) -> bool,
) -> StreamEvent {
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream.next().await {
            if pred(&ev) {
                return ev;
            }
            if !allow_reconnect
                && matches!(
                    ev,
                    StreamEvent::Disconnected
                        | StreamEvent::Reconnected(_)
                        | StreamEvent::Missed(_)
                )
            {
                panic!("unexpected disconnect, reconnect, or missed event before restart: {ev:?}");
            }
        }
        panic!("stream closed before expected event");
    })
    .await
    .expect("timed out waiting for scratch Herdr event")
}

#[tokio::test]
async fn connects_streams_labels_status_and_reconnects_against_real_scratch_herdr_core() {
    let Some(scratch) = ScratchHerdr::start() else {
        return;
    };
    let client = HerdrClient::new(HerdrEndpoint::from_socket(scratch.socket_path()))
        .with_reconnect_policy(ReconnectPolicy {
            initial_delay: Duration::from_millis(50),
            max_delay: Duration::from_millis(300),
            multiplier: 2,
        });
    let mut stream = client.subscribe();

    let StreamEvent::Connected(snap) = wait_for(&mut stream, false, |e| {
        matches!(e, StreamEvent::Connected(_))
    })
    .await
    else {
        unreachable!()
    };
    let core_id = snap.core.id;
    assert!(!core_id.is_empty());

    assert!(
        scratch
            .hc(&[
                "run",
                "--bg",
                "--name",
                "probe",
                "--",
                "/bin/sh",
                "-c",
                "printf '\\033]7501;app=omp:state=done\\007'; sleep 0.5; exit 42",
            ])
            .status
            .success()
    );

    let StreamEvent::TerminalStarted(term) = wait_for(
        &mut stream,
        false,
        |e| matches!(e, StreamEvent::TerminalStarted(t) if t.name.as_deref() == Some("probe")),
    )
    .await
    else {
        unreachable!()
    };
    let addr = term.address;
    assert_eq!(term.state, TerminalState::Live);

    assert_eq!(
        client
            .set_labels(&addr, [("airport.role", "flight"), ("temp", "drop")])
            .await
            .unwrap(),
        BTreeMap::from([
            ("airport.role".into(), "flight".into()),
            ("temp".into(), "drop".into()),
        ])
    );
    let after_rm = client.set_labels(&addr, [("temp", "")]).await.unwrap();
    assert_eq!(
        after_rm,
        BTreeMap::from([("airport.role".into(), "flight".into())])
    );
    assert_eq!(client.read_labels(&addr).await.unwrap(), after_rm);

    let (mut saw_status, mut saw_labels, mut saw_fg) = (false, false, false);
    wait_for(&mut stream, false, |e| {
        match e {
            StreamEvent::StatusChanged {
                terminal,
                status: Some(st),
                status_ms: Some(_),
            } if terminal == &addr
                && st.app.as_deref() == Some("omp")
                && st.state == StatusState::Done =>
            {
                saw_status = true;
            }
            StreamEvent::LabelsChanged { terminal, labels }
                if terminal == &addr && labels == &after_rm =>
            {
                saw_labels = true;
            }
            StreamEvent::ForegroundChanged {
                terminal,
                foreground,
            } if terminal == &addr && !foreground.name.is_empty() => {
                saw_fg = true;
            }
            StreamEvent::TerminalEnded { terminal, end }
                if terminal == &addr
                    && end.reason == Some(FinishReason::Exited)
                    && end.exit_code == Some(42) =>
            {
                return true;
            }
            _ => {}
        }
        false
    })
    .await;
    assert!(
        saw_status && saw_labels && saw_fg,
        "saw_status={saw_status} saw_labels={saw_labels} saw_fg={saw_fg}"
    );

    assert!(scratch.hc(&["server", "restart"]).status.success());
    wait_for(&mut stream, true, |e| {
        matches!(e, StreamEvent::Reconnected(s) if s.core.id == core_id && s.terminals.iter().any(|t| {
            t.address == addr
                && t.state == TerminalState::Finished
                && t.labels.get("airport.role").map(String::as_str) == Some("flight")
                && t.end.as_ref().is_some_and(|end| end.reason == Some(FinishReason::Exited) && end.exit_code == Some(42))
        }))
    })
    .await;
}

#[tokio::test]
async fn runs_waits_and_reads_terminals_against_real_scratch_herdr_core() {
    let Some(scratch) = ScratchHerdr::start() else {
        return;
    };
    let c = HerdrClient::new(HerdrEndpoint::from_socket(scratch.socket_path()));
    let cwd = scratch.root.join("tmp").to_string_lossy().into_owned();
    let sh = |name: &str, cmd: &str, labels| RunTerminal {
        argv: vec!["/bin/sh".into(), "-c".into(), cmd.into()],
        cwd: Some(cwd.clone()),
        name: Some(name.into()),
        labels,
        outlive_parent: true,
        no_notify: true,
        ..Default::default()
    };
    let labels = BTreeMap::from([("airport.role".into(), "flight".into())]);
    let r1 = sh("action-exit", "echo line1; echo line2; exit 7", labels);
    let t1 = c.run_terminal(&r1).await.unwrap();
    assert_eq!(t1.labels.get("airport.role").unwrap(), "flight");
    let w1 = c
        .wait_terminal(&t1.address, Duration::from_secs(5))
        .await
        .unwrap();
    assert!(w1.ended && w1.reason == WaitReason::Exit && w1.exit_code == Some(7));
    let r = c.read_terminal(&t1.address, 20).await.unwrap();
    assert!(
        r.complete && r.how == "history" && r.text.contains("line1") && r.text.contains("line2")
    );

    let r2 = sh("action-live", "sleep 30", BTreeMap::new());
    let t2 = c.run_terminal(&r2).await.unwrap();
    let w2 = c
        .wait_terminal(&t2.address, Duration::from_millis(200))
        .await
        .unwrap();
    assert!(!w2.ended && w2.reason == WaitReason::Timeout);
}

#[tokio::test]
async fn sends_kills_removes_and_ends_terminals_against_real_scratch_herdr_core() {
    let Some(scratch) = ScratchHerdr::start() else {
        return;
    };
    let c = HerdrClient::new(HerdrEndpoint::from_socket(scratch.socket_path()));
    let cwd = scratch.root.join("tmp").to_string_lossy().into_owned();
    let sh = |name: &str, cmd: &str| RunTerminal {
        argv: vec!["/bin/sh".into(), "-c".into(), cmd.into()],
        cwd: Some(cwd.clone()),
        name: Some(name.into()),
        outlive_parent: true,
        no_notify: true,
        ..Default::default()
    };

    let t1 = c.run_terminal(&sh("action-send", "cat")).await.unwrap();
    let sent = c.send_text(&t1.address, "hello-rpc").await.unwrap();
    assert_eq!(sent.turn, 0);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if c.read_terminal(&t1.address, 0)
                .await
                .unwrap()
                .text
                .contains("hello-rpc")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("timed out waiting for sent text");
    assert!(matches!(
        c.remove_terminal(&t1.address).await,
        Err(HerdrError::Rpc {
            kind: RpcErrorKind::Live,
            ..
        })
    ));
    let killed = c.kill_terminal(&t1.address).await.unwrap();
    assert_eq!(killed.state, TerminalState::Finished);
    let w = c
        .wait_terminal(&t1.address, Duration::from_secs(5))
        .await
        .unwrap();
    assert!(w.ended && w.reason == WaitReason::Exit);
    assert_eq!(c.remove_terminal(&t1.address).await.unwrap(), t1.address);

    let t2 = c.run_terminal(&sh("action-end", "sleep 30")).await.unwrap();
    c.end_terminal(&t2.address, Duration::from_secs(5))
        .await
        .unwrap();
    c.end_terminal(&t2.address, Duration::from_secs(5))
        .await
        .unwrap();
}
