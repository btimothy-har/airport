use super::*;
use crate::run::CommandOutput;
use crate::test_env::env_of;
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

const LATEST: &str = "https://github.com/btimothy-har/airport/releases/latest/download/install.sh";

struct FakeNet(HashMap<String, FetchedScript>, RefCell<Vec<String>>);
impl FakeNet {
    fn new(files: Vec<(&str, u16, &str)>) -> Self {
        let mut map = HashMap::new();
        for (u, status, b) in files {
            map.insert(
                u.into(),
                FetchedScript {
                    status,
                    body: b.into(),
                },
            );
        }
        Self(map, RefCell::new(Vec::new()))
    }
}
impl ScriptFetcher for FakeNet {
    fn fetch(&self, url: &str) -> Result<FetchedScript, AirportError> {
        self.1.borrow_mut().push(url.into());
        Ok(self.0.get(url).cloned().unwrap_or(FetchedScript {
            status: 404,
            body: "not found".into(),
        }))
    }
}

struct FakeSh(u8, RefCell<Vec<(Vec<String>, PathBuf)>>);
impl InteractiveRunner for FakeSh {
    fn run(&self, prog: &str, args: &[&str], cwd: &Path) -> Result<u8, AirportError> {
        let mut cmd = vec![prog.to_string()];
        cmd.extend(args.iter().map(|s| (*s).into()));
        self.1.borrow_mut().push((cmd, cwd.into()));
        Ok(self.0)
    }
}

