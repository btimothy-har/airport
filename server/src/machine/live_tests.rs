use super::*;
use crate::agents::sessions::RegisterSessionRequest;
use crate::agents::sessions::store as sessions_store;
use crate::connections::{ConnectionRegistry, PresenceConfig};
use crate::log::RequestLog;
use crate::machine::HerdrFeed;
use crate::restart::InFlightTracker;
use crate::store::{Store, StoreConfig};
use airport_machine::{CoreInfo, Snapshot, StatusState, StreamEvent, TerminalStatus};
use airport_protocol::{
    CreateTowerRequest, FlightEffort, PlaceRef, WorkingCopyKind, WorkingCopyRecord,
};
use http_body_util::BodyExt;
use std::collections::BTreeMap;
use std::sync::Arc;
use tokio::sync::{broadcast, watch};

fn test_state() -> (AppState, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "airport-live-test-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(
        Store::open_for_test(&dir.join("server.db"), &dir, StoreConfig::default()).unwrap(),
    );
    let (events_tx, _) = broadcast::channel(32);
    let (shutdown_tx, _) = watch::channel(false);
    let state = AppState {
        store: Arc::clone(&store),
        events_tx: events_tx.clone(),
        shutdown_tx,
        on_delivery_acked: None,
        request_log: RequestLog::noop(),
        in_flight: InFlightTracker::new(),
        connections: ConnectionRegistry::new(),
        presence: PresenceConfig::default(),
        inbox_notifier: Arc::new(crate::agents::towers::InboxNotifier::new(
            store,
            events_tx,
            crate::agents::towers::store::ClockConfig::default(),
            HerdrFeed::new(),
        )),
        clock: crate::agents::towers::store::ClockConfig::default(),
        herdr: HerdrFeed::new(),
        machine: Arc::new(crate::machine::MachineRuntime::for_tests()),
    };
    (state, dir)
}

fn term(addr: &str, state: TerminalState, status: Option<StatusState>) -> Terminal {
    Terminal {
        address: addr.into(),
        name: None,
        state,
        labels: BTreeMap::new(),
        parent: None,
        foreground: None,
        status: status.map(|s| TerminalStatus {
            app: Some("omp".into()),
            state: s,
        }),
        status_ms: None,
        pid: Some(1),
        argv: vec![],
        cwd: "/w".into(),
        keep: false,
        end: None,
    }
}

fn flight(id: &str, terminal: &str, main: &Path, launched: i64) -> FlightRecord {
    FlightRecord {
        id: id.into(),
        title: id.into(),
        charter: "work".into(),
        repo: PlaceRef {
            key: main.to_string_lossy().into(),
            label: "repo".into(),
            main: main.to_string_lossy().into(),
            folder: None,
        },
        effort: Some(FlightEffort::Med),
        terminal: terminal.into(),
        launched,
        copy: WorkingCopyRecord {
            kind: WorkingCopyKind::Full,
            path: main.join(format!("wt-{id}")).to_string_lossy().into(),
            branch: format!("wt/{id}"),
            base: "origin/main".into(),
            custom: None,
            subfolder: None,
        },
    }
}

async fn err_parts(resp: Response) -> (StatusCode, String, String) {
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    (
        status,
        v["error"].as_str().unwrap_or("").to_string(),
        v["message"].as_str().unwrap_or("").to_string(),
    )
}

