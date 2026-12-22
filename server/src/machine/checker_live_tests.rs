use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use airport_machine::run::SystemRunner;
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

use super::{
    CheckOutcome, CheckRequest, collect_check, files_unchanged, snapshot_worktree, start_check,
};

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
    if pinned.join("omp").is_file() {
        return Some(pinned);
    }
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).find(|dir| dir.join("omp").is_file())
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
        let has_hc = Command::new("hc")
            .arg("--version")
            .output()
            .is_ok_and(|o| o.status.success());
        let Some(omp_dir) = find_pinned_omp_dir().filter(|_| has_hc) else {
            assert!(
                !require,
                "AIRPORT_REQUIRE_HERDR=1 but hc or pinned omp is missing"
            );
            eprintln!("skipping live checker test: hc or pinned omp not found");
            return None;
        };
        let path_env = format!(
            "{}:{}",
            omp_dir.display(),
            std::env::var("PATH").unwrap_or_default()
        );
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let root = PathBuf::from(format!("/tmp/chk-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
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
        let git = |args: &[&str]| {
            let out = Command::new("git")
                .args(args)
                .current_dir(&repo)
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .output()
                .expect("spawn git");
            assert!(
                out.status.success(),
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        git(&["init", "-q"]);
        fs::write(repo.join("hello.txt"), "world\n").unwrap();
        git(&["add", "hello.txt"]);
        git(&["commit", "-q", "-m", "initial"]);
        let head = git(&["rev-parse", "HEAD"]);
        (repo, head)
    }

    fn request(&self, repo: &Path, provider_url: &str) -> CheckRequest {
        CheckRequest {
            worktree: repo.to_path_buf(),
            run_dir: self.root.join("runs"),
            instructions: "Read hello.txt, run echo ok, and yield your verdict.".into(),
            schema: super::tests::sample_schema(),
            tools: vec!["read".into(), "bash".into()],
            model: None,
            labels: BTreeMap::from([("airport.role".into(), "checker".into())]),
            env: BTreeMap::from([("ANTHROPIC_BASE_URL".into(), provider_url.to_string())]),
        }
    }
}

impl Drop for LiveRig {
    fn drop(&mut self) {
        let _ = self.hc(&["server", "stop"]);
        let _ = fs::remove_dir_all(&self.root);
    }
}

async fn wait_until_finished(client: &HerdrClient, terminal: &str, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    loop {
        if client.get_terminal(terminal).await.unwrap().state == TerminalState::Finished {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "terminal {terminal} did not finish within {timeout:?}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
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
    let handle = start_check(&rig.client, &rig.request(repo, &provider.url))
        .await
        .unwrap();
    wait_until_finished(&rig.client, &handle.terminal, Duration::from_secs(60)).await;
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
                json!({"command": "echo checker_ran_ok", "i": "Running check command"}),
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
    let reqs = requests.lock().unwrap();
    assert!(reqs.len() >= 3);
    let final_req = reqs.last().unwrap().to_string();
    assert!(final_req.contains("world") && final_req.contains("checker_ran_ok"));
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

    let (bad, _) = run_to_outcome(
        &rig,
        &repo,
        vec![tool("yield", json!({"data": {"verdict": "pass"}}))],
    )
    .await;
    match bad {
        CheckOutcome::Failed { exit_code, reason } => {
            assert_eq!(exit_code, Some(4));
            assert!(
                reason.contains("schema") || reason.contains("summary"),
                "{reason}"
            );
        }
        other => panic!("expected Failed, got {other:?}"),
    }

    let (plain, _) =
        run_to_outcome(&rig, &repo, vec![ScriptReply::Text("just prose".into())]).await;
    match plain {
        CheckOutcome::Failed { exit_code, reason } => {
            assert_eq!(exit_code, Some(4));
            assert!(reason.contains("yield"), "{reason}");
        }
        other => panic!("expected Failed, got {other:?}"),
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
    let handle = start_check(&rig.client, &rig.request(&repo, &provider.url))
        .await
        .unwrap();
    wait_until_finished(&rig.client, &handle.terminal, Duration::from_secs(60)).await;
    let finished = rig.client.get_terminal(&handle.terminal).await.unwrap();
    assert_eq!(
        (finished.state, finished.parent),
        (TerminalState::Finished, None)
    );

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

    let sibling_out = rig
        .client
        .read_terminal(&sibling.address, 20)
        .await
        .unwrap();
    assert_eq!(sibling_out.text.trim(), "SIBLING_READY");
    let _ = rig
        .client
        .end_terminal(&sibling.address, Duration::from_secs(5))
        .await;
}

#[tokio::test]
async fn live_checker_reports_clean_run_unchanged_and_tracked_edit_as_changed() {
    let Some(rig) = LiveRig::start() else { return };
    let (repo, head) = rig.init_repo();
    let before = snapshot_worktree(&repo, &head, &SystemRunner).unwrap();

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
    assert!(files_unchanged(&repo, &before, &SystemRunner).unwrap());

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
    assert!(!files_unchanged(&repo, &before, &SystemRunner).unwrap());
}
