use super::{ServerAgentAction as Act, *};
use crate::http::{ClientError, RawResponse, TransportError};
use airport_machine::env_of;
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
            (
                "XDG_CONFIG_HOME".into(),
                self.root.join("cfg").display().to_string(),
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
        Some(r#"{"status":"ok","commit":"abcdef1234567890","api_version":1}"#),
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
    assert!(
        s1.contains("up") && s1.contains("http://127.0.0.1:7420") && s1.contains("abcdef1"),
        "got: {s1}"
    );
    assert_eq!(
        b.net.1.borrow().as_slice(),
        &[("GET".into(), "http://127.0.0.1:7420/api/v1/health".into())]
    );
    b.net = FakeNet(None, RefCell::new(Vec::new()));
    let s2 = b.ok(Act::Status, &env, up);
    assert!(
        s2.contains("up") && s2.contains("http://127.0.0.1:7420") && !s2.contains("abcdef1"),
        "got: {s2}"
    );
    let s_down = b.ok(Act::Status, &env, |_, a| {
        if a[0] == "status" {
            out(1, "", "stopped\n")
        } else {
            out(113, "", "")
        }
    });
    assert!(
        s_down.contains("down") && s_down.contains("stopped"),
        "got: {s_down}"
    );
    let s_not_running = b.ok(Act::Status, &env, |_, _| out(1, "", ""));
    assert!(
        s_not_running.contains("down") && s_not_running.contains("not running"),
        "got: {s_not_running}"
    );

    let (r_ok, r_calls) = b.run(Act::Restart, &env, |_, _| out(0, "", ""));
    assert!(r_ok.unwrap().contains("custom.label"));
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
        assert!(res.unwrap().contains("custom.label"));
        assert_eq!(calls[0].1, vec!["bootout", "gui/501/custom.label"]);
        assert!(!plist.exists());
    }
    assert!(
        b.ok(Act::Off, &env, |_, _| out(113, "", ""))
            .contains("custom.label")
    );
}

#[test]
fn on_writes_full_escaped_plist_forwards_valid_intervals_and_reloads() {
    let b = Box_::new("on-ok");
    let srv = b.root.join("srv&<home>");
    let plist = b.root.join("agents/com.ex.a.plist");
    let mut env = b.env(
        "com.ex.a",
        &[
            ("AIRPORT_BIND", "127.0.0.1:7421"),
            (SERVER_RESTART_INTERVAL_ENV, " 3600 "),
        ],
    );
    env.insert(SERVER_HOME_ENV.into(), srv.display().to_string());

    let (res, calls) = b.run(Act::On, &env, |_, a| match a[0] {
        "print" => out(113, "", ""),
        "status" => out(1, "", "not running\n"),
        _ => out(0, "", ""),
    });
    let on_out = res.unwrap();
    assert!(on_out.contains("com.ex.a") && on_out.contains(&plist.display().to_string()));
    assert_eq!(calls[0].1, vec!["print", "gui/501/com.ex.a"]);
    assert_eq!(
        calls[1].2,
        vec![(SERVER_HOME_ENV.into(), srv.display().to_string())]
    );
    assert_eq!(
        calls[2].1,
        vec!["bootstrap", "gui/501", &plist.display().to_string()]
    );
    let xml = fs::read_to_string(&plist).unwrap();
    let escaped = format!("{}/srv&amp;&lt;home&gt;", b.root.display());
    let bin = b
        .root
        .join("airport/bin/airport-server")
        .display()
        .to_string();
    assert!(!xml.contains("srv&<home>"));
    let compact: String = xml.lines().map(str::trim).collect();
    for expected in [
        "<key>Label</key><string>com.ex.a</string>".to_string(),
        format!(
            "<key>ProgramArguments</key><array><string>{bin}</string><string>serve</string></array>"
        ),
        "<key>AIRPORT_BIND</key><string>127.0.0.1:7421</string>".to_string(),
        "<key>AIRPORT_RESTART_INTERVAL_SECS</key><string>3600</string>".to_string(),
        format!("<key>AIRPORT_SERVER_HOME</key><string>{escaped}</string>"),
        "<key>AIRPORT_SERVER_MANAGED</key><string>1</string>".to_string(),
        "<key>RunAtLoad</key><true/>".to_string(),
        "<key>KeepAlive</key><true/>".to_string(),
        format!("<key>StandardOutPath</key><string>{escaped}/server.log</string>"),
        format!("<key>StandardErrorPath</key><string>{escaped}/server.log</string>"),
    ] {
        assert!(compact.contains(&expected), "missing {expected} in:\n{xml}");
    }

    for (raw, want) in [
        (" 0 ", Some("0")),
        ("18446744073709551615", Some("18446744073709551615")),
        ("   ", None),
    ] {
        let seq = std::sync::Mutex::new(vec![0, 0, 113].into_iter());
        let e = b.env("com.ex.a", &[(SERVER_RESTART_INTERVAL_ENV, raw)]);
        let (_, reload_calls) = b.run(Act::On, &e, move |_, a| {
            if a[0] == "print" {
                out(seq.lock().unwrap().next().unwrap_or(113), "", "")
            } else {
                out(0, "", "")
            }
        });
        assert_eq!(reload_calls[1].1, vec!["bootout", "gui/501/com.ex.a"]);
        let text: String = fs::read_to_string(&plist)
            .unwrap()
            .lines()
            .map(str::trim)
            .collect();
        match want {
            Some(v) => assert!(text.contains(&format!(
                "<key>{SERVER_RESTART_INTERVAL_ENV}</key><string>{v}</string>"
            ))),
            None => assert!(!text.contains(SERVER_RESTART_INTERVAL_ENV)),
        }
    }
}

