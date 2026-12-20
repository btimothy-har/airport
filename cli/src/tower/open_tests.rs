use super::open::*;
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::test_env::env_of;
use crate::tower::folder_claim::FolderClaimError;
use crate::{Clock, Env};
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
fn open_tickets_and_tickets_tab_handle_popup_existing_tab_new_tab_and_missing_workspace() {
    let (env, clock) = (env_of(&[]), RecordingClock::new());
    let ok_kill = (0, r#"{"ok":true}"#);

    let r = herdr(
        r#"{"spaces":[{"id":"s2","active":true,"tabs":[{"id":"tb2","name":"tickets"}]}]}"#,
        "{}",
        "{}",
        ok_kill,
    );
    open(&ctx(&r, &clock, &env), Some("tickets")).unwrap();
    assert_eq!(
        r.calls(),
        vec![
            vec!["herdr-app", "ls"],
            vec![
                "herdr-app",
                "do",
                "mod.open",
                r#"{"name":"airport-tickets"}"#
            ]
        ]
    );

    let r2 = herdr(
        r#"{"spaces":[{"id":"s2","active":true,"tabs":[{"id":"tb3","name":"Tickets"}]}]}"#,
        "{}",
        r#"{"overlays":["airport-tickets"]}"#,
        ok_kill,
    );
    open(&ctx(&r2, &clock, &env), Some("tickets")).unwrap();
    assert_eq!(
        r2.calls(),
        vec![
            vec!["herdr-app", "ls"],
            vec!["herdr-app", "status"],
            vec![
                "herdr-app",
                "do",
                "mod.open",
                r#"{"name":"airport-tickets"}"#
            ],
            vec!["herdr-app", "do", "tab.select", r#"{"id":"tb3"}"#],
            vec!["herdr-app", "do", "airport-tickets.focus"],
        ]
    );

    // `open tickets-tab` selects an existing Tickets tab rather than creating a second one.
    let r_existing = herdr(
        r#"{"spaces":[{"id":"s2","active":true,"tabs":[{"id":"tb3","name":"Tickets"}]}]}"#,
        "{}",
        r#"{"overlays":[]}"#,
        ok_kill,
    );
    open(&ctx(&r_existing, &clock, &env), Some("tickets-tab")).unwrap();
    assert_eq!(
        r_existing.calls(),
        vec![
            vec!["herdr-app", "ls"],
            vec!["herdr-app", "status"],
            vec!["herdr-app", "do", "tab.select", r#"{"id":"tb3"}"#],
            vec!["herdr-app", "do", "airport-tickets.focus"],
        ]
    );

    let r3 = herdr(
        r#"{"spaces":[{"id":"s2","active":true,"tabs":[]}]}"#,
        "{}",
        r#"{"overlays":[]}"#,
        ok_kill,
    );
    open(&ctx(&r3, &clock, &env), Some("tickets-tab")).unwrap();
    assert_eq!(
        r3.calls()[2],
        vec![
            "herdr-app",
            "do",
            "tab.new",
            r#"{"space":"s2","name":"Tickets","mod":"airport-tickets","props":{"space":"s2"}}"#,
        ]
    );
    assert_eq!(
        r3.calls()[3],
        vec!["herdr-app", "do", "airport-tickets.focus"]
    );

    let r4 = herdr(
        r#"{"spaces":[{"id":"s1","active":false,"tabs":[]}]}"#,
        "{}",
        "{}",
        ok_kill,
    );
    for target in ["tickets", "tickets-tab"] {
        assert_eq!(
            open(&ctx(&r4, &clock, &env), Some(target))
                .unwrap_err()
                .message,
            "open tickets needs a workspace"
        );
    }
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
fn open_chooser_toggles_replaces_hidden_or_other_handles_failures_tower_seam_and_unknown() {
    let (env, clock) = (env_of(&[]), RecordingClock::new());
    let yazi_term = r#"{"terminals":[{"address":"t4","name":"enter-picks_shift-q-cancels"}]}"#;
    let not_found = (1, r#"{"error":{"kind":"not_found","message":"gone"}}"#);

    // Same chooser shown (layout overlay) -> kill and stop.
    let shown = herdr(
        r#"{"spaces":[{"id":"s2","folder":"/w/two","active":true}]}"#,
        yazi_term,
        r#"{"overlays":["toast","layout"]}"#,
        not_found,
    );
    open(&ctx(&shown, &clock, &env), Some("yazi")).unwrap();
    assert_eq!(shown.calls().len(), 4);

    // Same chooser running but hidden (no layout overlay) -> kill, launch, and peek.
    let hidden = herdr(
        r#"{"spaces":[{"id":"s2","folder":"/w/two","active":true}]}"#,
        yazi_term,
        r#"{"overlays":["toast"]}"#,
        not_found,
    );
    open(&ctx(&hidden, &clock, &env), Some("yazi")).unwrap();
    assert_eq!(hidden.calls().len(), 6);
    assert_eq!(hidden.calls()[4][1], "run");
    assert_eq!(hidden.calls()[5][2], "terminal.peek");

    // Non-not_found kill failure and hc run failure both abort before peek.
    let stuck = herdr(
        r#"{"spaces":[]}"#,
        yazi_term,
        r#"{"overlays":[]}"#,
        (1, r#"{"error":{"kind":"io","message":"core is busy"}}"#),
    );
    assert_eq!(
        open(&ctx(&stuck, &clock, &env), Some("yazi"))
            .unwrap_err()
            .message,
        "hc kill failed: core is busy"
    );
    assert_eq!(stuck.calls().len(), 4);

    let bad_run = Scripted::new(|cmd| match (cmd[0].as_str(), cmd[1].as_str()) {
        ("herdr-app", "ls") => out(0, r#"{"spaces":[]}"#),
        ("hc", "ls") => out(0, r#"{"terminals":[]}"#),
        _ => out(
            1,
            r#"{"error":{"kind":"spawn","message":"no such folder"}}"#,
        ),
    });
    assert_eq!(
        open(&ctx(&bad_run, &clock, &env), Some("yazi"))
            .unwrap_err()
            .message,
        "hc run failed: no such folder"
    );
    assert_eq!(bad_run.calls().len(), 3);

    // Named open tower seam and unknown targets make zero Herdr calls.
    let unused = Scripted::new(|_| out(0, "{}"));
    assert_eq!(
        open(&ctx(&unused, &clock, &env), Some("tower"))
            .unwrap_err()
            .message,
        "open tower is not implemented yet"
    );
    for bad in [None, Some("finder")] {
        assert_eq!(
            open(&ctx(&unused, &clock, &env), bad).unwrap_err().message,
            "open needs a chooser, a board or the tower: yazi or lazygit or tickets or tickets-tab or tower"
        );
    }
    let uninstalled = OpenContext {
        runner: &unused,
        clock: &clock,
        env: &env,
        install_dir: None,
        user_home: Path::new("/home/u"),
    };
    for chooser in ["yazi", "lazygit"] {
        assert_eq!(
            open(&uninstalled, Some(chooser)).unwrap_err().message,
            "cannot read prompts/templates/CONTROLLER_TEMPLATE.md: airport is not installed"
        );
    }
    assert!(unused.calls().is_empty());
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
    for (name, exit, expected) in [
        (None, 0, "choose needs a chooser: yazi or lazygit"),
        (Some("finder"), 0, "choose needs a chooser: yazi or lazygit"),
        (Some("yazi"), 127, "yazi is not on PATH"),
        (Some("lazygit"), 2, "lazygit exited 2"),
    ] {
        let run_exit = |_: &str, args: &[String], _: &Path, env: &[(String, String)]| {
            let file = args
                .get(3)
                .map(Path::new)
                .unwrap_or_else(|| Path::new(&env[0].1));
            *seen_dir.lock().unwrap() = file.parent().unwrap().to_path_buf();
            Ok(exit)
        };
        assert_eq!(
            choose(&cc, name, &run_exit, &unimplemented_give_tower, &|_| false)
                .unwrap_err()
                .message,
            expected
        );
        assert!(
            !seen_dir.lock().unwrap().exists(),
            "temp dir leaked for {name:?}"
        );
    }
    let cancel = |_: &str, args: &[String], _: &Path, _: &[(String, String)]| {
        *seen_dir.lock().unwrap() = Path::new(&args[3]).parent().unwrap().to_path_buf();
        Ok(0)
    };
    assert_eq!(
        choose(
            &cc,
            Some("yazi"),
            &cancel,
            &unimplemented_give_tower,
            &|_| false
        )
        .unwrap(),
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

    // Default CLI seam returns "open tower is not implemented yet" when a folder is picked.
    assert_eq!(
        choose(
            &cc,
            Some("yazi"),
            &pick_tmp,
            &unimplemented_give_tower,
            &|_| false
        )
        .unwrap_err()
        .message,
        "open tower is not implemented yet"
    );
    assert!(!seen_dir.lock().unwrap().exists());

    // Success path forwards the folder, space.new payload, and returned message.
    let said = choose(
        &cc,
        Some("yazi"),
        &pick_tmp,
        &|folder, make_space| {
            assert_eq!(folder, "/picked/dir");
            assert_eq!(make_space()?, "sp9");
            Ok(Some("plain omp".into()))
        },
        &|_| false,
    )
    .unwrap();
    assert_eq!(said.as_deref(), Some("plain omp"));
    assert_eq!(
        runner.calls().last().unwrap(),
        &vec![
            "herdr-app",
            "do",
            "space.new",
            r#"{"folder":"/picked/dir"}"#
        ]
    );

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
                has_ctrl
            },
        )
        .unwrap_err();
        assert_eq!(e.message, expected, "{label}");
        assert!(
            !seen_dir.lock().unwrap().exists(),
            "temp dir leaked for {label}"
        );
    }
}
