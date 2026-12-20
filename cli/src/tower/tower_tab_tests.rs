use super::controller_command::{CONTROLLER_TEMPLATE, SpacePaths};
use super::folder_claim::FolderClaimErrorKind;
use super::tower_store::TowerClient;
use super::tower_tab::{
    ClaimTicket, FolderClaimContext, TowerTabContext, check_folder_available, claim_before_open,
    rollback_claim,
};
use crate::http::{BaseUrl, RawResponse, RetryPolicy, Transport, TransportError};
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::{Clock, SystemClock};
use airport_protocol::Tower;
use std::cell::Cell;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

type RecordedCall = (String, String, Option<String>);

struct TabFixture {
    root: PathBuf,
    install: PathBuf,
    home: PathBuf,
    folder: String,
    tok: PathBuf,
    p: SpacePaths,
    clock: FixedClock,
}
impl TabFixture {
    fn new(tag: &str, now_ms: i64) -> Self {
        let ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let raw_dir =
            std::env::temp_dir().join(format!("airport-tt-{tag}-{}-{ns}", std::process::id()));
        fs::create_dir_all(&raw_dir).unwrap();
        let root = fs::canonicalize(&raw_dir).unwrap();
        let install = root.join("install");
        let tpl = install.join(CONTROLLER_TEMPLATE);
        fs::create_dir_all(tpl.parent().unwrap()).unwrap();
        fs::write(&tpl, "controller of {{label}}\n{{scope}}\n").unwrap();
        let home = root.join("state");
        let folder_p = root.join("alpha");
        fs::create_dir_all(&folder_p).unwrap();
        let tok = root.join("tok_1.tok");
        fs::write(&tok, "secret").unwrap();
        let p = SpacePaths::new(&home, "sp1").unwrap();
        Self {
            root,
            install,
            home,
            folder: folder_p.display().to_string(),
            tok,
            p,
            clock: FixedClock(Cell::new(now_ms)),
        }
    }
    fn ctx<'a>(&'a self, runner: &'a dyn CommandRunner) -> TowerTabContext<'a> {
        TowerTabContext {
            install: &self.install,
            home: &self.home,
            user_home: &self.root,
            runner,
            clock: &self.clock,
        }
    }
    fn mint_json(&self, id: &str) -> String {
        format!(
            r#"{{"token_id":"{id}","token_file":"{}","role":"controller","terminal_key":"controller:sp1"}}"#,
            self.tok.display()
        )
    }
    fn claim_json(&self, tower: &str, tok: &str) -> String {
        format!(
            r#"{{"place_key":"{}","tower_id":"{tower}","token_id":"{tok}","claimed_at":1000}}"#,
            self.folder
        )
    }
    fn claims_json(&self, tower: &str, tok: &str) -> String {
        format!(r#"{{"claims":[{}]}}"#, self.claim_json(tower, tok))
    }
    fn conflict_json(&self, tower: &str) -> String {
        format!(
            r#"{{"error":"folder_claimed","message":"held","claim":{{"place_key":"{}","tower_id":"{tower}"}}}}"#,
            self.folder
        )
    }
    fn symlink_token(&self) -> PathBuf {
        let link = self.p.dir.join("controller.token");
        fs::create_dir_all(&self.p.dir).unwrap();
        let _ = fs::remove_file(&link);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&self.tok, &link).unwrap();
        link
    }
}
impl Drop for TabFixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct FixedClock(Cell<i64>);
impl Clock for FixedClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, _: Duration) {}
    fn epoch_ms(&self) -> i64 {
        self.0.get()
    }
}

#[derive(Clone)]
struct FakeHttp {
    calls: Arc<Mutex<Vec<RecordedCall>>>,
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
    fn calls(&self) -> Vec<RecordedCall> {
        self.calls.lock().unwrap().clone()
    }
    fn has(&self, m: &str, path: &str) -> bool {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .any(|(cm, cp, _)| cm == m && cp == path)
    }
}
impl Transport for FakeHttp {
    fn send(
        &self,
        m: &str,
        url: &str,
        _: Option<&str>,
        body: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        let path = url.strip_prefix("http://x").unwrap_or(url);
        self.calls
            .lock()
            .unwrap()
            .push((m.into(), path.into(), body.map(String::from)));
        Ok(self.resps.lock().unwrap().remove(0))
    }
}

struct ScriptedRunner<F> {
    handler: F,
}
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CommandRunner for ScriptedRunner<F> {
    fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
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
fn fail(s: &str) -> CommandOutput {
    CommandOutput {
        code: 1,
        stdout: String::new(),
        stderr: s.into(),
    }
}

fn mk_tower(id: &str, folder: &str) -> Tower {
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
        controller: None,
    }
}