#[test]
fn on_pins_shell_human_token_path_in_plist() {
    let b = Box_::new("token-path");
    let plist = b.root.join("agents/com.ex.a.plist");
    let absolute_cfg = b.root.join("abs-cfg");
    type Case<'a> = (&'a str, &'a [(&'a str, &'a str)], &'a str);
    let cases: [Case<'_>; 4] = [
        ("default", &[], "home/.config/airport/human-token"),
        (
            "absolute XDG config",
            &[("XDG_CONFIG_HOME", absolute_cfg.to_str().unwrap())],
            "abs-cfg/airport/human-token",
        ),
        (
            "relative XDG config",
            &[("XDG_CONFIG_HOME", "./rel-cfg")],
            "rel-cfg/airport/human-token",
        ),
        (
            "relative explicit override",
            &[
                ("XDG_CONFIG_HOME", "./rel-cfg"),
                ("AIRPORT_ADMIN_TOKEN_FILE", "./custom/token"),
            ],
            "custom/token",
        ),
    ];
    for (case, extra, path) in cases {
        let mut env = b.env("com.ex.a", extra);
        if case == "default" {
            env.remove(SERVER_HOME_ENV);
            env.remove("XDG_CONFIG_HOME");
        }
        b.ok(Act::On, &env, |_, a| match a[0] {
            "print" | "status" => out(1, "", ""),
            _ => out(0, "", ""),
        });
        let xml = fs::read_to_string(&plist).unwrap();
        let compact: String = xml.lines().map(str::trim).collect();
        let expected = format!(
            "<key>AIRPORT_ADMIN_TOKEN_FILE</key><string>{}</string>",
            b.root.join(path).display()
        );
        assert!(
            compact.contains(&expected),
            "{case}: missing {expected} in:\n{xml}"
        );
    }
}

#[test]
fn on_refuses_bad_intervals_external_server_bootout_timeout_and_bootstrap_failure() {
    let b = Box_::new("on-err");
    for bad in ["-1", "abc", "1.5", "+5", "18446744073709551616"] {
        let env = b.env("com.ex.a", &[(SERVER_RESTART_INTERVAL_ENV, bad)]);
        assert!(
            b.err(Act::On, &env, |_, _| panic!("ran"))
                .contains(&format!("invalid {SERVER_RESTART_INTERVAL_ENV} {bad}"))
        );
    }
    let env = b.env("com.ex.a", &[]);
    let agents = b.root.join("agents");
    let plist = agents.join("com.ex.a.plist");
    let ext = b.err(Act::On, &env, |_, a| {
        if a[0] == "print" {
            out(113, "", "")
        } else {
            out(0, "http://127.0.0.1:7420\n", "")
        }
    });
    assert!(ext.contains("outside launchd: stop it first") && !agents.exists());

    let stuck = b.err(Act::On, &env, |_, a| {
        if a[0] == "bootout" {
            out(1, "", "busy")
        } else {
            out(0, "", "")
        }
    });
    assert!(
        stuck.contains("did not unload after bootout (busy)")
            && *b.clock.0.borrow() == BOOTOUT_WAIT_ATTEMPTS
    );

    let fail = b.err(Act::On, &env, |_, a| match a[0] {
        "print" | "status" => out(1, "", ""),
        "bootstrap" => out(5, "", "bootstrap refused"),
        _ => out(0, "", ""),
    });
    assert!(fail.contains("launchctl bootstrap failed (bootstrap refused)") && plist.exists());
}

