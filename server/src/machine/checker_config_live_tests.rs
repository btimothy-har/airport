use std::fs;
use std::time::Duration;

use serde_json::{Value, json};

use super::live_tests::{LiveRig, start_provider, tool};
use super::{CheckOutcome, collect_check, start_check};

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
