use super::open::*;
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::test_env::env_of;
use crate::{Clock, Env};
use std::path::Path;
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