#[test]
fn all_six_partial_overrides_refused_and_default_plist_and_launchctl_used() {
    let b = Box_::new("partial-default");
    let agents_dir = b.root.join("agents").display().to_string();
    let overrides = [
        (AGENT_LABEL_ENV, "com.example.test"),
        (AGENT_DIR_ENV, agents_dir.as_str()),
        (AGENT_LAUNCHCTL_ENV, "/stub/launchctl"),
    ];
    for mask in 1u8..7u8 {
        let mut env = HashMap::new();
        for (bit, (k, v)) in overrides.iter().enumerate() {
            if (mask & (1 << bit)) != 0 {
                env.insert((*k).into(), (*v).into());
            }
        }
        assert_eq!(
            b.err(Act::On, &env, |_, _| panic!("ran")),
            "airport server-agent: AIRPORT_SERVER_AGENT_LABEL, AIRPORT_SERVER_AGENT_DIR, and AIRPORT_SERVER_AGENT_LAUNCHCTL must all be set together",
            "mask={mask}"
        );
    }

    let empty = env_of(&[]);
    let (res, calls) = b.run(Act::Status, &empty, |_, a| {
        if a[0] == "print" {
            out(113, "", "")
        } else {
            out(1, "", "")
        }
    });
    let status = res.unwrap();
    let expected_plist = b
        .root
        .join("home/Library/LaunchAgents/com.btimothy-har.airport.server.plist");
    assert!(
        status.contains(&format!("absent ({})", expected_plist.display())),
        "got: {status}"
    );
    assert!(status.contains("not loaded"), "got: {status}");
    assert!(!b.root.join("home/Library").exists());
    assert_eq!(
        calls[0].0, "launchctl",
        "expected default launchctl program"
    );
    assert_eq!(
        calls[0].1,
        vec!["print", "gui/501/com.btimothy-har.airport.server"]
    );
}

#[test]
fn on_pins_herdr_socket_path_in_plist() {
    let b = Box_::new("herdr-pin");
    let plist = b.root.join("agents/com.ex.h.plist");
    type Case<'a> = (&'a str, &'a [(&'a str, &'a str)], PathBuf);
    let cases: &[Case<'_>] = &[
        (
            "default from user_home",
            &[],
            b.root
                .join("home/.local/state/herdr-core/default/default.sock"),
        ),
        (
            "relative HC_SOCKET",
            &[("HC_SOCKET", "custom/herdr.sock")],
            b.root.join("custom/herdr.sock"),
        ),
        (
            "XDG_RUNTIME_DIR and HC_SESSION",
            &[("XDG_RUNTIME_DIR", "/run/u"), ("HC_SESSION", "work")],
            PathBuf::from("/run/u/herdr-core/work.sock"),
        ),
        (
            "XDG_STATE_HOME",
            &[("XDG_STATE_HOME", "/st")],
            PathBuf::from("/st/herdr-core/default/default.sock"),
        ),
        (
            "explicit AIRPORT_HERDR_SOCKET overrides HC_SOCKET",
            &[
                (SERVER_HERDR_SOCKET_ENV, "rel/explicit.sock"),
                ("HC_SOCKET", "custom/herdr.sock"),
            ],
            b.root.join("rel/explicit.sock"),
        ),
        (
            "blank AIRPORT_HERDR_SOCKET falls back to HC_SOCKET",
            &[
                (SERVER_HERDR_SOCKET_ENV, "   "),
                ("HC_SOCKET", "custom/herdr.sock"),
            ],
            b.root.join("custom/herdr.sock"),
        ),
    ];
    for (case, overrides, want_sock) in cases {
        let e = b.env("com.ex.h", overrides);
        let (r, _) = b.run(Act::On, &e, |_, a| match a[0] {
            "print" => out(113, "", ""),
            "status" => out(1, "", "not running\n"),
            _ => out(0, "", ""),
        });
        r.unwrap_or_else(|err| panic!("{case}: {err:?}"));
        let compact: String = fs::read_to_string(&plist)
            .unwrap()
            .lines()
            .map(str::trim)
            .collect();
        let want = format!(
            "<key>AIRPORT_HERDR_SOCKET</key><string>{}</string>",
            want_sock.display()
        );
        assert!(
            compact.contains(&want),
            "{case}: missing {want} in:\n{compact}"
        );
    }
}