#[test]
fn claim_before_open_retries_own_old_token_and_never_releases_other_towers_claim() {
    let f = TabFixture::new("claim", 10_000);
    let base = mk_tower("sp1", &f.folder);
    let t_json = serde_json::to_string(&base).unwrap();
    let mint = f.mint_json("tok_1");

    // 1. Race lost to sp-other: never releases sp-other's claim, revokes own minted token.
    let http_race = FakeHttp::new(&[
        raw(201, &t_json),
        raw(201, &mint),
        raw(409, &f.conflict_json("sp-other")),
        raw(200, &f.claims_json("sp-other", "tok_o")),
        raw(204, ""),
    ]);
    let err = claim_before_open(&http_race.store(&f.home), &f.p, &base).unwrap_err();
    assert_eq!(err.kind, FolderClaimErrorKind::FolderClaimed);
    assert!(
        !http_race
            .calls()
            .iter()
            .any(|(m, path, _)| m == "DELETE" && path.contains("/claim"))
    );
    assert!(http_race.has("DELETE", "/api/v1/tokens/tok_1"));
    assert!(fs::symlink_metadata(f.p.dir.join("controller.token")).is_err());

    // 2. Own-tower older-token conflict: CAS-releases old token and claims under new token.
    let http_own = FakeHttp::new(&[
        raw(201, &t_json),
        raw(201, &mint),
        raw(409, &f.conflict_json("sp1")),
        raw(200, &f.claims_json("sp1", "tok_old")),
        raw(204, ""),
        raw(200, &f.claim_json("sp1", "tok_1")),
    ]);
    let ticket = claim_before_open(&http_own.store(&f.home), &f.p, &base).unwrap();
    assert!(ticket.minted_here);
    assert_eq!(ticket.token_id.as_deref(), Some("tok_1"));
    assert!(http_own.has(
        "DELETE",
        "/api/v1/towers/sp1/claim?expected_token_id=tok_old"
    ));
}

#[test]
fn rollback_claim_handles_minted_and_reused_tokens_and_folder_claim_context_reads_live_once() {
    let f = TabFixture::new("rb-ctx", 10_000);
    let base = mk_tower("sp1", &f.folder);
    let t_json = serde_json::to_string(&base).unwrap();
    let known = HashMap::new();

    // 1. Lazy live reader runs 0 times when unclaimed and at most once across repeated foreign claims.
    let live_reads = Cell::new(0usize);
    let read_live = || {
        live_reads.set(live_reads.get() + 1);
        None
    };
    let cc = FolderClaimContext::new(&[], &known, &read_live);
    let noop = ScriptedRunner {
        handler: |_: &str, _: &[&str]| fail("unexpected"),
    };
    let http_free = FakeHttp::new(&[raw(200, r#"{"claims":[]}"#)]);
    check_folder_available(
        &f.ctx(&noop),
        &http_free.store(&f.home),
        &f.folder,
        "sp1",
        Some(&cc),
        None,
    )
    .unwrap();
    assert_eq!(live_reads.get(), 0);
    for _ in 0..2 {
        let http_held = FakeHttp::new(&[raw(200, &f.claims_json("sp-other", "tok_o"))]);
        let err = check_folder_available(
            &f.ctx(&noop),
            &http_held.store(&f.home),
            &f.folder,
            "sp1",
            Some(&cc),
            None,
        )
        .unwrap_err();
        assert_eq!(err.kind, FolderClaimErrorKind::FolderClaimed);
    }
    assert_eq!(live_reads.get(), 1);

    // 2. Minted token rollback revokes token and removes controller.token link.
    let link = f.symlink_token();
    let minted_t = ClaimTicket {
        token_file: link.clone(),
        token_id: Some("tok_1".into()),
        minted_here: true,
    };
    let http_rb1 = FakeHttp::new(&[raw(204, "")]);
    rollback_claim(&http_rb1.store(&f.home), &f.p, "sp1", &minted_t, true);
    assert!(http_rb1.has("DELETE", "/api/v1/tokens/tok_1"));
    assert!(fs::symlink_metadata(&link).is_err());

    // 3. Reused token rollback CAS-releases claim, keeps token link, and next claim_before_open re-claims.
    f.symlink_token();
    let reused_t = ClaimTicket {
        token_file: link.clone(),
        token_id: Some("tok_1".into()),
        minted_here: false,
    };
    let http_rb2 = FakeHttp::new(&[raw(204, "")]);
    rollback_claim(&http_rb2.store(&f.home), &f.p, "sp1", &reused_t, true);
    assert!(http_rb2.has("DELETE", "/api/v1/towers/sp1/claim?expected_token_id=tok_1"));
    assert!(
        !http_rb2
            .calls()
            .iter()
            .any(|(m, path, _)| m == "DELETE" && path.starts_with("/api/v1/tokens/"))
    );
    assert!(link.exists());
    let http_re = FakeHttp::new(&[raw(201, &t_json), raw(200, &f.claim_json("sp1", "tok_1"))]);
    assert!(
        !claim_before_open(&http_re.store(&f.home), &f.p, &base)
            .unwrap()
            .minted_here
    );
}
