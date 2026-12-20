use super::controller_command::{CONTROLLER_TEMPLATE, SpacePaths};
use super::folder_claim::FolderClaimError;
use super::give_tower::give_tower;
use super::tower_store::TowerClient;
use super::tower_tab::{CONTROLLER_STARTING_MS, TowerTabContext};
use super::types::{AppSpace, AppTab, AppTerminal};
use crate::SystemClock;
use crate::http::{BaseUrl, RawResponse, RetryPolicy, Transport, TransportError};
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::test_support::FakeClock;
use airport_protocol::{ControllerRecord, CreateTowerRequest, Tower, UpdateTowerRequest};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

struct WalkRoot(PathBuf);
impl WalkRoot {
    fn new() -> Self {
        let ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let raw = std::env::temp_dir().join(format!("airport-walk-{}-{ns}", std::process::id()));
        fs::create_dir_all(&raw).unwrap();
        Self(fs::canonicalize(&raw).unwrap())
    }
}
impl Drop for WalkRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct HerdrState {
    spaces: Vec<AppSpace>,
    terminals: HashMap<String, serde_json::Value>,
    next_id: usize,
    fail_next_split: bool,
    calls: Vec<(String, Vec<String>)>,
}

impl HerdrState {
    fn add_space(&mut self, id: &str, folder: &str) {
        self.next_id += 1;
        let t = format!("t-init-{}", self.next_id);
        let p = format!("p-init-{}", self.next_id);
        let tb = format!("tb-init-{}", self.next_id);
        self.terminals.insert(
            t.clone(),
            serde_json::json!({"status": null, "pid": 100, "foreground": {"name": "zsh", "pid": 100}}),
        );
        self.spaces.push(AppSpace {
            id: id.into(),
            folder: folder.into(),
            machine: Some(None),
            active: false,
            tabs: vec![AppTab {
                id: tb,
                name: "work".into(),
                terminals: vec![AppTerminal {
                    terminal: t,
                    pane: p,
                }],
            }],
        });
    }

    fn set_active(&mut self, id: &str) {
        for s in &mut self.spaces {
            s.active = s.id == id;
        }
    }

    fn count_calls(&self, prog: &str, arg0: &str, arg1: Option<&str>) -> usize {
        self.calls
            .iter()
            .filter(|(p, a)| {
                p == prog
                    && a.first().map(String::as_str) == Some(arg0)
                    && arg1.is_none_or(|v| a.get(1).map(String::as_str) == Some(v))
            })
            .count()
    }
}

struct StatefulHerdr(Arc<Mutex<HerdrState>>);

