use super::controller_command::{CONTROLLER_TEMPLATE, SpacePaths};
use super::tower_store::TowerClient;
use super::tower_tab::{
    ClaimTicket, FolderClaimContext, TowerTabContext, ensure_controller, open_controller,
};
use super::types::{AppSpace, AppTab, AppTerminal};
use crate::http::{BaseUrl, RawResponse, RetryPolicy, Transport, TransportError};
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::{Clock, SystemClock};
use airport_protocol::{ControllerRecord, Tower};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct FixedClock(i64);
impl Clock for FixedClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, _: Duration) {}
    fn epoch_ms(&self) -> i64 {
        self.0
    }
}

#[derive(Clone)]
struct FakeHttp {
    calls: Arc<Mutex<Vec<(String, String)>>>,
    resps: Arc<Mutex<Vec<RawResponse>>>,
}
impl FakeHttp {
    fn new(resps: &[RawResponse]) -> Self {
        Self {
            calls: Arc::new(Mutex::new(Vec::new())),
            resps: Arc::new(Mutex::new(resps.to_vec())),
        }
    }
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
    fn has(&self, method: &str, path: &str) -> bool {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .any(|(m, p)| m == method && p == path)
    }
    fn has_mutating(&self) -> bool {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .any(|(m, _)| m == "POST" || m == "PUT")
    }
}
impl Transport for FakeHttp {
    fn send(
        &self,
        m: &str,
        url: &str,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        let path = url.strip_prefix("http://x").unwrap_or(url);
        self.calls.lock().unwrap().push((m.into(), path.into()));
        Ok(self.resps.lock().unwrap().remove(0))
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
fn write_role_failure_leaves_no_claim_on_open_adopt_and_relaunch_paths() {
    let ns = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let raw_dir = std::env::temp_dir().join(format!("airport-rb-{}-{ns}", std::process::id()));
    fs::create_dir_all(&raw_dir).unwrap();
    let root = fs::canonicalize(&raw_dir).unwrap();
    let install = root.join("install");
    fs::create_dir_all(&install).unwrap();
    assert!(!install.join(CONTROLLER_TEMPLATE).exists());
    let home = root.join("state");
    let user_home = root.join("u");
    let folder_path = root.join("folder");
    fs::create_dir_all(&folder_path).unwrap();
    let folder = folder_path.display().to_string();
    let p = SpacePaths::new(&home, "sp1").unwrap();
    let clock = FixedClock(20_000);
    macro_rules! ctx {
        ($runner:expr) => {
            TowerTabContext {
                install: &install,
                home: &home,
                user_home: &user_home,
                runner: $runner,
                clock: &clock,
            }
        };
    }

    let base = Tower {
        id: "sp1".into(),
        place_key: folder.clone(),
        place_path: folder.clone(),
        repo_label: Some("folder".into()),
        controller_terminal_key: Some("controller:sp1".into()),
        taken_from: None,
        reports_enabled: false,
        created_at: 1_000,
        label: Some("folder".into()),
        folder: Some(folder.clone()),
        space_folder: Some(folder.clone()),
        repo: None,
        controller: None,
    };
    let mut with_ctrl = base.clone();
    with_ctrl.controller = Some(ControllerRecord {
        terminal: "t1".into(),
        tab: "tb1".into(),
        since: 1_000,
        launched: 1_000,
    });
    let t_json = serde_json::to_string(&with_ctrl).unwrap();
    let listed = HashSet::from(["sp1".to_string()]);
    let known = HashMap::new();
    let no_live = || None;
    let cc = FolderClaimContext::new(&[], &known, &no_live);

    // 1. open_controller rolls back a minted claim and removes controller.token on write_role failure.
    let tok = root.join("tok_1.tok");
    fs::write(&tok, "secret").unwrap();
    fs::create_dir_all(&p.dir).unwrap();
    let link = p.dir.join("controller.token");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&tok, &link).unwrap();
    let minted = ClaimTicket {
        token_file: link.clone(),
        token_id: Some("tok_1".into()),
        minted_here: true,
    };
    let noop = RecordingRunner::new(|_: &str, _: &[&str]| fail("unexpected"));
    let http_open = FakeHttp::new(&[raw(204, "")]);
    assert!(
        open_controller(
            &ctx!(&noop),
            &http_open.store(&home),
            &p,
            &base,
            None,
            &minted
        )
        .is_err()
    );
    assert!(http_open.has("DELETE", "/api/v1/tokens/tok_1"));
    assert!(fs::symlink_metadata(&link).is_err());

    // 2. Adopt writes role before claiming: missing template fails with zero POST/PUT claim calls.
    let role = p.role.display().to_string();
    let ad_folder = folder.clone();
    let r_ad = RecordingRunner::new(move |prog: &str, args: &[&str]| match (prog, args[0]) {
        ("hc", "get") => ok(&format!(
            r#"{{"cwd":"{ad_folder}","argv":["omp","--system-prompt-template={role}"]}}"#
        )),
        ("git", "rev-parse") => {
            fail("fatal: not a git repository (or any of the parent directories): .git\n")
        }
        _ => fail("unexpected"),
    });
    let sp_ad = AppSpace {
        id: "sp1".into(),
        folder: folder.clone(),
        active: true,
        machine: Some(None),
        tabs: vec![AppTab {
            id: "tb-ad".into(),
            name: "tower".into(),
            terminals: vec![AppTerminal {
                terminal: "t-ad".into(),
                pane: "p1".into(),
            }],
        }],
    };
    let http_ad = FakeHttp::new(&[raw(404, "m"), raw(200, r#"{"claims":[]}"#)]);
    assert!(
        ensure_controller(
            &ctx!(&r_ad),
            &http_ad.store(&home),
            &sp_ad,
            false,
            &listed,
            None,
            Some(&cc)
        )
        .is_err()
    );
    assert!(!http_ad.has_mutating());

    // 3. Relaunch writes role before claiming: missing template fails with zero POST/PUT claim calls and no hc send.
    let r_rel = RecordingRunner::new(|prog: &str, args: &[&str]| match (prog, args[0]) {
        ("hc", "get") => ok(r#"{"status":null,"pid":100,"foreground":{"name":"-zsh","pid":100}}"#),
        _ => fail("unexpected"),
    });
    let sp_rel = AppSpace {
        id: "sp1".into(),
        folder,
        active: true,
        machine: Some(None),
        tabs: vec![AppTab {
            id: "tb1".into(),
            name: "tower".into(),
            terminals: vec![
                AppTerminal {
                    terminal: "t1".into(),
                    pane: "p1".into(),
                },
                AppTerminal {
                    terminal: "t2".into(),
                    pane: "p2".into(),
                },
            ],
        }],
    };
    let http_rel = FakeHttp::new(&[raw(200, &t_json), raw(200, r#"{"claims":[]}"#)]);
    assert!(
        ensure_controller(
            &ctx!(&r_rel),
            &http_rel.store(&home),
            &sp_rel,
            true,
            &listed,
            None,
            Some(&cc)
        )
        .is_err()
    );
    assert!(!http_rel.has_mutating());
    assert!(
        !r_rel
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.first().map(String::as_str) == Some("hc")
                && c.get(1).map(String::as_str) == Some("send"))
    );

    let _ = fs::remove_dir_all(&root);
}
