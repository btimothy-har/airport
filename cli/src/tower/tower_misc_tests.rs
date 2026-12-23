use super::old_files::sessions_on_old_files;
use crate::http::RawResponse;
use crate::test_support::FakeHttp;
use airport_machine::controller::{CONTROLLER_TEMPLATE, SpacePaths};

use airport_machine::run::{CommandOutput, CommandRunner, RunOptions, SystemRunner};
use airport_protocol::{
    AgentId, Callsign, ControllerRecord, FlightId, FlightRecord, FlightStatus, PlaceRef, Tower,
    WorkingCopyKind, WorkingCopyRecord,
};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

struct TempRoot(PathBuf);
impl TempRoot {
    fn new(tag: &str) -> Self {
        let ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let raw =
            std::env::temp_dir().join(format!("airport-misc-{tag}-{}-{ns}", std::process::id()));
        fs::create_dir_all(&raw).unwrap();
        Self(fs::canonicalize(&raw).unwrap())
    }
}
impl Drop for TempRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct RecordingRunner<F> {
    calls: Mutex<Vec<Vec<String>>>,
    handler: F,
}
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> RecordingRunner<F> {
    fn new(handler: F) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            handler,
        }
    }
    fn calls(&self) -> Vec<Vec<String>> {
        self.calls.lock().unwrap().clone()
    }
}
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CommandRunner for RecordingRunner<F> {
    fn run(&self, prog: &str, args: &[&str], opts: RunOptions<'_>) -> CommandOutput {
        if prog == "git" {
            return SystemRunner.run(prog, args, opts);
        }
        let mut row = vec![prog.to_string()];
        row.extend(args.iter().map(|s| (*s).to_string()));
        self.calls.lock().unwrap().push(row);
        (self.handler)(prog, args)
    }
}

fn ok(stdout: &str) -> CommandOutput {
    CommandOutput {
        code: 0,
        stdout: stdout.into(),
        stderr: String::new(),
    }
}

fn fail(stderr: &str) -> CommandOutput {
    CommandOutput {
        code: 1,
        stdout: String::new(),
        stderr: stderr.into(),
    }
}

fn raw(status: u16, body: &str) -> RawResponse {
    RawResponse {
        status,
        reason: String::new(),
        body: body.into(),
    }
}