impl CommandRunner for StatefulHerdr {
    fn run(&self, prog: &str, args: &[&str], opts: RunOptions<'_>) -> CommandOutput {
        if prog == "git" {
            return crate::run::SystemRunner.run(prog, args, opts);
        }
        let mut st = self.0.lock().unwrap();
        st.calls
            .push((prog.into(), args.iter().map(|s| (*s).to_string()).collect()));
        let ok = |s: String| CommandOutput {
            code: 0,
            stdout: s,
            stderr: String::new(),
        };
        match (prog, args.first().copied(), args.get(1).copied()) {
            ("herdr-app", Some("ls"), _) => ok(serde_json::json!({
                "spaces": st.spaces.iter().map(|s| serde_json::json!({
                    "id": s.id,
                    "folder": s.folder,
                    "machine": s.machine,
                    "active": s.active,
                    "tabs": s.tabs.iter().map(|t| serde_json::json!({
                        "id": t.id,
                        "name": t.name,
                        "terminals": t.terminals.iter().map(|e| serde_json::json!({
                            "terminal": e.terminal,
                            "pane": e.pane,
                        })).collect::<Vec<_>>(),
                    })).collect::<Vec<_>>(),
                })).collect::<Vec<_>>(),
            })
            .to_string()),
            ("herdr-app", Some("do"), Some("tab.new")) => {
                let p: serde_json::Value = serde_json::from_str(args[2]).unwrap();
                let sp_id = p["space"].as_str().unwrap();
                st.next_id += 1;
                let tb = format!("tb-{}", st.next_id);
                let term = format!("t-{}", st.next_id);
                let pane = format!("p-{}", st.next_id);
                st.terminals.insert(
                    term.clone(),
                    serde_json::json!({"status": {"app": "omp", "state": "idle"}, "pid": 200, "foreground": {"name": "omp", "pid": 201}}),
                );
                let sp = st.spaces.iter_mut().find(|s| s.id == sp_id).unwrap();
                sp.tabs.push(AppTab {
                    id: tb.clone(),
                    name: p["name"].as_str().unwrap().into(),
                    terminals: vec![AppTerminal {
                        terminal: term.clone(),
                        pane,
                    }],
                });
                ok(serde_json::json!({"tab": tb, "terminal": term}).to_string())
            }
            ("herdr-app", Some("do"), Some("tab.move")) => {
                let p: serde_json::Value = serde_json::from_str(args[2]).unwrap();
                let tb_id = p["id"].as_str().unwrap();
                let idx = p["index"].as_u64().unwrap() as usize;
                for sp in &mut st.spaces {
                    if let Some(pos) = sp.tabs.iter().position(|t| t.id == tb_id) {
                        let tab = sp.tabs.remove(pos);
                        let at = idx.saturating_sub(1).min(sp.tabs.len());
                        sp.tabs.insert(at, tab);
                        break;
                    }
                }
                ok("{}".into())
            }
            ("herdr-app", Some("do"), Some("pane.split")) => {
                if st.fail_next_split {
                    st.fail_next_split = false;
                    return CommandOutput {
                        code: 1,
                        stdout: String::new(),
                        stderr: "split failed".into(),
                    };
                }
                let p: serde_json::Value = serde_json::from_str(args[2]).unwrap();
                let target_pane = p["pane"].as_str().unwrap();
                st.next_id += 1;
                let term = format!("t-sh-{}", st.next_id);
                let pane = format!("p-sh-{}", st.next_id);
                for sp in &mut st.spaces {
                    for tab in &mut sp.tabs {
                        if tab.terminals.iter().any(|e| e.pane == target_pane) {
                            tab.terminals.push(AppTerminal {
                                terminal: term.clone(),
                                pane: pane.clone(),
                            });
                            break;
                        }
                    }
                }
                ok(serde_json::json!({"pane": pane, "terminal": term}).to_string())
            }
            ("herdr-app", Some("do"), Some("pane.focus")) => ok("{}".into()),
            ("hc", Some("ls"), _) => {
                let terms: Vec<_> = st
                    .terminals
                    .keys()
                    .map(|a| serde_json::json!({"address": a, "state": "live"}))
                    .collect();
                ok(serde_json::json!({"terminals": terms}).to_string())
            }
            ("hc", Some("get"), _) => {
                let addr = args[1];
                let info = st
                    .terminals
                    .get(addr)
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({}));
                ok(info.to_string())
            }
            ("hc", Some("send"), _) => {
                let addr = args[2];
                if let Some(info) = st.terminals.get_mut(addr) {
                    *info = serde_json::json!({"status": {"app": "omp", "state": "idle"}, "pid": 200, "foreground": {"name": "omp", "pid": 201}});
                }
                ok("{}".into())
            }
            other => panic!("unexpected command {other:?}"),
        }
    }
}

#[derive(Clone)]
struct StatefulStore {
    towers: Arc<Mutex<HashMap<String, Tower>>>,
    claims: Arc<Mutex<HashMap<String, (String, String)>>>,
    tok_file: PathBuf,
    patches: Arc<Mutex<Vec<String>>>,
}

