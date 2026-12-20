use super::controller_command::{CONTROLLER_TEMPLATE, SpacePaths};
use super::old_files::sessions_on_old_files;
use super::tower_store::TowerClient;
use crate::SystemClock;
use crate::http::{BaseUrl, RawResponse, RetryPolicy, Transport, TransportError};
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use airport_protocol::{
    ControllerRecord, FlightRecord, PlaceRef, Tower, WorkingCopyKind, WorkingCopyRecord,
};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Clone)]
struct FakeHttp(Arc<Mutex<Vec<RawResponse>>>);
impl FakeHttp {
    fn store(&self, home: &Path) -> TowerClient<Self, SystemClock> {
        let z = RetryPolicy {
            window: Duration::ZERO,
            initial_delay: Duration::ZERO,
            max_delay: Duration::ZERO,
        };
        TowerClient::with_parts(
            self.clone(),
            SystemClock,
            BaseUrl::Static("http://x".into()),
            None,
            home.into(),
            z,
        )
    }
}
impl Transport for FakeHttp {
    fn send(
        &self,
        _: &str,
        _: &str,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        Ok(self.0.lock().unwrap().remove(0))
    }
}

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
fn sessions_on_old_files_rewrites_roles_names_owned_live_agents_skips_unreadable_and_never_sends() {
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
    let role_path = SpacePaths::new(&home, "sp1").unwrap().role;

    let tower = Tower {
        id: "sp1".into(),
        place_key: "/r".into(),
        place_path: "/r".into(),
        repo_label: Some("alpha".into()),
        controller_terminal_key: Some("controller:sp1".into()),
        taken_from: None,
        reports_enabled: false,
        created_at: 1_000,
        label: Some("alpha".into()),
        folder: Some("/r".into()),
        space_folder: Some("/r".into()),
        repo: None,
        controller: Some(ControllerRecord {
            terminal: "t-ctrl".into(),
            tab: "tb1".into(),
            since: 1_000,
            launched: 1_000,
        }),
    };
    let mk_fl = |id: &str, term: &str| FlightRecord {
        id: id.into(),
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
            custom: None,
        },
    };
    let towers_j = serde_json::to_string(&serde_json::json!({ "towers": [tower] })).unwrap();
    let flights_j = serde_json::to_string(&serde_json::json!({
        "flights": [
            mk_fl("f1", "t-f1"),
            mk_fl("f2", "t-shell"),
            mk_fl("f3", "t-bad"),
            mk_fl("f4", "t-null")
        ]
    }))
    .unwrap();

    let role_opt = format!("--system-prompt-template={}", role_path.display());
    let runner = RecordingRunner {
        calls: Mutex::new(Vec::new()),
        handler: move |_: &str, args: &[&str]| match args[0] {
            "ls" => ok(
                r#"{"terminals":[{"address":"t-ctrl","state":"live","status":"idle"},{"address":"t-f1","state":"live","status":"running"},{"address":"t-shell","state":"live","status":null},{"address":"t-bad","state":"live","status":"idle"},{"address":"t-null","state":"live","status":"idle"}]}"#,
            ),
            "get" if args[1] == "t-ctrl" => {
                ok(&format!(r#"{{"argv":["omp","{role_opt}"],"labels":null}}"#))
            }
            "get" if args[1] == "t-f1" => ok(r#"{"argv":null,"labels":{"flight":"f1"}}"#),
            "get" if args[1] == "t-null" => ok(r#"{"argv":null,"labels":null}"#),
            _ => fail("gone"),
        },
    };
    let http = FakeHttp(Arc::new(Mutex::new(vec![
        raw(200, &towers_j),
        raw(200, &flights_j),
    ])));
    let named = sessions_on_old_files(&install, &home, &runner, &http.store(&home)).unwrap();
    assert_eq!(
        named,
        vec![
            "alpha's controller (terminal t-ctrl)",
            "alpha's flight f1 (terminal t-f1)"
        ]
    );
    assert!(role_path.exists());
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
