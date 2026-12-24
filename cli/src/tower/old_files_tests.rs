use super::old_files::sessions_on_old_files;
use crate::http::RawResponse;
use crate::test_support::FakeHttp;
use airport_machine::controller::{CONTROLLER_TEMPLATE, SpacePaths};
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions};
use airport_protocol::{
    AgentId, Callsign, ControllerRecord, FlightId, FlightRecord, FlightStatus, PlaceRef, Tower,
    WorkingCopyKind, WorkingCopyRecord,
};
use std::fs;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

struct RecordingRunner<F> {
    calls: Mutex<Vec<Vec<String>>>,
    handler: F,
}
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CommandRunner for RecordingRunner<F> {
    fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
        let mut row = vec![prog.to_string()];
        row.extend(args.iter().map(|s| (*s).to_string()));
        self.calls.lock().unwrap().push(row);
        (self.handler)(prog, args)
    }
}

fn raw(status: u16, body: &str) -> RawResponse {
    RawResponse {
        status,
        reason: String::new(),
        body: body.into(),
    }
}
fn ok(s: &str) -> CommandOutput {
    CommandOutput {
        code: 0,
        stdout: s.into(),
        stderr: String::new(),
    }
}
fn fail(s: &str) -> CommandOutput {
    CommandOutput {
        code: 1,
        stdout: String::new(),
        stderr: s.into(),
    }
}

