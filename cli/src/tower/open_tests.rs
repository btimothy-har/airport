use super::open::*;
use crate::tower::folder_claim::FolderClaimError;
use airport_machine::env_of;
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions};
use airport_machine::{Clock, Env};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

type ReplyFn = Box<dyn Fn(&[String]) -> CommandOutput + Send + Sync>;

struct Scripted {
    calls: Mutex<Vec<Vec<String>>>,
    reply: ReplyFn,
}
impl Scripted {
    fn new(f: impl Fn(&[String]) -> CommandOutput + Send + Sync + 'static) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            reply: Box::new(f),
        }
    }
    fn calls(&self) -> Vec<Vec<String>> {
        self.calls.lock().unwrap().clone()
    }
}
impl CommandRunner for Scripted {
    fn run(&self, program: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
        let mut cmd = vec![program.to_string()];
        cmd.extend(args.iter().map(|s| (*s).to_string()));
        self.calls.lock().unwrap().push(cmd.clone());
        (self.reply)(&cmd)
    }
}

struct RecordingClock(Mutex<Vec<Duration>>);
impl RecordingClock {
    fn new() -> Self {
        Self(Mutex::new(Vec::new()))
    }
    fn waits(&self) -> Vec<Duration> {
        self.0.lock().unwrap().clone()
    }
}
impl Clock for RecordingClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, d: Duration) {
        self.0.lock().unwrap().push(d);
    }
    fn epoch_ms(&self) -> i64 {
        0
    }
}

fn out(code: i32, body: &str) -> CommandOutput {
    CommandOutput {
        code,
        stdout: body.into(),
        stderr: String::new(),
    }
}

fn ctx<'a>(
    runner: &'a dyn CommandRunner,
    clock: &'a dyn Clock,
    env: &'a dyn Env,
) -> OpenContext<'a> {
    OpenContext {
        runner,
        clock,
        env,
        install_dir: Some(Path::new("/i")),
        user_home: Path::new("/home/u"),
    }
}

