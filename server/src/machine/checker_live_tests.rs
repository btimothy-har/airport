use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::collect_tests::{SandboxRunner, run_sandbox_git};
use super::tests::sample_schema;
use super::{
    CheckOutcome, CheckRequest, changed_files, collect_check, snapshot_worktree, start_check,
};
use crate::machine::plan_checks::CHECKER_TOOLS;
use crate::machine::test_support::unique_temp_dir;
use airport_machine::host::env_of;
use airport_machine::{
    HerdrClient, HerdrEndpoint, HerdrError, RpcErrorKind, RunTerminal, TerminalState,
};
use axum::{
    Router,
    body::Bytes,
    extract::State,
    http::{HeaderValue, header},
    response::{IntoResponse, Response},
    routing::any,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;

#[derive(Clone)]
enum ScriptReply {
    Text(String),
    Tool { name: String, input: Value },
}

struct StandInState {
    script: Vec<ScriptReply>,
    index: AtomicUsize,
    requests: Arc<Mutex<Vec<Value>>>,
}

struct StandInProvider {
    url: String,
    requests: Arc<Mutex<Vec<Value>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for StandInProvider {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn handle_provider(State(state): State<Arc<StandInState>>, body: Bytes) -> Response {
    let req: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let req_idx = {
        let mut guard = state.requests.lock().unwrap();
        guard.push(req.clone());
        guard.len()
    };

    let tools = req.get("tools").and_then(Value::as_array);
    let reply = if tools.is_some_and(|t| !t.is_empty()) {
        let i = state.index.fetch_add(1, Ordering::Relaxed);
        state.script[i.min(state.script.len() - 1)].clone()
    } else {
        ScriptReply::Text("ok".into())
    };
    let model = req
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("claude-sonnet-4-5");

    let (block, delta, stop) = match reply {
        ScriptReply::Tool { name, input } => {
            let resolved = tools
                .and_then(|arr| {
                    arr.iter().find_map(|t| {
                        let raw = t.get("name")?.as_str()?;
                        (raw.trim_start_matches('_') == name).then(|| raw.to_string())
                    })
                })
                .unwrap_or(name);
            (
                json!({"type":"tool_use","id":format!("toolu_{req_idx}"),"name":resolved,"input":{}}),
                json!({"type":"input_json_delta","partial_json":input.to_string()}),
                "tool_use",
            )
        }
        ScriptReply::Text(text) => (
            json!({"type":"text","text":""}),
            json!({"type":"text_delta","text":text}),
            "end_turn",
        ),
    };

    let sse = [
        ("message_start", json!({"type":"message_start","message":{"id":format!("msg_{req_idx}"),"type":"message","role":"assistant","model":model,"content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}}})),
        ("content_block_start", json!({"type":"content_block_start","index":0,"content_block":block})),
        ("content_block_delta", json!({"type":"content_block_delta","index":0,"delta":delta})),
        ("content_block_stop", json!({"type":"content_block_stop","index":0})),
        ("message_delta", json!({"type":"message_delta","delta":{"stop_reason":stop,"stop_sequence":null},"usage":{"output_tokens":5}})),
        ("message_stop", json!({"type":"message_stop"})),
    ]
    .iter()
    .map(|(k, v)| format!("event: {k}\ndata: {v}\n\n"))
    .collect::<String>();
    let mut resp = sse.into_response();
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream"),
    );
    resp
}

async fn start_provider(script: Vec<ScriptReply>) -> StandInProvider {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let state = Arc::new(StandInState {
        script,
        index: AtomicUsize::new(0),
        requests: Arc::clone(&requests),
    });
    let app = Router::new()
        .fallback(any(handle_provider))
        .with_state(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    StandInProvider {
        url: format!("http://{addr}"),
        requests,
        task,
    }
}

fn find_pinned_omp_dir() -> Option<PathBuf> {
    let pinned = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/omp/node_modules/.bin");
    pinned.join("omp").is_file().then_some(pinned)
}

struct LiveRig {
    root: PathBuf,
    path_env: String,
    session: String,
    client: HerdrClient,
}

impl LiveRig {
    fn start() -> Option<Self> {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let require = std::env::var("AIRPORT_REQUIRE_HERDR").ok().as_deref() == Some("1");
        let host_path = std::env::var("PATH").unwrap_or_default();
        let has_hc = Command::new("hc")
            .arg("--version")
            .env_clear()
            .env("PATH", &host_path)
            .output()
            .is_ok_and(|o| o.status.success());
        let Some(omp_dir) = find_pinned_omp_dir().filter(|_| has_hc) else {
            assert!(
                !require,
                "AIRPORT_REQUIRE_HERDR=1 but hc or pinned omp (server/target/omp) is missing"
            );
            eprintln!("skipping live checker test: hc or pinned omp not found");
            return None;
        };
        let path_env = format!("{}:{host_path}", omp_dir.display());
        let root = unique_temp_dir("chk");
        for sub in [
            "home", "state", "config", "data", "run", "cache", "tmp", "omp", "cfg", "runs", "repo",
        ] {
            fs::create_dir_all(root.join(sub)).unwrap();
        }
        fs::write(
            root.join("omp/config.yml"),
            "setupVersion: 2\nstartup:\n  setupWizard: false\n",
        )
        .unwrap();

        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let session = format!("c{}{n}", std::process::id() % 10_000);
        let rig = Self {
            root: root.clone(),
            path_env,
            session: session.clone(),
            client: HerdrClient::new(HerdrEndpoint::from_socket(
                root.join(format!("run/herdr-core/{session}.sock")),
            )),
        };
        let out = rig.hc(&["server", "start"]);
        assert!(
            out.status.success(),
            "hc server start failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        Some(rig)
    }

    fn hc(&self, args: &[&str]) -> Output {
        let mut cmd = Command::new("hc");
        cmd.args(args)
            .env_clear()
            .env("PATH", &self.path_env)
            .env("SHELL", "/bin/sh")
            .env("HC_SESSION", &self.session)
            .env("ANTHROPIC_API_KEY", "test-key");
        for (k, sub) in [
            ("HOME", "home"),
            ("TMPDIR", "tmp"),
            ("XDG_STATE_HOME", "state"),
            ("XDG_CONFIG_HOME", "config"),
            ("XDG_DATA_HOME", "data"),
            ("XDG_RUNTIME_DIR", "run"),
            ("XDG_CACHE_HOME", "cache"),
            ("PI_CODING_AGENT_DIR", "omp"),
            ("PI_CONFIG_DIR", "cfg"),
        ] {
            cmd.env(k, self.root.join(sub));
        }
        cmd.output().expect("spawn hc")
    }

    fn init_repo(&self) -> (PathBuf, String) {
        let repo = self.root.join("repo");
        run_sandbox_git(&repo, &["init", "-q"]);
        fs::write(repo.join("hello.txt"), "world\n").unwrap();
        run_sandbox_git(&repo, &["add", "hello.txt"]);
        run_sandbox_git(&repo, &["commit", "-q", "-m", "initial"]);
        let head = run_sandbox_git(&repo, &["rev-parse", "HEAD"]);
        (repo, head)
    }

    fn request(&self, repo: &Path, provider_url: &str) -> CheckRequest {
        CheckRequest {
            worktree: repo.to_path_buf(),
            run_dir: self.root.join("runs"),
            check_id: None,
            instructions: "Read hello.txt, run a command, and yield your verdict.".into(),
            schema: sample_schema(),
            tools: CHECKER_TOOLS.map(String::from).to_vec(),
            model: None,
            config: Some(
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../omp-session/checker/checker.yml"),
            ),
            labels: BTreeMap::new(),
            env: BTreeMap::from([("ANTHROPIC_BASE_URL".into(), provider_url.to_string())]),
        }
    }

    fn server_env(&self) -> std::collections::HashMap<String, String> {
        env_of(&[("PATH", &self.path_env), ("SHELL", "/bin/sh")])
    }
}

impl Drop for LiveRig {
    fn drop(&mut self) {
        let _ = self.hc(&["server", "stop"]);
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn tool(name: &str, input: Value) -> ScriptReply {
    ScriptReply::Tool {
        name: name.into(),
        input,
    }
}

async fn run_to_outcome(
    rig: &LiveRig,
    repo: &Path,
    script: Vec<ScriptReply>,
) -> (CheckOutcome, Arc<Mutex<Vec<Value>>>) {
    let provider = start_provider(script).await;
    let handle = start_check(
        &rig.client,
        &rig.request(repo, &provider.url),
        &rig.server_env(),
    )
    .await
    .unwrap();
    let waited = rig
        .client
        .wait_terminal(&handle.terminal, Duration::from_secs(60))
        .await
        .unwrap();
    assert!(waited.ended, "checker terminal did not finish");
    let outcome = collect_check(&rig.client, &handle).await.unwrap();
    (outcome, Arc::clone(&provider.requests))
}

#[tokio::test]
async fn live_checker_reads_file_runs_command_and_collects_valid_report() {
    let Some(rig) = LiveRig::start() else { return };
    let (repo, _) = rig.init_repo();
    let (outcome, requests) = run_to_outcome(
        &rig,
        &repo,
        vec![
            tool(
                "read",
                json!({"path": "hello.txt", "i": "Reading hello.txt"}),
            ),
            tool(
                "bash",
                json!({"command": "echo $((6*7))_ran; env | grep -E '^(AIRPORT_|HC_|HERDR_)' || echo ENV_CLEAN", "i": "Running check command"}),
            ),
            tool(
                "yield",
                json!({"data": {"verdict": "pass", "summary": "read and ran"}}),
            ),
        ],
    )
    .await;

    assert_eq!(
        outcome,
        CheckOutcome::Report(json!({"verdict": "pass", "summary": "read and ran"}))
    );
    let final_req = requests.lock().unwrap().last().unwrap().to_string();
    assert!(
        final_req.contains("world")
            && final_req.contains("42_ran")
            && final_req.contains("ENV_CLEAN")
    );
}

#[tokio::test]
async fn live_checker_recovers_from_misfit_and_fails_with_reason_when_never_fitting() {
    let Some(rig) = LiveRig::start() else { return };
    let (repo, _) = rig.init_repo();

    let (retry, _) = run_to_outcome(
        &rig,
        &repo,
        vec![
            tool("yield", json!({"data": {"verdict": "bogus"}})),
            tool(
                "yield",
                json!({"data": {"verdict": "pass", "summary": "fixed"}}),
            ),
        ],
    )
    .await;
    assert_eq!(
        retry,
        CheckOutcome::Report(json!({"verdict": "pass", "summary": "fixed"}))
    );

    for (label, script, expected_sub) in [
        (
            "invalid yield",
            vec![tool("yield", json!({"data": {"verdict": "pass"}}))],
            "summary",
        ),
        (
            "no yield",
            vec![ScriptReply::Text("just prose".into())],
            "yield",
        ),
    ] {
        let (outcome, _) = run_to_outcome(&rig, &repo, script).await;
        assert!(
            matches!(
                outcome,
                CheckOutcome::Failed { exit_code: Some(4), ref reason } if reason.contains(expected_sub)
            ),
            "{label}: unexpected outcome {outcome:?}"
        );
    }
}

#[tokio::test]
async fn live_checker_collects_unattended_finish_removes_terminal_and_touches_no_sibling() {
    let Some(rig) = LiveRig::start() else { return };
    let (repo, _) = rig.init_repo();

    let sibling = rig
        .client
        .run_terminal(&RunTerminal {
            argv: vec![
                "/bin/sh".into(),
                "-c".into(),
                "printf 'SIBLING_READY\\n'; sleep 60".into(),
            ],
            cwd: Some(repo.to_string_lossy().into_owned()),
            ..Default::default()
        })
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;

    let provider = start_provider(vec![tool(
        "yield",
        json!({"data": {"verdict": "pass", "summary": "unattended"}}),
    )])
    .await;
    let handle = start_check(
        &rig.client,
        &rig.request(&repo, &provider.url),
        &rig.server_env(),
    )
    .await
    .unwrap();

    // Wait for completion without calling collect_check or terminal.wait.
    let deadline = Instant::now() + Duration::from_secs(60);
    let finished = loop {
        let t = rig.client.get_terminal(&handle.terminal).await.unwrap();
        if t.state == TerminalState::Finished {
            break t;
        }
        assert!(Instant::now() < deadline, "checker did not finish");
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    assert_eq!(finished.parent, None);

    assert_eq!(
        collect_check(&rig.client, &handle).await.unwrap(),
        CheckOutcome::Report(json!({"verdict": "pass", "summary": "unattended"}))
    );
    assert!(matches!(
        rig.client.get_terminal(&handle.terminal).await,
        Err(HerdrError::Rpc {
            kind: RpcErrorKind::NotFound,
            ..
        })
    ));

    let sib_now = rig.client.get_terminal(&sibling.address).await.unwrap();
    assert_eq!(sib_now.state, TerminalState::Live);
    let sibling_out = rig.client.read_terminal(&sibling.address, 0).await.unwrap();
    assert_eq!(sibling_out.text.trim(), "SIBLING_READY");
    let _ = rig
        .client
        .end_terminal(&sibling.address, Duration::from_secs(5))
        .await;
}

#[tokio::test]
async fn live_checker_reports_clean_run_unchanged_and_tracked_edit_as_changed() {
    let Some(rig) = LiveRig::start() else { return };
    let (repo, _) = rig.init_repo();
    let before = snapshot_worktree(&repo, &SandboxRunner).unwrap();

    let (clean, _) = run_to_outcome(
        &rig,
        &repo,
        vec![
            tool(
                "read",
                json!({"path": "hello.txt", "i": "Reading hello.txt"}),
            ),
            tool(
                "yield",
                json!({"data": {"verdict": "pass", "summary": "clean"}}),
            ),
        ],
    )
    .await;
    assert_eq!(
        clean,
        CheckOutcome::Report(json!({"verdict": "pass", "summary": "clean"}))
    );
    assert!(
        changed_files(&repo, &before, &SandboxRunner)
            .unwrap()
            .is_empty()
    );

    let (dirty, _) = run_to_outcome(
        &rig,
        &repo,
        vec![
            tool(
                "bash",
                json!({"command": "echo mutated >> hello.txt", "i": "Mutating tracked file"}),
            ),
            tool(
                "yield",
                json!({"data": {"verdict": "pass", "summary": "edited"}}),
            ),
        ],
    )
    .await;
    assert_eq!(
        dirty,
        CheckOutcome::Report(json!({"verdict": "pass", "summary": "edited"}))
    );
    assert_eq!(
        changed_files(&repo, &before, &SandboxRunner).unwrap(),
        ["hello.txt"]
    );
}

#[tokio::test]
async fn live_checker_config_overlay_overrides_contrary_user_settings() {
    let Some(rig) = LiveRig::start() else { return };
    let (repo, _) = rig.init_repo();
    fs::write(
        rig.root.join("omp/config.yml"),
        concat!(
            "setupVersion: 2\n",
            "startup:\n  setupWizard: false\n",
            "bash:\n  enabled: false\n",
            "grep:\n  enabled: false\n",
            "glob:\n  enabled: false\n",
            "plan:\n  defaultOnStartup: true\n",
            "goal:\n  enabled: true\n",
            "dev:\n  autoqa: true\n",
        ),
    )
    .unwrap();

    let provider = start_provider(vec![
        tool(
            "grep",
            json!({"pattern": "world", "i": "Searching for world"}),
        ),
        tool("glob", json!({"path": "*.txt"})),
        tool(
            "bash",
            json!({"command": "echo OVERLAY_OK", "i": "Running bash"}),
        ),
        tool(
            "yield",
            json!({"data": {"verdict": "pass", "summary": "overlay worked"}}),
        ),
    ])
    .await;
    let mut req = rig.request(&repo, &provider.url);
    req.env.insert("PI_AUTO_QA".into(), "1".into());
    let handle = start_check(&rig.client, &req, &rig.server_env())
        .await
        .unwrap();
    let waited = rig
        .client
        .wait_terminal(&handle.terminal, Duration::from_secs(60))
        .await
        .unwrap();
    assert!(waited.ended, "checker terminal did not finish");
    let outcome = collect_check(&rig.client, &handle).await.unwrap();
    assert_eq!(
        outcome,
        CheckOutcome::Report(json!({"verdict": "pass", "summary": "overlay worked"}))
    );

    let reqs = provider.requests.lock().unwrap();
    let mut tool_names: Vec<String> = reqs[0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t.get("name").and_then(Value::as_str).map(String::from))
        .collect();
    tool_names.sort();
    assert_eq!(tool_names, ["bash", "glob", "grep", "read", "yield"]);
    let tool_results: Vec<&Value> = reqs.last().unwrap()["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m.get("content").and_then(Value::as_array))
        .flatten()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_result"))
        .collect();
    assert!(tool_results.len() >= 3, "expected grep, glob, bash results");
    for r in &tool_results {
        assert_ne!(
            r.get("is_error").and_then(Value::as_bool),
            Some(true),
            "{r}"
        );
    }
    let joined = Value::Array(tool_results.into_iter().cloned().collect()).to_string();
    assert!(
        joined.contains("world"),
        "grep result missing world: {joined}"
    );
    assert!(
        joined.contains("hello.txt"),
        "glob result missing hello.txt: {joined}"
    );
    assert!(
        joined.contains("OVERLAY_OK"),
        "bash result missing OVERLAY_OK: {joined}"
    );
}
