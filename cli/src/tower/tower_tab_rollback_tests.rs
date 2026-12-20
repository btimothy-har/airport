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
    fn has_delete(&self) -> bool {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .any(|(m, _)| m == "DELETE")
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

struct RecordingRunner<F>(F);
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CommandRunner for RecordingRunner<F> {
    fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
        (self.0)(prog, args)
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
fn write_role_failure_rolls_back_only_claims_taken_here_across_open_adopt_and_relaunch() {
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
    let base_json = serde_json::to_string(&base).unwrap();
    let claim_held = serde_json::to_string(&serde_json::json!({
        "claims": [{"place_key": folder, "tower_id": "sp1", "token_id": "tok_1", "claimed_at": 1_000}]
    }))
    .unwrap();
    let claim_resp = serde_json::to_string(&serde_json::json!({
        "place_key": folder, "tower_id": "sp1", "token_id": "tok_1", "claimed_at": 20_000
    }))
    .unwrap();
    let tok_new = root.join("tok_new.tok");
    fs::write(&tok_new, "sec").unwrap();
    let mint_resp = serde_json::to_string(&serde_json::json!({
        "token_id": "tok_new", "token_file": tok_new.display().to_string(), "role": "controller", "terminal_key": null
    }))
    .unwrap();
    let listed = HashSet::from(["sp1".to_string()]);
    let known = HashMap::new();
    let no_live = || None;
    let cc = FolderClaimContext::new(&[], &known, &no_live);
    let tok = root.join("tok_1.tok");
    fs::write(&tok, "secret").unwrap();
    let link = p.dir.join("controller.token");
    let link_reused = || {
        fs::create_dir_all(&p.dir).unwrap();
        let _ = fs::remove_file(&link);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&tok, &link).unwrap();
    };

    // 1. open_controller: minted claim is revoked & unlinked; pre-held reused claim is NOT deleted.
    link_reused();
    let noop = RecordingRunner(|_: &str, _: &[&str]| fail("unexpected"));
    let h_open_m = FakeHttp::new(&[raw(204, "")]);
    let t_minted = ClaimTicket {
        token_file: link.clone(),
        token_id: Some("tok_1".into()),
        minted_here: true,
        claimed_here: true,
    };
    assert!(
        open_controller(
            &ctx!(&noop),
            &h_open_m.store(&home),
            &p,
            &base,
            None,
            &t_minted
        )
        .is_err()
    );
    assert!(h_open_m.has("DELETE", "/api/v1/tokens/tok_1") && fs::symlink_metadata(&link).is_err());

    link_reused();
    let h_open_h = FakeHttp::new(&[]);
    let t_preheld = ClaimTicket {
        token_file: link.clone(),
        token_id: Some("tok_1".into()),
        minted_here: false,
        claimed_here: false,
    };
    assert!(
        open_controller(
            &ctx!(&noop),
            &h_open_h.store(&home),
            &p,
            &base,
            None,
            &t_preheld
        )
        .is_err()
    );
    assert!(!h_open_h.has_delete() && link.exists());

    // 2. Adopt: minted token rolled back; reused pre-held claim survives with zero DELETE.
    let role = p.role.display().to_string();
    let ad_folder = folder.clone();
    let r_ad = RecordingRunner(move |prog: &str, args: &[&str]| match (prog, args[0]) {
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
    let _ = fs::remove_file(&link);
    let h_ad_m = FakeHttp::new(&[
        raw(404, "m"),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &base_json),
        raw(201, &mint_resp),
        raw(200, &claim_resp),
        raw(204, ""),
    ]);
    assert!(
        ensure_controller(
            &ctx!(&r_ad),
            &h_ad_m.store(&home),
            &sp_ad,
            false,
            &listed,
            None,
            Some(&cc)
        )
        .is_err()
    );
    assert!(h_ad_m.has("DELETE", "/api/v1/tokens/tok_new") && fs::symlink_metadata(&link).is_err());

    link_reused();
    let h_ad_h = FakeHttp::new(&[
        raw(404, "m"),
        raw(200, &claim_held),
        raw(201, &base_json),
        raw(200, &claim_resp),
    ]);
    assert!(
        ensure_controller(
            &ctx!(&r_ad),
            &h_ad_h.store(&home),
            &sp_ad,
            false,
            &listed,
            None,
            Some(&cc)
        )
        .is_err()
    );
    assert!(!h_ad_h.has_delete() && link.exists());

    // 3. Relaunch: minted token rolled back; reused pre-held claim survives with zero DELETE.
    let r_rel = RecordingRunner(|prog: &str, args: &[&str]| match (prog, args[0]) {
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
    let _ = fs::remove_file(&link);
    let h_rel_m = FakeHttp::new(&[
        raw(200, &t_json),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &t_json),
        raw(201, &mint_resp),
        raw(200, &claim_resp),
        raw(204, ""),
    ]);
    assert!(
        ensure_controller(
            &ctx!(&r_rel),
            &h_rel_m.store(&home),
            &sp_rel,
            true,
            &listed,
            None,
            Some(&cc)
        )
        .is_err()
    );
    assert!(
        h_rel_m.has("DELETE", "/api/v1/tokens/tok_new") && fs::symlink_metadata(&link).is_err()
    );

    link_reused();
    let h_rel_h = FakeHttp::new(&[
        raw(200, &t_json),
        raw(200, &claim_held),
        raw(201, &t_json),
        raw(200, &claim_resp),
    ]);
    assert!(
        ensure_controller(
            &ctx!(&r_rel),
            &h_rel_h.store(&home),
            &sp_rel,
            true,
            &listed,
            None,
            Some(&cc)
        )
        .is_err()
    );
    assert!(!h_rel_h.has_delete() && link.exists());

    // 4. Reused token link with NO pre-held claim (claimed_here = true, minted_here = false):
    //    write_role failure CAS-releases the claim taken here and keeps controller.token.
    link_reused();
    let h_ad_taken = FakeHttp::new(&[
        raw(404, "m"),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &base_json),
        raw(200, &claim_resp),
        raw(204, ""),
    ]);
    assert!(
        ensure_controller(
            &ctx!(&r_ad),
            &h_ad_taken.store(&home),
            &sp_ad,
            false,
            &listed,
            None,
            Some(&cc)
        )
        .is_err()
    );
    assert!(
        h_ad_taken.has("DELETE", "/api/v1/towers/sp1/claim?expected_token_id=tok_1")
            && link.exists()
    );

    // 5. tab.new failure with a pre-held reused claim (claimed_here = false) leaves the claim intact.
    let tpl = install.join(CONTROLLER_TEMPLATE);
    fs::create_dir_all(tpl.parent().unwrap()).unwrap();
    fs::write(&tpl, "controller of {{label}}\n{{scope}}\n").unwrap();
    link_reused();
    let h_tab_preheld = FakeHttp::new(&[]);
    let t_preheld = ClaimTicket {
        token_file: link.clone(),
        token_id: Some("tok_1".into()),
        minted_here: false,
        claimed_here: false,
    };
    assert!(
        open_controller(
            &ctx!(&noop),
            &h_tab_preheld.store(&home),
            &p,
            &base,
            None,
            &t_preheld
        )
        .is_err()
    );
    assert!(!h_tab_preheld.has_delete() && link.exists());

    let _ = fs::remove_dir_all(&root);
}