#[test]
fn on_pins_airport_home_path_herdr_app_home_and_omp_dir_in_plist() {
    let b = Box_::new("runtime-env");
    let plist = b.root.join("agents/com.ex.rt.plist");

    let explicit = b.env(
        "com.ex.rt",
        &[
            ("AIRPORT_HOME", "rel/ap"),
            ("XDG_STATE_HOME", "/xdg"),
            ("PATH", "bin:/usr/bin"),
            ("HERDR_APP_HOME", "rel/herdr"),
            ("PI_CODING_AGENT_DIR", "rel/omp"),
        ],
    );
    let (r, _) = b.run(Act::On, &explicit, |_, a| match a[0] {
        "print" => out(113, "", ""),
        "status" => out(1, "", "not running\n"),
        _ => out(0, "", ""),
    });
    r.unwrap();
    let compact: String = fs::read_to_string(&plist)
        .unwrap()
        .lines()
        .map(str::trim)
        .collect();
    for (k, v) in [
        ("AIRPORT_HOME", b.root.join("rel/ap").display().to_string()),
        ("PATH", "bin:/usr/bin".into()),
        (
            "HERDR_APP_HOME",
            b.root.join("rel/herdr").display().to_string(),
        ),
        (
            "PI_CODING_AGENT_DIR",
            b.root.join("rel/omp").display().to_string(),
        ),
    ] {
        let want = format!("<key>{k}</key><string>{v}</string>");
        assert!(compact.contains(&want), "missing {want} in:\n{compact}");
    }

    let xdg_env = b.env("com.ex.rt", &[("XDG_STATE_HOME", "rel/xdg")]);
    let (r, _) = b.run(Act::On, &xdg_env, |_, a| match a[0] {
        "print" => out(113, "", ""),
        "status" => out(1, "", "not running\n"),
        _ => out(0, "", ""),
    });
    r.unwrap();
    let xdg_compact: String = fs::read_to_string(&plist)
        .unwrap()
        .lines()
        .map(str::trim)
        .collect();
    let want_xdg = format!(
        "<key>AIRPORT_HOME</key><string>{}</string>",
        b.root.join("rel/xdg/airport").display()
    );
    assert!(
        xdg_compact.contains(&want_xdg),
        "missing {want_xdg} in:\n{xdg_compact}"
    );
    for (label, overrides) in [
        ("unset optional vars", &[][..]),
        (
            "whitespace optional vars",
            &[
                ("AIRPORT_HOME", "   "),
                ("PATH", "   "),
                ("HERDR_APP_HOME", "\t"),
                ("PI_CODING_AGENT_DIR", " "),
            ][..],
        ),
    ] {
        let e = b.env("com.ex.rt", overrides);
        let (r, _) = b.run(Act::On, &e, |_, a| match a[0] {
            "print" => out(113, "", ""),
            "status" => out(1, "", "not running\n"),
            _ => out(0, "", ""),
        });
        r.unwrap_or_else(|err| panic!("{label}: {err:?}"));
        let compact: String = fs::read_to_string(&plist)
            .unwrap()
            .lines()
            .map(str::trim)
            .collect();
        let want_home = format!(
            "<key>AIRPORT_HOME</key><string>{}</string>",
            b.root.join("home/.local/state/airport").display()
        );
        assert!(
            compact.contains(&want_home),
            "{label}: missing {want_home} in:\n{compact}"
        );
        for omitted in ["PATH", "HERDR_APP_HOME", "PI_CODING_AGENT_DIR"] {
            assert!(
                !compact.contains(&format!("<key>{omitted}</key>")),
                "{label}: unexpected {omitted} in:\n{compact}"
            );
        }
    }
}