struct Scratch(PathBuf);
impl Scratch {
    fn new(tag: &str, wrapper: bool, ver: Option<&str>) -> Self {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("ap-up-{tag}-{}-{n}", std::process::id()));
        let inst = root.join("home/airport");
        fs::create_dir_all(&inst).unwrap();
        if wrapper {
            fs::write(inst.join("airport"), "#!/bin/sh\n").unwrap();
        }
        if let Some(v) = ver {
            fs::write(inst.join("version"), v).unwrap();
        }
        Self(fs::canonicalize(&root).unwrap())
    }
    fn call(
        &self,
        w: Option<&str>,
        force: bool,
        env: &dyn Env,
        f: &FakeNet,
        i: &FakeSh,
    ) -> (Result<u8, AirportError>, Vec<String>) {
        let mut out = Vec::new();
        let inst = self.0.join("home/airport");
        let res = upgrade(Some(&inst), w, force, env, f, i, &mut |s| out.push(s));
        (res, out)
    }
    fn err(&self, w: Option<&str>, force: bool, f: &FakeNet, i: &FakeSh) -> String {
        self.call(w, force, &env_of(&[]), f, i)
            .0
            .unwrap_err()
            .message
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn refuses_in_order_before_fetching_anything() {
    let (f, i) = (FakeNet::new(vec![]), FakeSh(0, RefCell::new(Vec::new())));
    assert_eq!(
        Scratch::new("nw", false, None).err(Some("main"), true, &f, &i),
        "airport upgrade: run it from an installed airport: <herdr home>/airport/airport upgrade"
    );
    for v in [None, Some(""), Some("\n")] {
        assert!(
            Scratch::new("nv", true, v)
                .err(Some("main"), false, &f, &i)
                .contains("this install has no version")
        );
    }
    for (v, shown) in [
        ("dev 0123456789abcdef\n", "dev (0123456)"),
        ("dev\n", "dev (unknown)"),
    ] {
        assert!(
            Scratch::new("dv", true, Some(v))
                .err(Some("main"), false, &f, &i)
                .contains(&format!("development install ({shown})"))
        );
    }
    let w = Scratch::new("bv", true, Some("0.1.0 0123456789abcdef\n"));
    for bad in [
        "main",
        "latest",
        "v0.2.0",
        "0.2",
        "0.2.0.1",
        "1.2.3-",
        "0.2.0+build",
        "0.2.0 ",
        "../0.2.0",
        "1.2.3-a/b",
        "01.2.3",
        "",
    ] {
        assert_eq!(
            w.err(Some(bad), true, &f, &i),
            format!("airport upgrade: not a version: {bad} (one looks like 0.2.0)")
        );
    }
    assert!(f.1.borrow().is_empty() && i.1.borrow().is_empty());
}

#[test]
fn handles_release_errors_and_bad_script_version() {
    let w = Scratch::new("err", true, Some("0.1.0 0123456789abcdef\n"));
    let (empty, i) = (FakeNet::new(vec![]), FakeSh(0, RefCell::new(Vec::new())));
    assert_eq!(
        w.err(None, false, &empty, &i),
        "airport upgrade: there is no release yet"
    );
    assert_eq!(
        w.err(Some("0.3.0"), false, &empty, &i),
        "airport upgrade: there is no release 0.3.0"
    );
    let bad502 = FakeNet::new(vec![(LATEST, 502, "down")]);
    assert_eq!(
        w.err(None, false, &bad502, &i),
        format!("airport upgrade: github.com answered 502 for {LATEST}")
    );
    for script in [
        "#!/bin/sh\n",
        "version=\n",
        "version=latest\n",
        "version=01.2.3\n",
    ] {
        let bad = FakeNet::new(vec![(LATEST, 200, script)]);
        assert_eq!(
            w.err(None, false, &bad, &i),
            "airport upgrade: the install.sh of the newest release names no version"
        );
    }
    assert!(i.1.borrow().is_empty());
}

#[test]
fn orders_semver_handles_same_force_move_back_herdr_home_and_exit_code() {
    let empty = env_of(&[]);
    for (inst, newest, moves) in [
        ("0.10.0", "0.9.0", false),
        ("0.2.0", "0.2.0-rc.1", false),
        ("1.0.0", "0.99.99", false),
        ("0.9.0", "0.10.0", true),
        ("0.2.0-rc.1", "0.2.0", true),
        ("0.99.99", "1.0.0", true),
    ] {
        let w = Scratch::new("ord", true, Some(&format!("{inst} 0123456789abcdef\n")));
        let body = format!("#!/bin/sh\nversion={newest}\n");
        let (f, i) = (
            FakeNet::new(vec![(LATEST, 200, &body)]),
            FakeSh(0, RefCell::new(Vec::new())),
        );
        assert_eq!(w.call(None, false, &empty, &f, &i).0.unwrap(), 0);
        assert_eq!(i.1.borrow().len(), usize::from(moves));
    }

    let w = Scratch::new("flow", true, Some("0.2.0 0123456789abcdef\n"));
    let u010 = format!("{RELEASES}/download/airport-v0.1.0/install.sh");
    let u020 = format!("{RELEASES}/download/airport-v0.2.0/install.sh");
    let f = FakeNet::new(vec![
        (LATEST, 200, "version=0.2.0\n"),
        (&u010, 200, "version=0.1.0\n"),
        (&u020, 200, "version=0.2.0\n"),
    ]);
    let i = FakeSh(7, RefCell::new(Vec::new()));
    let (r, out) = w.call(Some("0.2.0"), false, &empty, &f, &i);
    assert_eq!(
        (r, out, i.1.borrow().len()),
        (Ok(0), vec!["The airport is at 0.2.0 already.".into()], 0)
    );
    assert_eq!(
        w.call(None, true, &empty, &f, &i),
        (Ok(7), vec!["Installing the airport 0.2.0 again.".into()])
    );
    assert_eq!(
        w.call(Some("0.1.0"), false, &empty, &f, &i),
        (
            Ok(7),
            vec!["Moving the airport back from 0.2.0 (0123456) to 0.1.0.".into()]
        )
    );
    let newer = Scratch::new("newer", true, Some("0.3.0 0123456789abcdef\n"));
    for force in [false, true] {
        let ic = FakeSh(0, RefCell::new(Vec::new()));
        let (r, out) = newer.call(None, force, &empty, &f, &ic);
        assert_eq!((r, ic.1.borrow().len()), (Ok(0), 0));
        assert_eq!(
            out,
            vec![
                "The newest release, 0.2.0, is older than this install's 0.3.0: name a version to move back to it."
            ]
        );
    }
    for (v, shown) in [
        (Some("dev 0123456789abcdef\n"), "dev (0123456)"),
        (None, "none (no version file)"),
    ] {
        let dw = Scratch::new("fd", true, v);
        let out = dw
            .call(None, true, &empty, &f, &FakeSh(0, RefCell::new(Vec::new())))
            .1;
        assert_eq!(
            out,
            vec![format!("Upgrading the airport from {shown} to 0.2.0.")]
        );
    }
    let (home, link, other) = (w.0.join("home"), w.0.join("typed"), w.0.join("other"));
    std::os::unix::fs::symlink(&home, &link).unwrap();
    fs::create_dir_all(&other).unwrap();
    let cwd = fs::canonicalize(std::env::current_dir().unwrap()).unwrap();
    let rel: PathBuf = cwd
        .components()
        .skip(1)
        .map(|_| "..")
        .collect::<PathBuf>()
        .join(home.strip_prefix("/").unwrap());
    let hs = home.display().to_string();
    for (typed, want) in [
        (link.display().to_string(), link.display().to_string()),
        (other.display().to_string(), hs.clone()),
        (w.0.join("missing").display().to_string(), hs.clone()),
        (rel.display().to_string(), hs.clone()),
    ] {
        let ic = FakeSh(0, RefCell::new(Vec::new()));
        assert_eq!(
            w.call(None, true, &env_of(&[("HERDR_APP_HOME", &typed)]), &f, &ic)
                .0
                .unwrap(),
            0
        );
        assert_eq!(
            (&ic.1.borrow()[0].0[4], &ic.1.borrow()[0].1),
            (&want, &home)
        );
    }
}

#[test]
fn curl_fetcher_checks_argv_parses_status_and_reports_failures() {
    type CurlCall = (String, Vec<String>, Option<Duration>);
    struct StubRun(CommandOutput, RefCell<Vec<CurlCall>>);
    // SAFETY: test-only single-threaded runner.
    unsafe impl Sync for StubRun {}
    impl CommandRunner for StubRun {
        fn run(&self, p: &str, a: &[&str], opts: RunOptions<'_>) -> CommandOutput {
            self.1.borrow_mut().push((
                p.into(),
                a.iter().map(|s| (*s).into()).collect(),
                opts.timeout,
            ));
            self.0.clone()
        }
    }
    let run = |code, stdout: &str, stderr: &str| {
        let s = StubRun(
            CommandOutput {
                code,
                stdout: stdout.into(),
                stderr: stderr.into(),
            },
            RefCell::new(Vec::new()),
        );
        let res = CurlFetcher::new(&s).fetch(LATEST);
        (res, s.1.into_inner())
    };
    let (ok, seen) = run(0, "#!/bin/sh\nversion=0.2.0\n\n200", "");
    assert_eq!(
        ok.unwrap(),
        FetchedScript {
            status: 200,
            body: "#!/bin/sh\nversion=0.2.0\n".into()
        }
    );
    assert_eq!(
        (&seen[0].0[..], seen[0].2),
        ("curl", Some(CURL_PROCESS_TIMEOUT))
    );
    assert_eq!(
        seen[0].1,
        [
            "-q",
            "-sSL",
            "--max-time",
            "30",
            "-w",
            "\n%{http_code}",
            "--",
            LATEST
        ]
    );
    for (code, out, err, want) in [
        (
            127,
            "",
            "",
            "airport upgrade: curl is not installed: install curl to use airport upgrade",
        ),
        (
            28,
            "",
            "curl: (28) Operation timed out\n",
            "airport upgrade: could not reach github.com: curl: (28) Operation timed out",
        ),
        (
            143,
            "#!/bin/sh\npartial",
            "",
            "airport upgrade: could not reach github.com: curl exited with status 143",
        ),
    ] {
        assert_eq!(run(code, out, err).0.unwrap_err().message, want);
    }
}
#[test]
fn system_interactive_maps_signal_termination_to_128_plus_signal() {
    let code = SystemInteractive
        .run("sh", &["-c", "kill -TERM $$"], &std::env::temp_dir())
        .unwrap();
    assert_eq!(code, 143);
}

#[test]
fn named_prerelease_fetches_tag_install_sh_and_runs_sh_c_with_herdr_home() {
    let s = Scratch::new("prerelease", true, Some("0.12.0 aaaaaaa\n"));
    let tag_url =
        "https://github.com/btimothy-har/airport/releases/download/airport-v0.13.0-rc.1/install.sh";
    let script = "#!/bin/sh\nversion=0.13.0-rc.1\necho ok\n";
    let net = FakeNet::new(vec![(tag_url, 200, script)]);
    let sh = FakeSh(0, RefCell::new(Vec::new()));
    let (res, _out) = s.call(Some("0.13.0-rc.1"), false, &env_of(&[]), &net, &sh);
    assert_eq!(res.unwrap(), 0);
    assert_eq!(*net.1.borrow(), vec![tag_url.to_string()]);
    let ran = sh.1.borrow();
    assert_eq!(ran.len(), 1);
    assert_eq!(
        ran[0].0,
        vec![
            "sh",
            "-c",
            script,
            "sh",
            &s.0.join("home").to_string_lossy()
        ]
    );
}
