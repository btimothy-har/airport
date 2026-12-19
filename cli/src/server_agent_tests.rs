use super::*;
use crate::http::{ClientError, RawResponse, TransportError};
use crate::test_env::env_of;
use std::cell::RefCell;
use std::collections::HashMap;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

struct FakeClock(RefCell<usize>);
impl Clock for FakeClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, _: Duration) {
        *self.0.borrow_mut() += 1;
    }
}

struct FakeRunner<F>(F);
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CommandRunner for FakeRunner<F> {
    fn run(&self, p: &str, a: &[&str], _: RunOptions<'_>) -> CommandOutput {
        (self.0)(p, a)
    }
}

struct FakeNet(Option<&'static str>);
impl Transport for FakeNet {
    fn send(&self, _: &str, _: &str, _: Option<&str>) -> Result<RawResponse, TransportError> {
        match self.0 {
            Some(body) => Ok(RawResponse {
                status: 200,
                reason: "OK".into(),
                body: body.into(),
            }),
            None => Err(TransportError::Fatal(ClientError::new(0, "net", "down"))),
        }
    }
}

struct Box_ {
    root: PathBuf,
    install: PathBuf,
    home: PathBuf,
    srv: PathBuf,
    agents: PathBuf,
    clock: FakeClock,
    net: FakeNet,
    macos: bool,
}

impl Box_ {
    fn new(tag: &str) -> Self {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("ap-sa-{tag}-{}-{n}", std::process::id()));
        let (install, home) = (root.join("airport"), root.join("home"));
        fs::create_dir_all(install.join("bin")).unwrap();
        fs::create_dir_all(&home).unwrap();
        fs::write(install.join("bin/airport-server"), "#!/bin/sh\n").unwrap();
        Self {
            srv: root.join("srv"),
            agents: root.join("agents"),
            root,
            install,
            home,
            clock: FakeClock(RefCell::new(0)),
            net: FakeNet(None),
            macos: true,
        }
    }

    fn env(&self, label: &str, extra: &[(&str, &str)]) -> HashMap<String, String> {
        let mut m = HashMap::from([
            (SERVER_HOME_ENV.into(), self.srv.display().to_string()),
            (AGENT_LABEL_ENV.into(), label.into()),
            (AGENT_DIR_ENV.into(), self.agents.display().to_string()),
            (AGENT_LAUNCHCTL_ENV.into(), "/stub/launchctl".into()),
        ]);
        for (k, v) in extra {
            m.insert((*k).into(), (*v).into());
        }
        m
    }

    fn run<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync>(
        &self,
        a: ServerAgentAction,
        env: &dyn Env,
        f: F,
    ) -> Result<String, AirportError> {
        let r = FakeRunner(f);
        let ctx = ServerAgentContext {
            install_dir: &self.install,
            user_home: &self.home,
            cwd: &self.root,
            env,
            runner: &r,
            transport: &self.net,
            clock: &self.clock,
            is_macos: self.macos,
            uid: 501,
        };
        server_agent(a, &ctx)
    }
}

