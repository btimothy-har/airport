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
        let map = files
            .into_iter()
            .map(|(u, s, b)| {
                (
                    u.into(),
                    FetchedScript {
                        status: s,
                        body: b.into(),
                    },
                )
            })
            .collect();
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

struct World(PathBuf);
impl World {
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
impl Drop for World {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn refuses_in_order_before_fetching_anything() {
    let (f, i) = (FakeNet::new(vec![]), FakeSh(0, RefCell::new(Vec::new())));
    assert_eq!(
        World::new("nw", false, None).err(Some("main"), true, &f, &i),
        "airport upgrade: run it from an installed airport: <herdr home>/airport/airport upgrade"
    );
    for v in [None, Some(""), Some("\n")] {
        assert!(
            World::new("nv", true, v)
                .err(Some("main"), false, &f, &i)
                .contains("this install has no version")
        );
    }
    for (v, shown) in [
        ("dev 0123456789abcdef\n", "dev (0123456)"),
        ("dev\n", "dev (unknown)"),
    ] {
        assert!(
            World::new("dv", true, Some(v))
                .err(Some("main"), false, &f, &i)
                .contains(&format!("development install ({shown})"))
        );
    }
    let w = World::new("bv", true, Some("0.1.0 0123456789abcdef\n"));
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
    let w = World::new("err", true, Some("0.1.0 0123456789abcdef\n"));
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
        let w = World::new("ord", true, Some(&format!("{inst} 0123456789abcdef\n")));
        let body = format!("#!/bin/sh\nversion={newest}\n");
        let (f, i) = (
            FakeNet::new(vec![(LATEST, 200, &body)]),
            FakeSh(0, RefCell::new(Vec::new())),
        );
        assert_eq!(w.call(None, false, &empty, &f, &i).0.unwrap(), 0);
        assert_eq!(i.1.borrow().len(), usize::from(moves));
    }

    let w = World::new("flow", true, Some("0.2.0 0123456789abcdef\n"));
    let u010 = format!("{RELEASES}/download/airport-v0.1.0/install.sh");
    let f = FakeNet::new(vec![
        (LATEST, 200, "version=0.2.0\n"),
        (&u010, 200, "version=0.1.0\n"),
    ]);
    let i = FakeSh(7, RefCell::new(Vec::new()));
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
    for (v, shown) in [
        (Some("dev 0123456789abcdef\n"), "dev (0123456)"),
        (None, "none (no version file)"),
    ] {
        let dw = World::new("fd", true, v);
        assert_eq!(
            dw.call(None, true, &empty, &f, &FakeSh(0, RefCell::new(Vec::new())))
                .1,
            vec![format!("Upgrading the airport from {shown} to 0.2.0.")]
        );
    }

    let (home, link, other) = (w.0.join("home"), w.0.join("typed"), w.0.join("other"));
    std::os::unix::fs::symlink(&home, &link).unwrap();
    fs::create_dir_all(&other).unwrap();
    let (ls, hs, os, ms) = (
        link.display().to_string(),
        home.display().to_string(),
        other.display().to_string(),
        w.0.join("missing").display().to_string(),
    );
    for (typed, want) in [
        (&ls, &ls),
        (&os, &hs),
        (&ms, &hs),
        (&"rel/home".to_string(), &hs),
    ] {
        let ic = FakeSh(0, RefCell::new(Vec::new()));
        w.call(None, true, &env_of(&[("HERDR_APP_HOME", typed)]), &f, &ic)
            .0
            .unwrap();
        assert_eq!(&ic.1.borrow()[0].0[4], want);
    }
}

#[test]
fn curl_fetcher_parses_status_and_reports_missing_or_failed_curl() {
    struct StubRun(CommandOutput);
    impl CommandRunner for StubRun {
        fn run(&self, _: &str, _: &[&str], _: RunOptions<'_>) -> CommandOutput {
            self.0.clone()
        }
    }
    let run = |code, stdout: &str, stderr: &str| {
        let s = StubRun(CommandOutput {
            code,
            stdout: stdout.into(),
            stderr: stderr.into(),
        });
        CurlFetcher::new(&s).fetch(LATEST)
    };
    assert_eq!(
        run(0, "#!/bin/sh\nversion=0.2.0\n\n200", "").unwrap(),
        FetchedScript {
            status: 200,
            body: "#!/bin/sh\nversion=0.2.0\n".into()
        }
    );
    assert_eq!(
        run(127, "", "").unwrap_err().message,
        "airport upgrade: curl is not installed: install curl to use airport upgrade"
    );
    assert_eq!(
        run(28, "", "curl: (28) Operation timed out\n")
            .unwrap_err()
            .message,
        "airport upgrade: could not reach github.com: curl: (28) Operation timed out"
    );
    assert_eq!(
        run(143, "#!/bin/sh\npartial", "").unwrap_err().message,
        "airport upgrade: could not reach github.com: curl exited with status 143"
    );
}

#[test]
fn system_interactive_maps_signal_termination_to_128_plus_signal() {
    let code = SystemInteractive
        .run("sh", &["-c", "kill -TERM $$"], &std::env::temp_dir())
        .unwrap();
    assert_eq!(code, 143);
}