#[tokio::test]
async fn live_flight_covers_disconnect_states_and_shared_worktree() {
    let (state, dir) = test_state();
    let repo = dir.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let tower = state
        .store
        .create_tower(
            CreateTowerRequest {
                id: Some("tw_1".into()),
                place_key: repo.to_string_lossy().into(),
                place_path: repo.to_string_lossy().into(),
                repo_label: Some("repo".into()),
                controller_terminal_key: None,
                workspace_id: None,
            },
            &state.events_tx,
        )
        .unwrap();
    let now = now_ms();
    let flights = vec![
        flight("owl-1", "t1", &repo, now),
        flight("wren-2", "t2", &repo, now),
        flight("lark-3", "t3", &repo, now - 200_000),
        flight("hawk-4", "t4", &repo, now),
    ];

    // Disconnected Herdr -> 503 herdr_unavailable
    let (st, code, _) =
        err_parts(live_flight(&state, &tower, &flights, "owl-1", false, false).unwrap_err()).await;
    assert_eq!(
        (st, code.as_str()),
        (StatusCode::SERVICE_UNAVAILABLE, "herdr_unavailable")
    );

    // Connect feed with Live, Starting, Finished, and another Live terminal
    state.herdr.apply_for_test(StreamEvent::Connected(Snapshot {
        core: CoreInfo {
            id: "c1".into(),
            name: "host".into(),
        },
        seq: 1,
        terminals: vec![
            term("t1", TerminalState::Live, Some(StatusState::Idle)),
            term("t2", TerminalState::Live, None),
            term("t3", TerminalState::Finished, None),
            term("t4", TerminalState::Live, Some(StatusState::Working)),
        ],
    }));

    // Unknown flight -> 404 exact CLI wording
    let (st, _, msg) =
        err_parts(live_flight(&state, &tower, &flights, "ghost-9", false, false).unwrap_err())
            .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(msg, "no flight ghost-9");

    // Ended & Starting refusals for controller vs pilot
    for (id, from_flight, expected) in [
        (
            "lark-3",
            false,
            "flight lark-3's session has ended: start it again, on the user's yes",
        ),
        (
            "lark-3",
            true,
            "flight lark-3's session has ended: send it to the controller instead",
        ),
        (
            "wren-2",
            false,
            "flight wren-2 is still starting: try again shortly",
        ),
        (
            "wren-2",
            true,
            "flight wren-2 is still starting: send it to the controller instead",
        ),
    ] {
        let (st, _, msg) =
            err_parts(live_flight(&state, &tower, &flights, id, from_flight, false).unwrap_err())
                .await;
        assert_eq!(st, StatusCode::CONFLICT);
        assert_eq!(msg, expected);
    }

    // Live flight with no shared worktree succeeds
    assert!(live_flight(&state, &tower, &flights, "owl-1", false, false).is_ok());

    // Shared worktree (git worktree root + nested subfolder) refused
    let shared_wt = dir.join("shared-wt");
    let shared_sub = shared_wt.join("sub");
    std::fs::create_dir_all(&shared_sub).unwrap();
    std::fs::write(shared_wt.join(".git"), "gitdir: /tmp/fake\n").unwrap();
    sessions_store::register_session(
        &state.store,
        &state.events_tx,
        "tw_1",
        RegisterSessionRequest {
            key: "tw_1/owl-1@t1".into(),
            terminal: "t1".into(),
            worktree: Some(shared_wt.to_string_lossy().into()),
            omp_session_id: None,
            run_id: None,
        },
    )
    .unwrap();
    sessions_store::register_session(
        &state.store,
        &state.events_tx,
        "tw_1",
        RegisterSessionRequest {
            key: "tw_1/hawk-4@t4".into(),
            terminal: "t4".into(),
            worktree: Some(shared_sub.to_string_lossy().into()),
            omp_session_id: None,
            run_id: None,
        },
    )
    .unwrap();
    let (st, _, msg) =
        err_parts(live_flight(&state, &tower, &flights, "owl-1", false, false).unwrap_err()).await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(
        msg,
        format!(
            "flight owl-1 shares its worktree {} with hawk-4 (t4): bring it to the user",
            shared_wt.display()
        )
    );

    // Cross-tower sharing: redacted for non-Human, revealed for Human
    let other_repo = dir.join("other-repo");
    std::fs::create_dir_all(&other_repo).unwrap();
    state
        .store
        .create_tower(
            CreateTowerRequest {
                id: Some("tw_2".into()),
                place_key: other_repo.to_string_lossy().into(),
                place_path: other_repo.to_string_lossy().into(),
                repo_label: Some("secret-proj".into()),
                controller_terminal_key: None,
                workspace_id: None,
            },
            &state.events_tx,
        )
        .unwrap();
    let shared_sub2 = shared_wt.join("sub2");
    std::fs::create_dir_all(&shared_sub2).unwrap();
    sessions_store::register_session(
        &state.store,
        &state.events_tx,
        "tw_2",
        RegisterSessionRequest {
            key: "tw_2/crow-5@t4".into(),
            terminal: "t4".into(),
            worktree: Some(shared_sub2.to_string_lossy().into()),
            omp_session_id: None,
            run_id: None,
        },
    )
    .unwrap();
    let (_, _, redacted) =
        err_parts(live_flight(&state, &tower, &flights, "owl-1", true, false).unwrap_err()).await;
    assert!(redacted.contains("a flight of another tower"), "{redacted}");
    assert!(
        !redacted.contains("crow-5") && !redacted.contains("secret-proj"),
        "{redacted}"
    );
    let (_, _, revealed) =
        err_parts(live_flight(&state, &tower, &flights, "owl-1", false, true).unwrap_err()).await;
    assert!(
        revealed.contains("crow-5 of the secret-proj tower (t4)"),
        "{revealed}"
    );

    let _ = std::fs::remove_dir_all(&dir);
}
