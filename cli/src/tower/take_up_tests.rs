use super::controller_command::SpacePaths;
use super::folder_claim::KnownTowerEntry;
use super::take_up::{earlier_tower_of, take_up_earlier};
use super::types::{AppSpace, AppTab, AppTerminal};
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use airport_protocol::{ControllerRecord, Tower};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) struct TempDir(pub(super) PathBuf);
impl TempDir {
    pub(super) fn new(tag: &str) -> Self {
        let ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("airport-tu-{tag}-{}-{ns}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        Self(fs::canonicalize(&dir).unwrap())
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(super) struct FakeRunner<F>(pub(super) F);
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CommandRunner for FakeRunner<F> {
    fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
        (self.0)(prog, args)
    }
}

pub(super) fn ok(s: &str) -> CommandOutput {
    CommandOutput {
        code: 0,
        stdout: s.into(),
        stderr: String::new(),
    }
}

pub(super) fn mk_tower(id: &str, folder: &str, ctrl: Option<(&str, i64)>) -> Tower {
    Tower {
        id: id.into(),
        place_key: folder.into(),
        place_path: folder.into(),
        repo_label: Some("alpha".into()),
        controller_terminal_key: Some(format!("controller:{id}")),
        taken_from: None,
        reports_enabled: false,
        created_at: 1_000,
        label: Some("alpha".into()),
        folder: Some(folder.into()),
        space_folder: Some(folder.into()),
        repo: None,
        controller: ctrl.map(|(t, since)| ControllerRecord {
            terminal: t.into(),
            tab: "tb1".into(),
            since,
            launched: since,
        }),
    }
}

#[test]
fn take_up_and_earlier_tower_never_take_listed_workspace_and_enforce_created_ms() {
    let tmp = TempDir::new("takeup");
    let home = tmp.0.join("state");
    let folder = "/repos/alpha";

    for id in ["sp-listed", "sp-busy", "sp-dead"] {
        let p = SpacePaths::new(&home, id).unwrap();
        fs::create_dir_all(&p.omp_sessions).unwrap();
        fs::write(p.omp_sessions.join("s.jsonl"), "{}\n").unwrap();
    }
    let dead_dir = SpacePaths::new(&home, "sp-dead").unwrap().dir;
    fs::write(dead_dir.join("reports"), "1").unwrap();

    let towers = vec![
        mk_tower("sp-listed", folder, Some(("t-l", 9_000))),
        mk_tower("sp-busy", folder, Some(("t-b", 8_000))),
        mk_tower("sp-dead", folder, Some(("t-d", 5_000))),
    ];
    let listed = HashSet::from(["sp-listed".to_string(), "sp-new".to_string()]);
    let ls_body = r#"{"terminals":[{"address":"t-b","state":"live","status":"busy"},{"address":"t-d","state":"live","status":null}]}"#;
    let runner = FakeRunner(move |prog: &str, args: &[&str]| match (prog, args[0]) {
        ("hc", "ls") => ok(ls_body),
        ("hc", "get") if args[1] == "t-l" => ok(r#"{"created_ms":1000}"#),
        ("hc", "get") if args[1] == "t-d" => ok(r#"{"created_ms":5000}"#),
        ("hc", "get") if args[1] == "t-reused" => ok(r#"{"created_ms":9999}"#),
        _ => CommandOutput {
            code: 1,
            stdout: String::new(),
            stderr: "unexpected".into(),
        },
    });

    let p_new = SpacePaths::new(&home, "sp-new").unwrap();
    let base = mk_tower("sp-new", folder, None);
    let taken = take_up_earlier(&runner, &home, &p_new, &base, &towers, &listed, None).unwrap();
    assert_eq!(taken.as_deref(), Some("sp-dead"));
    assert!(p_new.omp_sessions.join("s.jsonl").exists());
    assert!(p_new.dir.join("reports").exists());
    assert_eq!(
        fs::read_to_string(p_new.dir.join("taken-from")).unwrap(),
        "sp-dead"
    );
    let listed_session = SpacePaths::new(&home, "sp-listed")
        .unwrap()
        .omp_sessions
        .join("s.jsonl");
    assert!(listed_session.exists());

    let entry = |t| KnownTowerEntry {
        tower: Some(t),
        error: None,
    };
    let known = HashMap::from([
        (
            "sp-listed".into(),
            entry(mk_tower("sp-listed", folder, Some(("t-l", 9_000)))),
        ),
        (
            "sp-reused".into(),
            entry(mk_tower("sp-reused", folder, Some(("t-reused", 7_000)))),
        ),
        (
            "sp-dead".into(),
            entry(mk_tower("sp-dead", folder, Some(("t-d", 5_000)))),
        ),
    ]);
    let sp = AppSpace {
        id: "sp-new".into(),
        folder: folder.into(),
        machine: Some(None),
        tabs: vec![AppTab {
            id: "tb1".into(),
            name: "1".into(),
            terminals: ["t-l", "t-reused", "t-d"]
                .into_iter()
                .map(|t| AppTerminal {
                    terminal: t.into(),
                    pane: format!("p-{t}"),
                })
                .collect(),
        }],
        active: false,
    };
    assert_eq!(
        earlier_tower_of(&runner, &sp, &known, &listed).as_deref(),
        Some("sp-dead")
    );
}

#[test]
fn take_up_earlier_honors_marker_earlier_priority_space_folder_and_existing_sessions() {
    let tmp = TempDir::new("rank");
    let home = tmp.0.join("state");
    let folder = "/repos/alpha";
    let runner = FakeRunner(|_: &str, _: &[&str]| ok(r#"{"terminals":[]}"#));
    let listed = HashSet::new();

    let seed = |id: &str| {
        let p = SpacePaths::new(&home, id).unwrap();
        fs::create_dir_all(&p.omp_sessions).unwrap();
        fs::write(p.omp_sessions.join("s.jsonl"), id).unwrap();
    };

    // 1. Existing taken-from marker restricts candidates to that tower alone.
    seed("sp-old");
    seed("sp-newer");
    let p1 = SpacePaths::new(&home, "sp-1").unwrap();
    fs::create_dir_all(&p1.dir).unwrap();
    fs::write(p1.dir.join("taken-from"), "sp-old").unwrap();
    let towers = vec![
        mk_tower("sp-old", folder, Some(("t1", 1_000))),
        mk_tower("sp-newer", folder, Some(("t2", 9_000))),
    ];
    let base1 = mk_tower("sp-1", folder, None);
    assert_eq!(
        take_up_earlier(&runner, &home, &p1, &base1, &towers, &listed, None)
            .unwrap()
            .as_deref(),
        Some("sp-old")
    );
    assert!(
        SpacePaths::new(&home, "sp-newer")
            .unwrap()
            .omp_sessions
            .join("s.jsonl")
            .exists()
    );

    // 2. Non-empty destination sessions returns marker immediately without taking another tower.
    assert_eq!(
        take_up_earlier(&runner, &home, &p1, &base1, &towers, &listed, None)
            .unwrap()
            .as_deref(),
        Some("sp-old")
    );
    assert!(
        SpacePaths::new(&home, "sp-newer")
            .unwrap()
            .omp_sessions
            .join("s.jsonl")
            .exists()
    );

    // 3. `earlier` beats newer; same space_folder beats different space_folder.
    seed("sp-a");
    seed("sp-b");
    let mut t_b = mk_tower("sp-b", folder, Some(("tb", 9_000)));
    t_b.space_folder = Some("/repos/alpha/sub".into());
    let t_a = mk_tower("sp-a", folder, Some(("ta", 2_000)));
    let p2 = SpacePaths::new(&home, "sp-2").unwrap();
    let base2 = mk_tower("sp-2", folder, None);
    assert_eq!(
        take_up_earlier(
            &runner,
            &home,
            &p2,
            &base2,
            &[t_a.clone(), t_b.clone()],
            &listed,
            Some("sp-b")
        )
        .unwrap()
        .as_deref(),
        Some("sp-b")
    );

    seed("sp-b");
    let p3 = SpacePaths::new(&home, "sp-3").unwrap();
    let base3 = mk_tower("sp-3", folder, None);
    assert_eq!(
        take_up_earlier(&runner, &home, &p3, &base3, &[t_a, t_b], &listed, None)
            .unwrap()
            .as_deref(),
        Some("sp-a")
    );
}