#[test]
fn sessions_on_old_files_covers_store_order_missing_term_mismatches_role_rewrite_and_readonly_hc() {
    let tmp = TempRoot::new("old-files");
    let install = tmp.0.join("install");
    let tpl = install.join(CONTROLLER_TEMPLATE);
    fs::create_dir_all(tpl.parent().unwrap()).unwrap();
    fs::write(&tpl, "fresh role of {{label}}\n{{scope}}\n").unwrap();
    let home = tmp.0.join("state");

    // Pre-write stale content in sp1's role file to verify rewrite.
    let p1 = SpacePaths::new(&home, "sp1").unwrap();
    fs::create_dir_all(&p1.dir).unwrap();
    fs::write(&p1.role, "stale old role content").unwrap();

    let mk_t = |id: &str, label: &str, term: &str| Tower {
        id: id.into(),
        place_key: "/r".into(),
        controller_terminal_key: Some(format!("controller:{id}")),
        ended_at: None,
        workspace_id: None,
        reports_enabled: false,
        created_at: 1_000,
        label: label.into(),
        folder: "/r".into(),
        space_folder: Some("/r".into()),
        repo: None,
        controller: Some(ControllerRecord {
            agent_id: None,
            terminal: term.into(),
            tab: "tb1".into(),
            since: 1_000,
            launched: 1_000,
        }),
    };
    let mk_fl = |id: &str, callsign: &str, term: &str| FlightRecord {
        id: FlightId::new(id),
        pilot_agent_id: AgentId::new(format!(
            "ag_{:016x}",
            id.bytes().fold(1u64, |acc, byte| acc
                .wrapping_mul(31)
                .wrapping_add(u64::from(byte)))
        )),
        callsign: Callsign::new(callsign),
        status: FlightStatus::Open,
        closed_at: None,
        title: "T".into(),
        charter: "C".into(),
        repo: PlaceRef {
            key: "/r".into(),
            label: "alpha".into(),
            main: "/r".into(),
            folder: None,
        },
        terminal: term.into(),
        launched: 1_000,
        effort: None,
        copy: WorkingCopyRecord {
            kind: WorkingCopyKind::Full,
            path: "/wt".into(),
            branch: "b".into(),
            base: "main".into(),
            subfolder: None,
        },
    };

    let towers_j = serde_json::json!({
        "towers": [
            mk_t("sp1", "alpha", "t-c1"),
            mk_t("sp2", "beta", "t-c2-norole"),
            mk_t("sp3", "gamma", "t-c3-getfail")
        ]
    })
    .to_string();
    let fl_sp1 = serde_json::json!({
        "flights": [
            mk_fl("fl_0000000000000001", "f-first", "t-f1"),
            mk_fl("fl_0000000000000002", "f-missing", "t-missing"),
            mk_fl("fl_0000000000000003", "f-otherlbl", "t-f-other"),
            mk_fl("fl_0000000000000004", "f-second", "t-f2")
        ]
    })
    .to_string();

    let opt1 = format!("--system-prompt-template={}", p1.role.display());
    let runner = RecordingRunner::new(move |prog: &str, args: &[&str]| {
        assert_eq!(prog, "hc");
        match args[0] {
            "ls" => ok(r#"{"terminals":[
                {"address":"t-c1","state":"live","status":"idle"},
                {"address":"t-c2-norole","state":"live","status":"idle"},
                {"address":"t-c3-getfail","state":"live","status":"idle"},
                {"address":"t-f1","state":"live","status":"idle"},
                {"address":"t-f-other","state":"live","status":"idle"},
                {"address":"t-f2","state":"live","status":"idle"}
            ]}"#),
            "get" => match args[1] {
                "t-c1" => ok(&serde_json::json!({"argv":["omp", opt1]}).to_string()),
                "t-c2-norole" => ok(r#"{"argv":["omp","--other-flag"]}"#),
                "t-c3-getfail" => fail("hc get error"),
                "t-f1" => ok(
                    r#"{"labels":{"airport.tower":"sp1","airport.role":"flight","airport.flight":"f-first"}}"#,
                ),
                "t-f-other" => ok(
                    r#"{"labels":{"airport.tower":"sp1","airport.role":"flight","airport.flight":"some-other-flight"}}"#,
                ),
                "t-f2" => ok(
                    r#"{"labels":{"airport.tower":"sp1","airport.role":"flight","airport.flight":"f-second"}}"#,
                ),
                other => panic!("unexpected hc get {other}"),
            },
            other => panic!("only hc ls and hc get may run, saw hc {other}"),
        }
    });
    let http = FakeHttp::new(&[
        raw(200, &towers_j),
        raw(200, &fl_sp1),
        raw(200, r#"{"flights":[]}"#),
        raw(200, r#"{"flights":[]}"#),
    ]);
    let listed = sessions_on_old_files(&install, &home, &runner, &http.store()).unwrap();
    assert_eq!(listed.len(), 3);
    for (label, id_part, term) in [
        ("alpha", "controller", "t-c1"),
        ("alpha", "f-first", "t-f1"),
        ("alpha", "f-second", "t-f2"),
    ] {
        assert!(
            listed
                .iter()
                .any(|s| s.contains(label) && s.contains(id_part) && s.contains(term)),
            "missing ({label}, {id_part}, {term}) in {listed:?}"
        );
    }
    // Stale role file content was rewritten with the fresh template.
    assert!(
        fs::read_to_string(&p1.role)
            .unwrap()
            .starts_with("fresh role of alpha")
    );
    // Only hc ls and hc get ran.
    assert!(
        runner
            .calls()
            .iter()
            .all(|c| c[0] == "hc" && (c[1] == "ls" || c[1] == "get"))
    );
}