#[test]
fn sessions_on_old_files_reads_leniently_names_owned_live_agents_and_never_sends() {
    let ns = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let raw_dir = std::env::temp_dir().join(format!("airport-of-{}-{ns}", std::process::id()));
    fs::create_dir_all(&raw_dir).unwrap();
    let root = fs::canonicalize(&raw_dir).unwrap();
    let install = root.join("install");
    let tpl = install.join(CONTROLLER_TEMPLATE);
    fs::create_dir_all(tpl.parent().unwrap()).unwrap();
    fs::write(&tpl, "controller of {{label}}\n{{scope}}\n").unwrap();
    let home = root.join("state");
    let role1 = SpacePaths::new(&home, "sp1").unwrap().role;
    let role2 = SpacePaths::new(&home, "sp2").unwrap().role;

    let mk_tower = |id: &str, label: &str, term: &str| Tower {
        id: id.into(),
        place_key: "/r".into(),
        ended_at: None,
        workspace_id: None,
        reports_enabled: false,
        created_at: 1_000,
        label: label.into(),
        space_folder: Some("/r".into()),
        repo: None,
        controller_checkout_path: None,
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
    let role3 = SpacePaths::new(&home, "sp3").unwrap().role;
    let role4 = SpacePaths::new(&home, "sp4").unwrap().role;
    let towers_j = serde_json::to_string(&serde_json::json!({
        "towers": [
            mk_tower("sp1", "alpha", "t-ctrl"),
            mk_tower("sp2", "beta", "t-fg"),
            mk_tower("sp3", "gamma", "t-ctrl-shell"),
            mk_tower("sp4", "delta", "t-ctrl-exited")
        ]
    }))
    .unwrap();
    let flights1 = serde_json::to_string(&serde_json::json!({
        "flights": [
            mk_fl("fl_0000000000000001", "f1", "t-f1"),
            mk_fl("fl_0000000000000002", "f2", "t-shell"),
            mk_fl("fl_0000000000000003", "f3", "t-exited"),
            mk_fl("fl_0000000000000004", "f4", "t-bad"),
            mk_fl("fl_0000000000000005", "f5", "t-numlbl"),
            mk_fl("fl_0000000000000006", "f6", "t-wrong-tower"),
            mk_fl("fl_0000000000000007", "f7", "t-wrong-role"),
            mk_fl("fl_0000000000000008", "f8", "t-wrong-flight"),
            mk_fl("fl_0000000000000009", "f9", "t-unprefixed")
        ]
    }))
    .unwrap();

    let opt1 = format!("--system-prompt-template={}", role1.display());
    let opt2 = format!("--system-prompt-template={}", role2.display());
    let opt3 = format!("--system-prompt-template={}", role3.display());
    let opt4 = format!("--system-prompt-template={}", role4.display());
    let runner = RecordingRunner {
        calls: Mutex::new(Vec::new()),
        handler: move |_: &str, args: &[&str]| match args[0] {
            "ls" => ok(r#"{"terminals":[
                    {"address":"t-ctrl","state":"live","status":"idle"},
                    {"address":"t-fg","state":"live","status":"running"},
                    {"address":"t-ctrl-shell","state":"live","status":null},
                    {"address":"t-ctrl-exited","state":"exited","status":"idle"},
                    {"address":"t-f1","state":"live","status":"running"},
                    {"address":"t-shell","state":"live","status":null},
                    {"address":"t-exited","state":"exited","status":"idle"},
                    {"address":"t-bad","state":"live","status":"idle"},
                    {"address":"t-numlbl","state":"live","status":"idle"},
                    {"address":"t-wrong-tower","state":"live","status":"idle"},
                    {"address":"t-wrong-role","state":"live","status":"idle"},
                    {"address":"t-wrong-flight","state":"live","status":"idle"},
                    {"address":"t-unprefixed","state":"live","status":"idle"}
                ]}"#),
            // Non-string extra label must not hide controller or flight terminals.
            "get" if args[1] == "t-ctrl" => ok(&format!(
                r#"{{"argv":["omp","{opt1}"],"labels":{{"extra":123}}}}"#
            )),
            // Role flag only in foreground.argv is still matched.
            "get" if args[1] == "t-fg" => ok(&format!(
                r#"{{"argv":["zsh"],"foreground":{{"argv":["omp","{opt2}"]}}}}"#
            )),
            "get" if args[1] == "t-ctrl-shell" => ok(&format!(r#"{{"argv":["omp","{opt3}"]}}"#)),
            "get" if args[1] == "t-ctrl-exited" => ok(&format!(r#"{{"argv":["omp","{opt4}"]}}"#)),
            "get" if args[1] == "t-f1" => ok(
                r#"{"argv":null,"labels":{"airport.tower":"sp1","airport.role":"flight","airport.flight":"fl_0000000000000001","extra":99}}"#,
            ),
            // Readable status-null or non-live terminals would match if queried; must not be named.
            "get" if args[1] == "t-shell" => ok(
                r#"{"labels":{"airport.tower":"sp1","airport.role":"flight","airport.flight":"fl_0000000000000002"}}"#,
            ),
            "get" if args[1] == "t-exited" => ok(
                r#"{"labels":{"airport.tower":"sp1","airport.role":"flight","airport.flight":"fl_0000000000000003"}}"#,
            ),
            "get" if args[1] == "t-numlbl" => ok(
                r#"{"labels":{"airport.tower":"sp1","airport.role":"flight","airport.flight":42}}"#,
            ),
            "get" if args[1] == "t-wrong-tower" => ok(
                r#"{"labels":{"airport.tower":"sp2","airport.role":"flight","airport.flight":"fl_0000000000000006"}}"#,
            ),
            "get" if args[1] == "t-wrong-role" => ok(
                r#"{"labels":{"airport.tower":"sp1","airport.role":"controller","airport.flight":"fl_0000000000000007"}}"#,
            ),
            "get" if args[1] == "t-wrong-flight" => ok(
                r#"{"labels":{"airport.tower":"sp1","airport.role":"flight","airport.flight":"f8"}}"#,
            ),
            "get" if args[1] == "t-unprefixed" => ok(r#"{"labels":{"flight":"f9"}}"#),
            _ => fail("gone"),
        },
    };
    let http = FakeHttp::new(&[
        raw(200, &towers_j),
        raw(200, &flights1),
        raw(200, r#"{"flights":[]}"#),
        raw(200, r#"{"flights":[]}"#),
        raw(200, r#"{"flights":[]}"#),
    ]);
    let named = sessions_on_old_files(&install, &home, &runner, &http.store()).unwrap();
    assert_eq!(named.len(), 3);
    for (label, id_part, term) in [
        ("alpha", "controller", "t-ctrl"),
        ("alpha", "f1", "t-f1"),
        ("beta", "controller", "t-fg"),
    ] {
        assert!(
            named
                .iter()
                .any(|s| s.contains(label) && s.contains(id_part) && s.contains(term)),
            "missing ({label}, {id_part}, {term}) in {named:?}"
        );
    }
    assert!(role1.exists() && role2.exists());
    assert!(
        !runner
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.get(1).map(String::as_str) == Some("send"))
    );

    let _ = fs::remove_dir_all(&root);
}