fn herdr(
    spaces: &'static str,
    terminals: &'static str,
    overlays: &'static str,
    kill: (i32, &'static str),
) -> Scripted {
    Scripted::new(move |cmd| match (cmd[0].as_str(), cmd[1].as_str()) {
        ("herdr-app", "ls") => out(0, spaces),
        ("herdr-app", "status") => out(0, overlays),
        ("hc", "ls") => out(0, terminals),
        ("hc", "kill") => out(kill.0, kill.1),
        ("hc", "run") => out(0, r#"{"address":"t9"}"#),
        _ => out(0, r#"{"ok":true}"#),
    })
}

#[test]
fn open_tickets_refuses_missing_workspace_and_selects_existing_tab() {
    let (env, clock) = (env_of(&[]), RecordingClock::new());
    let ok_kill = (0, r#"{"ok":true}"#);

    // Missing active workspace refuses both targets with zero calls past `herdr-app ls`.
    for target in ["tickets", "tickets-tab"] {
        let r = herdr(
            r#"{"spaces":[{"id":"s1","active":false,"tabs":[]}]}"#,
            "{}",
            "{}",
            ok_kill,
        );
        assert!(open(&ctx(&r, &clock, &env), Some(target)).is_err());
        assert_eq!(r.calls(), vec![vec!["herdr-app", "ls"]]);
    }

    // `open tickets-tab` selects an existing Tickets tab rather than creating a second one.
    let r_existing = herdr(
        r#"{"spaces":[{"id":"s2","active":true,"tabs":[{"id":"tb3","name":"Tickets"}]}]}"#,
        "{}",
        r#"{"overlays":[]}"#,
        ok_kill,
    );
    open(&ctx(&r_existing, &clock, &env), Some("tickets-tab")).unwrap();
    let calls = r_existing.calls();
    assert!(
        calls
            .iter()
            .any(|c| c == &vec!["herdr-app", "do", "tab.select", r#"{"id":"tb3"}"#])
    );
    assert!(
        !calls
            .iter()
            .any(|c| c.get(2).map(String::as_str) == Some("tab.new"))
    );
}

#[test]
fn open_chooser_retries_peek_with_injected_clock_and_kills_on_exhaustion() {
    let env = env_of(&[]);

    // Fails twice then succeeds on attempt 3.
    let attempts = Mutex::new(0usize);
    let clock = RecordingClock::new();
    let r = Scripted::new(move |cmd| match (cmd[0].as_str(), cmd[1].as_str()) {
        ("herdr-app", "ls") => out(
            0,
            r#"{"spaces":[{"id":"s2","folder":"/w/two","active":true}]}"#,
        ),
        ("hc", "ls") => out(0, r#"{"terminals":[]}"#),
        ("hc", "run") => out(0, r#"{"address":"t9"}"#),
        _ => {
            let mut n = attempts.lock().unwrap();
            *n += 1;
            if *n <= 2 {
                out(1, r#"{"error":"no running terminal \"t9\""}"#)
            } else {
                out(0, r#"{"ok":true}"#)
            }
        }
    });
    open(&ctx(&r, &clock, &env), Some("yazi")).unwrap();
    assert_eq!(clock.waits(), vec![Duration::from_millis(300); 2]);
    assert_eq!(
        r.calls()
            .iter()
            .filter(|c| c.get(2).map(String::as_str) == Some("terminal.peek"))
            .count(),
        3
    );

    // Exhausts all 10 attempts, sleeps 9 times, kills t9 (ignoring not_found), returns Herdr error; empty active folder falls back to user_home.
    for spaces in [
        r#"{"spaces":[]}"#,
        r#"{"spaces":[{"id":"s2","folder":"","active":true}]}"#,
    ] {
        let clock2 = RecordingClock::new();
        let r2 = Scripted::new(move |cmd| match (cmd[0].as_str(), cmd[1].as_str()) {
            ("herdr-app", "ls") => out(0, spaces),
            ("hc", "ls") => out(0, r#"{"terminals":[]}"#),
            ("hc", "run") => out(0, r#"{"address":"t9"}"#),
            ("hc", "kill") => out(
                1,
                r#"{"error":{"kind":"not_found","message":"t9 was removed"}}"#,
            ),
            _ => out(1, r#"{"error":"no running terminal \"t9\""}"#),
        });
        let e = open(&ctx(&r2, &clock2, &env), Some("lazygit")).unwrap_err();
        assert_eq!(
            e.message,
            r#"herdr-app terminal.peek failed: no running terminal "t9""#
        );
        assert_eq!(clock2.waits().len(), 9);
        assert_eq!(
            r2.calls().last().unwrap(),
            &vec!["hc", "kill", "--json", "t9"]
        );
        assert!(r2.calls()[2].windows(2).any(|w| w == ["--cwd", "/home/u"]));
    }
}

#[test]
fn open_chooser_kills_other_running_chooser_before_launching() {
    let (env, clock) = (env_of(&[]), RecordingClock::new());
    let yazi_term = r#"{"terminals":[{"address":"t4","name":"enter-picks_shift-q-cancels"}]}"#;
    let ok_kill = (0, r#"{"ok":true}"#);

    // Opening another chooser while yazi is running kills t4 before launching the new chooser.
    let other = herdr(
        r#"{"spaces":[{"id":"s2","folder":"/w/two","active":true}]}"#,
        yazi_term,
        r#"{"overlays":["layout"]}"#,
        ok_kill,
    );
    open(&ctx(&other, &clock, &env), Some("lazygit")).unwrap();
    let calls = other.calls();
    let kill_pos = calls
        .iter()
        .position(|c| c == &vec!["hc", "kill", "--json", "t4"])
        .expect("must kill running chooser");
    let run_pos = calls
        .iter()
        .position(|c| c[0] == "hc" && c[1] == "run")
        .expect("must launch replacement chooser");
    assert!(kill_pos < run_pos);

    // Non-not_found kill failure aborts before launching a second chooser.
    let stuck = herdr(
        r#"{"spaces":[]}"#,
        yazi_term,
        r#"{"overlays":[]}"#,
        (1, r#"{"error":{"kind":"io","message":"core is busy"}}"#),
    );
    let err = open(&ctx(&stuck, &clock, &env), Some("lazygit")).unwrap_err();
    assert!(err.message.contains("core is busy"));
    assert!(!stuck.calls().iter().any(|c| c[0] == "hc" && c[1] == "run"));
}

#[test]
fn choose_validates_errors_cleans_temp_dir_and_wraps_give_tower_errors() {
    let env = env_of(&[]);
    let runner = Scripted::new(|_| out(0, r#"{"space":"sp9"}"#));
    let cc = ChooseContext {
        runner: &runner,
        env: &env,
        user_home: Path::new("/home/u"),
        cwd: Path::new("/tmp"),
    };

    let seen_dir = Mutex::new(PathBuf::new());
    for (name, exit) in [
        (None, 0),
        (Some("finder"), 0),
        (Some("yazi"), 127),
        (Some("lazygit"), 2),
    ] {
        let unused_give = |_: &str, _: &mut dyn FnMut() -> Result<String, crate::AirportError>| {
            unreachable!("give_tower should not run")
        };
        let run_exit = |_: &str, args: &[String], _: &Path, env: &[(String, String)]| {
            let file = args
                .get(3)
                .map(Path::new)
                .unwrap_or_else(|| Path::new(&env[0].1));
            *seen_dir.lock().unwrap() = file.parent().unwrap().to_path_buf();
            Ok(exit)
        };
        assert!(
            choose(&cc, name, &run_exit, &unused_give, &|_| Ok(false)).is_err(),
            "expected error for {name:?} exit {exit}"
        );
        assert!(
            !seen_dir.lock().unwrap().exists(),
            "temp dir leaked for {name:?}"
        );
        assert!(runner.calls().is_empty());
    }
    let unused_give = |_: &str, _: &mut dyn FnMut() -> Result<String, crate::AirportError>| {
        unreachable!("give_tower should not run")
    };
    let cancel = |_: &str, args: &[String], _: &Path, _: &[(String, String)]| {
        *seen_dir.lock().unwrap() = Path::new(&args[3]).parent().unwrap().to_path_buf();
        Ok(0)
    };
    assert_eq!(
        choose(&cc, Some("yazi"), &cancel, &unused_give, &|_| Ok(false)).unwrap(),
        None
    );
    assert!(!seen_dir.lock().unwrap().exists());
    assert!(runner.calls().is_empty());

    let pick_tmp = |_: &str, args: &[String], _: &Path, _: &[(String, String)]| {
        let file = Path::new(&args[3]);
        *seen_dir.lock().unwrap() = file.parent().unwrap().to_path_buf();
        fs::write(file, "/picked/dir\n").unwrap();
        Ok(0)
    };
    // Success path forwards the picked folder and workspace identity.
    choose(
        &cc,
        Some("yazi"),
        &pick_tmp,
        &|folder, make_space| {
            assert_eq!(folder, "/picked/dir");
            assert_eq!(make_space()?, "sp9");
            Ok(Some("plain omp".into()))
        },
        &|_| Ok(false),
    )
    .unwrap();
    let last = runner.calls().last().unwrap().clone();
    assert_eq!(&last[..3], &["herdr-app", "do", "space.new"]);
    let payload: serde_json::Value = serde_json::from_str(&last[3]).unwrap();
    assert_eq!(payload["folder"], "/picked/dir");

    for (label, call_make, err, has_ctrl, expected) in [
        (
            "without controller",
            true,
            FolderClaimError::other("git cannot read /picked/dir: bad"),
            false,
            "git cannot read /picked/dir: bad; the workspace sp9 was made without its tower: run airport open tower in it",
        ),
        (
            "with controller",
            true,
            FolderClaimError::other("git cannot read /picked/dir: bad"),
            true,
            "git cannot read /picked/dir: bad; the workspace sp9 was made with an incomplete tower layout: run airport open tower in it",
        ),
        (
            "folder_claimed",
            true,
            FolderClaimError::folder_claimed("held by sp1"),
            false,
            "held by sp1",
        ),
        (
            "server_older",
            true,
            FolderClaimError::server_older(),
            false,
            FolderClaimError::server_older().message.as_str(),
        ),
        (
            "before make_space",
            false,
            FolderClaimError::other("git cannot read /picked/dir: bad"),
            false,
            "git cannot read /picked/dir: bad",
        ),
    ] {
        let e = choose(
            &cc,
            Some("yazi"),
            &pick_tmp,
            &move |folder, make_space| {
                assert_eq!(folder, "/picked/dir");
                if call_make {
                    let _ = make_space()?;
                }
                Err(err.clone())
            },
            &move |id| {
                assert_eq!(id, "sp9");
                Ok(has_ctrl)
            },
        )
        .unwrap_err();
        assert_eq!(e.message, expected, "{label}");
        assert!(
            !seen_dir.lock().unwrap().exists(),
            "temp dir leaked for {label}"
        );
    }
    let lookup_err = choose(
        &cc,
        Some("yazi"),
        &pick_tmp,
        &|_, make_space| {
            let _ = make_space()?;
            Err(FolderClaimError::other("tab.new failed"))
        },
        &|_| Err(crate::AirportError::new("server unreachable")),
    )
    .unwrap_err();
    assert_eq!(lookup_err.message, "server unreachable");
}
