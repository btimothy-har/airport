use super::{ServerAgentAction as Act, *};
use crate::http::{ClientError, RawResponse, TransportError};
use crate::test_env::env_of;
use std::cell::RefCell;
use std::collections::HashMap;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

type Call = (String, Vec<String>, Vec<(String, String)>);

struct FakeClock(RefCell<usize>);
impl Clock for FakeClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, _: Duration) {
        *self.0.borrow_mut() += 1;
    }
    fn epoch_ms(&self) -> i64 {
        0
    }
}

struct FakeRunner<F>(RefCell<Vec<Call>>, F);
// SAFETY: test-only single-threaded runner; trait requires Send + Sync.
unsafe impl<F: Send + Sync> Sync for FakeRunner<F> {}
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CommandRunner for FakeRunner<F> {
    fn run(&self, p: &str, a: &[&str], opts: RunOptions<'_>) -> CommandOutput {
        let env = opts
            .env
            .iter()
            .map(|(k, v)| ((*k).into(), v.clone()))
            .collect();
        self.0
            .borrow_mut()
            .push((p.into(), a.iter().map(|s| (*s).into()).collect(), env));
        (self.1)(p, a)
    }
}

struct FakeNet(Option<&'static str>, RefCell<Vec<(String, String)>>);
impl Transport for FakeNet {
    fn send(
        &self,
        m: &str,
        u: &str,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        self.1.borrow_mut().push((m.into(), u.into()));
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
        fs::create_dir_all(root.join("airport/bin")).unwrap();
        fs::create_dir_all(root.join("home")).unwrap();
        fs::write(root.join("airport/bin/airport-server"), "#!/bin/sh\n").unwrap();
        Self {
            root,
            clock: FakeClock(RefCell::new(0)),
            net: FakeNet(None, RefCell::new(Vec::new())),
            macos: true,
        }
    }

    fn env(&self, label: &str, extra: &[(&str, &str)]) -> HashMap<String, String> {
        let mut m = HashMap::from([
            (
                SERVER_HOME_ENV.into(),
                self.root.join("srv").display().to_string(),
            ),
            (AGENT_LABEL_ENV.into(), label.into()),
            (
                AGENT_DIR_ENV.into(),
                self.root.join("agents").display().to_string(),
            ),
            (AGENT_LAUNCHCTL_ENV.into(), "/stub/launchctl".into()),
        ]);
        for (k, v) in extra {
            m.insert((*k).into(), (*v).into());
        }
        m
    }

    fn run<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync>(
        &self,
        a: Act,
        env: &dyn Env,
        f: F,
    ) -> (Result<String, AirportError>, Vec<Call>) {
        let (install, home, r) = (
            self.root.join("airport"),
            self.root.join("home"),
            FakeRunner(RefCell::new(Vec::new()), f),
        );
        let ctx = ServerAgentContext {
            install_dir: &install,
            user_home: &home,
            cwd: &self.root,
            env,
            runner: &r,
            transport: &self.net,
            clock: &self.clock,
            is_macos: self.macos,
            uid: 501,
        };
        (server_agent(a, &ctx), r.0.into_inner())
    }

    fn ok<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync>(
        &self,
        a: Act,
        env: &dyn Env,
        f: F,
    ) -> String {
        self.run(a, env, f).0.unwrap()
    }
    fn err<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync>(
        &self,
        a: Act,
        env: &dyn Env,
        f: F,
    ) -> String {
        self.run(a, env, f).0.unwrap_err().message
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
        b.err(Act::Status, &partial, |_, _| panic!("ran"))
            .contains("must all be set together")
    );
    for bad in ["../evil", "-bad", ".bad", "a/b", "a b", "com.a&b"] {
        assert!(
            b.err(Act::Status, &b.env(bad, &[]), |_, _| panic!("ran"))
                .starts_with(&format!("airport server-agent: invalid label {bad}"))
        );
    }
    b.macos = false;
    let ok = b.env("com.ex.a", &[]);
    for a in [Act::On, Act::Off, Act::Restart, Act::Status] {
        assert_eq!(
            b.err(a, &ok, |_, _| panic!("ran")),
            "airport server-agent: only supported on macOS"
        );
    }
}

#[test]
fn defaults_and_server_home_precedence_pass_expected_launchctl_and_env() {
    let b = Box_::new("defaults");
    let (_, c) = b.run(Act::Status, &env_of(&[]), |_, _| out(1, "", ""));
    assert_eq!(c[0].0, "launchctl");
    assert_eq!(
        c[0].1,
        vec!["print", &format!("gui/501/{DEFAULT_AGENT_LABEL}")]
    );
    let pinned = b.root.join("pinned/server.url").display().to_string();
    let xdg = b.root.join("xdg").display().to_string();
    let cases = [
        (env_of(&[]), b.root.join("home/.local/state/airport-server")),
        (
            env_of(&[("XDG_STATE_HOME", &xdg), (SERVER_URL_FILE_ENV, &pinned)]),
            b.root.join("pinned"),
        ),
        (
            env_of(&[(SERVER_HOME_ENV, "./a/../rel-srv")]),
            b.root.join("rel-srv"),
        ),
    ];
    for (env, want) in cases {
        let (_, calls) = b.run(Act::Status, &env, |_, _| out(1, "", ""));
        assert_eq!(
            calls[1].2,
            vec![(SERVER_HOME_ENV.into(), want.display().to_string())]
        );
    }
}

#[test]
fn status_health_probe_down_off_and_restart_check_exact_args() {
    let mut b = Box_::new("life");
    let env = b.env("custom.label", &[]);
    let plist = b.root.join("agents/custom.label.plist");
    fs::create_dir_all(b.root.join("agents")).unwrap();
    fs::write(&plist, "<plist/>").unwrap();

    b.net = FakeNet(
        Some(r#"{"status":"ok","commit":"abcdef1234567890"}"#),
        RefCell::new(Vec::new()),
    );
    let up = |_: &str, a: &[&str]| {
        if a[0] == "status" {
            out(0, "http://127.0.0.1:7420\n", "")
        } else {
            out(0, "", "")
        }
    };
    let s1 = b.ok(Act::Status, &env, up);
    assert!(s1.ends_with("server: up (http://127.0.0.1:7420, build abcdef1)"));
    assert_eq!(
        b.net.1.borrow().as_slice(),
        &[("GET".into(), "http://127.0.0.1:7420/api/v1/health".into())]
    );
    b.net = FakeNet(None, RefCell::new(Vec::new()));
    assert!(
        b.ok(Act::Status, &env, up)
            .ends_with("server: up (http://127.0.0.1:7420)")
    );
    let s_down = b.ok(Act::Status, &env, |_, a| {
        if a[0] == "status" {
            out(1, "", "stopped\n")
        } else {
            out(113, "", "")
        }
    });
    assert!(s_down.ends_with("server: down (stopped)"));
    assert!(
        b.ok(Act::Status, &env, |_, _| out(1, "", ""))
            .ends_with("server: down (not running)")
    );

    let (r_ok, r_calls) = b.run(Act::Restart, &env, |_, _| out(0, "", ""));
    assert_eq!(r_ok.unwrap(), "Server agent restarted: custom.label.");
    assert_eq!(r_calls[0].1, vec!["print", "gui/501/custom.label"]);
    assert_eq!(
        r_calls[1].1,
        vec!["kickstart", "-k", "gui/501/custom.label"]
    );
    let p_err = b.err(Act::Restart, &env, |_, _| {
        out(1, "", "domain unavailable\n")
    });
    assert_eq!(
        p_err,
        "airport server-agent: launchctl print failed: domain unavailable"
    );
    let k_err = b.err(Act::Restart, &env, |_, a| {
        if a[0] == "print" {
            out(0, "", "")
        } else {
            out(1, "", "denied\n")
        }
    });
    assert_eq!(
        k_err,
        "airport server-agent: launchctl kickstart failed: denied"
    );

    for code in [0, 3, 113] {
        fs::write(&plist, "<plist/>").unwrap();
        let (res, calls) = b.run(Act::Off, &env, move |_, _| out(code, "", ""));
        assert_eq!(res.unwrap(), "Server agent off: custom.label.");
        assert_eq!(calls[0].1, vec!["bootout", "gui/501/custom.label"]);
        assert!(!plist.exists());
    }
    assert_eq!(
        b.ok(Act::Off, &env, |_, _| out(113, "", "")),
        "Server agent off: custom.label."
    );
}