impl Drop for Box_ {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn out(code: i32, stdout: &str, stderr: &str) -> CommandOutput {
    CommandOutput {
        code,
        stdout: stdout.into(),
        stderr: stderr.into(),
    }
}

#[test]
fn refuses_bad_overrides_labels_and_non_macos_before_running() {
    let mut b = Box_::new("refuse");
    let partial = env_of(&[(AGENT_LABEL_ENV, "com.ex.only")]);
    assert!(
        b.run(ServerAgentAction::Status, &partial, |_, _| panic!("ran"))
            .unwrap_err()
            .message
            .contains("must all be set together")
    );
    for bad in ["../evil", "-bad", ".bad", "a/b", "a b", "com.a&b"] {
        let msg = b
            .run(ServerAgentAction::Status, &b.env(bad, &[]), |_, _| {
                panic!("ran")
            })
            .unwrap_err()
            .message;
        assert!(msg.starts_with(&format!("airport server-agent: invalid label {bad}")));
    }
    b.macos = false;
    let ok = b.env("com.ex.a", &[]);
    for a in [
        ServerAgentAction::Off,
        ServerAgentAction::Restart,
        ServerAgentAction::Status,
    ] {
        assert_eq!(
            b.run(a, &ok, |_, _| panic!("ran")).unwrap_err().message,
            "airport server-agent: only supported on macOS"
        );
    }
}

#[test]
fn status_health_probe_off_exit_codes_and_restart_errors() {
    let mut b = Box_::new("life");
    let env = b.env("custom.label", &[]);
    let plist = b.agents.join("custom.label.plist");
    fs::create_dir_all(&b.agents).unwrap();
    fs::write(&plist, "<plist/>").unwrap();

    b.net = FakeNet(Some(r#"{"status":"ok","commit":"abcdef1234567890"}"#));
    let up = |_: &str, a: &[&str]| {
        if a[0] == "status" {
            out(0, "http://127.0.0.1:7420\n", "")
        } else {
            out(0, "", "")
        }
    };
    assert!(
        b.run(ServerAgentAction::Status, &env, up)
            .unwrap()
            .ends_with("server: up (http://127.0.0.1:7420, build abcdef1)")
    );
    b.net = FakeNet(None);
    assert!(
        b.run(ServerAgentAction::Status, &env, up)
            .unwrap()
            .ends_with("server: up (http://127.0.0.1:7420)")
    );

    assert_eq!(
        b.run(ServerAgentAction::Restart, &env, |_, _| out(
            1,
            "",
            "domain unavailable\n"
        ))
        .unwrap_err()
        .message,
        "airport server-agent: launchctl print failed: domain unavailable"
    );
    assert_eq!(
        b.run(
            ServerAgentAction::Restart,
            &env,
            |_, a| if a[0] == "print" {
                out(0, "", "")
            } else {
                out(1, "", "denied\n")
            }
        )
        .unwrap_err()
        .message,
        "airport server-agent: launchctl kickstart failed: denied"
    );

    for code in [0, 3, 113] {
        fs::write(&plist, "<plist/>").unwrap();
        assert_eq!(
            b.run(ServerAgentAction::Off, &env, move |_, _| out(code, "", ""))
                .unwrap(),
            "Server agent off: custom.label."
        );
        assert!(!plist.exists());
    }
}

#[test]
fn plist_escapes_xml_and_sorts_env_keys() {
    let env = BTreeMap::from([
        ("AIRPORT_SERVER_MANAGED".into(), "1".into()),
        ("AIRPORT_BIND".into(), "127.0.0.1:0".into()),
        ("AIRPORT_RESTART_INTERVAL_SECS".into(), "3600".into()),
    ]);
    let xml = render_agent_plist(
        "com.ex.a",
        Path::new("/a&<b>/bin"),
        Path::new("/srv'\"x"),
        &env,
    );
    assert!(xml.contains("<string>/a&amp;&lt;b&gt;/bin</string>"));
    assert!(xml.contains("<string>/srv&apos;&quot;x/server.log</string>"));
    assert!(xml.contains("<key>AIRPORT_BIND</key>\n\t\t<string>127.0.0.1:0</string>\n\t\t<key>AIRPORT_RESTART_INTERVAL_SECS</key>"));
}

#[test]
fn on_refuses_bad_intervals_external_server_bootout_timeout_and_bootstrap_failure() {
    let b = Box_::new("on-err");
    for bad in ["-1", "abc", "1.5", "+5", "18446744073709551616"] {
        let env = b.env("com.ex.a", &[(SERVER_RESTART_INTERVAL_ENV, bad)]);
        let msg = b
            .run(ServerAgentAction::On, &env, |_, _| panic!("ran"))
            .unwrap_err()
            .message;
        assert!(msg.contains(&format!("invalid {SERVER_RESTART_INTERVAL_ENV} {bad}")));
    }

    let env = b.env("com.ex.a", &[]);
    let plist = b.agents.join("com.ex.a.plist");
    let ext = b
        .run(ServerAgentAction::On, &env, |_, a| {
            if a[0] == "print" {
                out(113, "", "")
            } else {
                out(0, "http://127.0.0.1:7420\n", "")
            }
        })
        .unwrap_err()
        .message;
    assert!(ext.contains("outside launchd: stop it first") && !b.agents.exists());

    let stuck = b
        .run(ServerAgentAction::On, &env, |_, a| {
            if a[0] == "bootout" {
                out(1, "", "busy")
            } else {
                out(0, "", "")
            }
        })
        .unwrap_err()
        .message;
    assert!(
        stuck.contains("did not unload after bootout (busy)")
            && *b.clock.0.borrow() == BOOTOUT_WAIT_ATTEMPTS
    );

    let fail = b
        .run(ServerAgentAction::On, &env, |_, a| match a[0] {
            "print" | "status" => out(1, "", ""),
            "bootstrap" => out(5, "", "bootstrap refused"),
            _ => out(0, "", ""),
        })
        .unwrap_err()
        .message;
    assert!(fail.contains("launchctl bootstrap failed (bootstrap refused)") && plist.exists());
}