impl StatefulStore {
    fn new(tok_file: PathBuf) -> Self {
        Self {
            towers: Arc::new(Mutex::new(HashMap::new())),
            claims: Arc::new(Mutex::new(HashMap::new())),
            tok_file,
            patches: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn client(&self, home: &Path) -> TowerClient<Self, SystemClock> {
        TowerClient::with_parts(
            self.clone(),
            SystemClock,
            BaseUrl::Static("http://x".into()),
            None,
            home.into(),
            RetryPolicy {
                window: Duration::ZERO,
                initial_delay: Duration::ZERO,
                max_delay: Duration::ZERO,
            },
        )
    }
}

impl Transport for StatefulStore {
    fn send(
        &self,
        m: &str,
        url: &str,
        _: Option<&str>,
        body: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        let path = url.strip_prefix("http://x").unwrap_or(url);
        let resp = |status: u16, body: String| {
            Ok(RawResponse {
                status,
                reason: String::new(),
                body,
            })
        };
        if m == "GET" && path == "/api/v1/towers" {
            let list: Vec<Tower> = self.towers.lock().unwrap().values().cloned().collect();
            return resp(200, serde_json::json!({"towers": list}).to_string());
        }
        if m == "POST" && path == "/api/v1/towers" {
            let req: CreateTowerRequest = serde_json::from_str(body.unwrap()).unwrap();
            let mut map = self.towers.lock().unwrap();
            if map.contains_key(&req.id) {
                return resp(409, r#"{"error":"conflict","message":"exists"}"#.into());
            }
            let t = Tower {
                id: req.id.clone(),
                place_key: req.place_key,
                place_path: req.place_path,
                repo_label: req.repo_label,
                controller_terminal_key: req.controller_terminal_key,
                taken_from: None,
                reports_enabled: false,
                created_at: 1_000,
                label: None,
                folder: None,
                space_folder: None,
                repo: None,
                controller: None,
            };
            map.insert(req.id, t.clone());
            return resp(201, serde_json::to_string(&t).unwrap());
        }
        if let Some(id) = path.strip_prefix("/api/v1/towers/") {
            if let Some((tid, rest)) = id.split_once('/') {
                if rest == "claim" && m == "POST" {
                    let t = self.towers.lock().unwrap().get(tid).unwrap().clone();
                    let tok_id = format!("tok-{tid}");
                    self.claims
                        .lock()
                        .unwrap()
                        .insert(t.place_key.clone(), (tid.into(), tok_id.clone()));
                    return resp(
                        200,
                        serde_json::json!({
                            "place_key": t.place_key,
                            "tower_id": tid,
                            "token_id": tok_id,
                            "claimed_at": 1000,
                        })
                        .to_string(),
                    );
                }
            } else if m == "GET" {
                return match self.towers.lock().unwrap().get(id) {
                    Some(t) => resp(200, serde_json::to_string(t).unwrap()),
                    None => resp(404, r#"{"error":"not_found","message":"none"}"#.into()),
                };
            } else if m == "PATCH" {
                self.patches.lock().unwrap().push(id.into());
                let req: UpdateTowerRequest = serde_json::from_str(body.unwrap()).unwrap();
                let mut map = self.towers.lock().unwrap();
                let t = map.get_mut(id).unwrap();
                if let Some(l) = req.label {
                    t.label = Some(l);
                }
                if let Some(f) = req.folder {
                    t.folder = Some(f);
                }
                if let Some(sf) = req.space_folder {
                    t.space_folder = Some(sf);
                }
                if let Some(r) = req.repo {
                    t.repo = Some(r);
                }
                if let Some(c) = req.controller {
                    t.controller = Some(ControllerRecord {
                        terminal: c.terminal,
                        tab: c.tab,
                        since: c.since,
                        launched: c.launched,
                    });
                }
                return resp(200, serde_json::to_string(t).unwrap());
            }
        }
        if m == "POST" && path == "/api/v1/tokens" {
            let v: serde_json::Value = serde_json::from_str(body.unwrap()).unwrap();
            let tid = v["tower_id"].as_str().unwrap();
            return resp(
                201,
                serde_json::json!({
                    "token_id": format!("tok-{tid}"),
                    "token_file": self.tok_file.display().to_string(),
                    "role": "controller",
                    "terminal_key": format!("controller:{tid}"),
                })
                .to_string(),
            );
        }
        if m == "GET" && path.starts_with("/api/v1/folder-claims") {
            return resp(200, r#"{"claims":[]}"#.into());
        }
        panic!("unexpected HTTP {m} {path}");
    }
}

fn init_repo(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    for args in [
        &["init", "-b", "main"][..],
        &["config", "user.email", "t@t"],
        &["config", "user.name", "t"],
        &[
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-m",
            "init",
        ],
    ] {
        let mut full = vec!["-C", dir.to_str().unwrap()];
        full.extend_from_slice(args);
        assert_eq!(
            crate::run::SystemRunner
                .run("git", &full, RunOptions::default())
                .code,
            0
        );
    }
}

#[test]
fn open_tower_multi_step_walk_preserves_all_safety_invariants() {
    let walk_root = WalkRoot::new();
    let root = &walk_root.0;
    let install = root.join("install");
    let tpl = install.join(CONTROLLER_TEMPLATE);
    fs::create_dir_all(tpl.parent().unwrap()).unwrap();
    fs::write(&tpl, "controller of {{label}}\n{{scope}}\n").unwrap();
    let home = root.join("state");
    let tok = root.join("tok");
    fs::write(&tok, "secret").unwrap();

    let repo1 = root.join("repo1");
    let repo2 = root.join("repo2");
    let repo_idle = root.join("repo-idle");
    for r in [&repo1, &repo2, &repo_idle] {
        init_repo(r);
    }

    let herdr_state = Arc::new(Mutex::new(HerdrState::default()));
    {
        let mut st = herdr_state.lock().unwrap();
        st.add_space("sp1", repo1.to_str().unwrap());
        st.add_space("sp2", repo2.to_str().unwrap());
        st.add_space("sp-idle", repo_idle.to_str().unwrap());
        st.set_active("sp1");
    }
    let runner = StatefulHerdr(Arc::clone(&herdr_state));
    let store = StatefulStore::new(tok);
    let clock = FakeClock::new(10_000);
    let ctx = TowerTabContext {
        install: &install,
        home: &home,
        user_home: root,
        runner: &runner,
        clock: &clock,
    };

    let tower_panes = |id: &str| -> Vec<AppTerminal> {
        herdr_state
            .lock()
            .unwrap()
            .spaces
            .iter()
            .find(|s| s.id == id)
            .unwrap()
            .tabs
            .iter()
            .find(|t| t.name == "tower")
            .unwrap()
            .terminals
            .clone()
    };

    let assert_invariants = |step: &str, asked: &[&str]| {
        let st = herdr_state.lock().unwrap();
        let towers = store.towers.lock().unwrap();

        for (prog, args) in &st.calls {
            let sub = args.first().map(String::as_str).unwrap_or("");
            let op = args.get(1).map(String::as_str).unwrap_or("");
            assert!(
                !(prog == "hc" && sub == "kill"),
                "{step}: hc kill must never run"
            );
            assert!(
                !(prog == "herdr-app"
                    && sub == "do"
                    && (op == "tab.close" || op == "terminal.park")),
                "{step}: {op} must never run"
            );
        }

        assert!(!towers.contains_key("sp-idle"), "{step}: unasked tower");
        assert!(
            !SpacePaths::new(&home, "sp-idle").unwrap().role.exists(),
            "{step}: unasked role file"
        );
        let idle_sp = st.spaces.iter().find(|s| s.id == "sp-idle").unwrap();
        assert!(
            !idle_sp.tabs.iter().any(|t| t.name == "tower"),
            "{step}: unasked tower tab"
        );

        for id in asked {
            let tower = towers.get(*id).expect(step);
            let ctrl = tower.controller.as_ref().expect(step);
            let sp = st.spaces.iter().find(|s| s.id == *id).unwrap();
            let tower_tabs: Vec<_> = sp.tabs.iter().filter(|t| t.name == "tower").collect();
            assert_eq!(tower_tabs.len(), 1, "{step}: {id} must have 1 tower tab");
            assert_eq!(tower_tabs[0].id, ctrl.tab, "{step}: recorded tab match");
            assert!(
                tower_tabs[0]
                    .terminals
                    .iter()
                    .any(|e| e.terminal == ctrl.terminal),
                "{step}: recorded controller terminal in tower tab"
            );
            let paths = SpacePaths::new(&home, id).unwrap();
            assert!(paths.role.exists(), "{step}: role file kept");
            assert!(
                !paths.dir.join("taken-from").exists(),
                "{step}: taken-from marker must be absent after open"
            );
            let fg = st.terminals[&ctrl.terminal]["foreground"]["name"].as_str();
            assert_eq!(fg, Some("omp"), "{step}: controller terminal must run omp");
        }
    };

    let try_open = || {
        give_tower(
            &ctx,
            &store.client(&home),
            true,
            None::<fn() -> Result<String, FolderClaimError>>,
            None,
            Vec::new,
        )
    };

    // Step 1: First open tower on sp1 (with initial pane.split failing once, then retry).
    herdr_state.lock().unwrap().fail_next_split = true;
    assert!(try_open().is_err(), "split failure must be surfaced");
    let tab_news_after_split_fail =
        herdr_state
            .lock()
            .unwrap()
            .count_calls("herdr-app", "do", Some("tab.new"));
    let splits_before_repair =
        herdr_state
            .lock()
            .unwrap()
            .count_calls("herdr-app", "do", Some("pane.split"));
    try_open().unwrap();
    assert_invariants("step1-retry-after-split-fail", &["sp1"]);
    assert_eq!(
        herdr_state
            .lock()
            .unwrap()
            .count_calls("herdr-app", "do", Some("tab.new")),
        tab_news_after_split_fail,
        "retry after split failure must not open a second controller tab"
    );
    assert_eq!(
        herdr_state
            .lock()
            .unwrap()
            .count_calls("herdr-app", "do", Some("pane.split")),
        splits_before_repair + 1
    );
    let sp1_term_1 = store.towers.lock().unwrap()["sp1"]
        .controller
        .as_ref()
        .unwrap()
        .terminal
        .clone();
    let sp1_panes_1 = tower_panes("sp1");
    assert_eq!(sp1_panes_1.len(), 2);

    // Step 2: Repeat open tower on sp1 -> store unchanged, pane tree unchanged, same terminal.
    let patches_before_2 = store.patches.lock().unwrap().len();
    try_open().unwrap();
    assert_invariants("step2-repeat-sp1", &["sp1"]);
    assert_eq!(store.patches.lock().unwrap().len(), patches_before_2);
    assert_eq!(tower_panes("sp1"), sp1_panes_1);
    assert_eq!(
        store.towers.lock().unwrap()["sp1"]
            .controller
            .as_ref()
            .unwrap()
            .terminal,
        sp1_term_1
    );

    // Step 3: Tower tab moved away from index 0 -> moved back to index 0, pane tree unchanged.
    {
        let mut st = herdr_state.lock().unwrap();
        let sp1 = st.spaces.iter_mut().find(|s| s.id == "sp1").unwrap();
        sp1.tabs.swap(0, 1);
    }
    try_open().unwrap();
    assert_invariants("step3-restore-order", &["sp1"]);
    assert_eq!(herdr_state.lock().unwrap().spaces[0].tabs[0].name, "tower");
    assert_eq!(tower_panes("sp1"), sp1_panes_1);

    // Step 4: Controller exited to own shell after CONTROLLER_STARTING_MS -> relaunched in same terminal.
    let relaunch_ms = 10_000 + CONTROLLER_STARTING_MS + 1_000;
    clock.0.store(relaunch_ms, Ordering::SeqCst);
    herdr_state.lock().unwrap().terminals.insert(
        sp1_term_1.clone(),
        serde_json::json!({"status": null, "pid": 200, "foreground": {"name": "zsh", "pid": 200}}),
    );
    let sends_before_4 = herdr_state.lock().unwrap().count_calls("hc", "send", None);
    try_open().unwrap();
    assert_invariants("step4-relaunch-own-shell", &["sp1"]);
    {
        let st = herdr_state.lock().unwrap();
        let send_calls: Vec<_> = st
            .calls
            .iter()
            .filter(|(p, a)| p == "hc" && a.first().map(String::as_str) == Some("send"))
            .collect();
        assert_eq!(send_calls.len(), sends_before_4 + 1);
        assert_eq!(send_calls.last().unwrap().1[1], "--json");
        assert_eq!(send_calls.last().unwrap().1[2], sp1_term_1);
        assert_eq!(st.terminals[&sp1_term_1]["foreground"]["name"], "omp");
    }
    let ctrl_after_4 = store.towers.lock().unwrap()["sp1"]
        .controller
        .clone()
        .unwrap();
    assert_eq!(ctrl_after_4.terminal, sp1_term_1);
    assert_eq!(ctrl_after_4.launched, relaunch_ms);
    assert_eq!(tower_panes("sp1"), sp1_panes_1);

    // Step 5: Companion shell closed -> next open makes exactly one pane.split and no new tab.
    {
        let mut st = herdr_state.lock().unwrap();
        let sp1 = st.spaces.iter_mut().find(|s| s.id == "sp1").unwrap();
        let tower_tab = sp1.tabs.iter_mut().find(|t| t.name == "tower").unwrap();
        tower_tab.terminals.truncate(1);
    }
    let tab_news_before_5 =
        herdr_state
            .lock()
            .unwrap()
            .count_calls("herdr-app", "do", Some("tab.new"));
    let splits_before_5 =
        herdr_state
            .lock()
            .unwrap()
            .count_calls("herdr-app", "do", Some("pane.split"));
    try_open().unwrap();
    assert_invariants("step5-close-shell", &["sp1"]);
    assert_eq!(
        herdr_state
            .lock()
            .unwrap()
            .count_calls("herdr-app", "do", Some("tab.new")),
        tab_news_before_5
    );
    assert_eq!(
        herdr_state
            .lock()
            .unwrap()
            .count_calls("herdr-app", "do", Some("pane.split")),
        splits_before_5 + 1
    );
    assert_eq!(tower_panes("sp1").len(), 2);

    // Step 6: Tower tab closed -> remade once in sp1.
    {
        let mut st = herdr_state.lock().unwrap();
        let sp1 = st.spaces.iter_mut().find(|s| s.id == "sp1").unwrap();
        sp1.tabs.retain(|t| t.name != "tower");
    }
    try_open().unwrap();
    assert_invariants("step6-closed-tab-remade", &["sp1"]);
    let sp1_tabs_before_sp2 = herdr_state.lock().unwrap().spaces[0].tabs.clone();

    // Step 7: Open tower on sp2 -> sp1 untouched, sp-idle untouched.
    herdr_state.lock().unwrap().set_active("sp2");
    try_open().unwrap();
    assert_invariants("step7-open-sp2", &["sp1", "sp2"]);
    assert_eq!(
        herdr_state.lock().unwrap().spaces[0].tabs,
        sp1_tabs_before_sp2
    );
}
