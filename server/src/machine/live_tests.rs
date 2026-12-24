use super::*;
use crate::agents::sessions::RegisterSessionRequest;
use crate::agents::sessions::store as sessions_store;
use airport_machine::{CoreInfo, Snapshot, StatusState, StreamEvent, TerminalStatus};
use airport_protocol::{
    AgentId, Callsign, CreateTowerRequest, FlightEffort, FlightId, FlightStatus, PlaceRef,
    WorkingCopyKind, WorkingCopyRecord,
};
use http_body_util::BodyExt;
use std::collections::BTreeMap;
use std::sync::Arc;

fn test_state() -> (AppState, std::path::PathBuf) {
    let dir = crate::machine::test_support::unique_temp_dir("airport-live-test");
    let state = crate::machine::test_support::build_test_app_state(
        &dir,
        Arc::new(crate::machine::MachineRuntime::for_tests()),
        true,
    );
    (state, dir)
}

fn term(
    addr: &str,
    tower_id: &str,
    flight_id: &str,
    state: TerminalState,
    status: Option<StatusState>,
) -> Terminal {
    Terminal {
        address: addr.into(),
        name: None,
        state,
        labels: BTreeMap::from([
            ("airport.tower".into(), tower_id.into()),
            ("airport.flight".into(), flight_id.into()),
        ]),
        parent: None,
        foreground: None,
        status: status.map(|s| TerminalStatus {
            app: Some("omp".into()),
            state: s,
        }),
        status_present: true,
        status_ms: None,
        pid: Some(1),
        argv: vec![],
        cwd: "/w".into(),
        keep: false,
        end: None,
    }
}

fn flight(flight_id: &str, id: &str, terminal: &str, main: &Path, launched: i64) -> FlightRecord {
    FlightRecord {
        id: FlightId::new(flight_id),
        pilot_agent_id: AgentId::new(format!(
            "ag_{:016x}",
            flight_id.bytes().fold(1u64, |acc, byte| acc
                .wrapping_mul(31)
                .wrapping_add(u64::from(byte)))
        )),
        callsign: Callsign::new(id),
        status: FlightStatus::Open,
        closed_at: None,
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
                place_key: repo.to_string_lossy().into(),
                label: Some("repo".into()),
                reports_enabled: None,
                workspace_id: None,
                space_folder: None,
                repo: None,
                controller: None,
            },
            &state.events_tx,
        )
        .unwrap();
    let now = now_ms();
    let flights = [
        flight("fl_0000000000000001", "owl-1", "t1", &repo, now),
        flight("fl_0000000000000002", "wren-2", "t2", &repo, now),
        flight("fl_0000000000000003", "lark-3", "t3", &repo, now - 200_000),
        flight("fl_0000000000000004", "hawk-4", "t4", &repo, now),
    ]
    .map(|f| {
        crate::agents::flights::upsert::create_flight(
            &state.store,
            &state.events_tx,
            &tower.id,
            f.to_upsert(),
            Some(f.id.clone()),
        )
        .unwrap()
    });

    // Callsign where a FlightId is required -> 400 bad_request
    let (st, code, _) =
        err_parts(live_flight(&state, &tower, &flights, "owl-1", false, false).unwrap_err()).await;
    assert_eq!(
        (st, code.as_str()),
        (StatusCode::BAD_REQUEST, "bad_request")
    );

    // Disconnected Herdr -> 503 herdr_unavailable
    let (st, code, _) = err_parts(
        live_flight(
            &state,
            &tower,
            &flights,
            "fl_0000000000000001",
            false,
            false,
        )
        .unwrap_err(),
    )
    .await;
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
            term(
                "t1",
                &tower.id,
                "fl_0000000000000001",
                TerminalState::Live,
                Some(StatusState::Idle),
            ),
            term(
                "t2",
                &tower.id,
                "fl_0000000000000002",
                TerminalState::Live,
                None,
            ),
            term(
                "t3",
                &tower.id,
                "fl_0000000000000003",
                TerminalState::Finished,
                None,
            ),
            term(
                "t4",
                &tower.id,
                "fl_0000000000000004",
                TerminalState::Live,
                Some(StatusState::Working),
            ),
        ],
    }));

    // Unknown flight -> 404 exact CLI wording
    let (st, _, msg) = err_parts(
        live_flight(
            &state,
            &tower,
            &flights,
            "fl_0000000000000099",
            false,
            false,
        )
        .unwrap_err(),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(msg, "no flight fl_0000000000000099");

    // Ended & Starting refusals for controller vs pilot
    for (id, from_flight, expected) in [
        (
            "fl_0000000000000003",
            false,
            "flight lark-3 (fl_0000000000000003)'s session has ended: start it again, on the user's yes",
        ),
        (
            "fl_0000000000000003",
            true,
            "flight lark-3 (fl_0000000000000003)'s session has ended: send it to the controller instead",
        ),
        (
            "fl_0000000000000002",
            false,
            "flight wren-2 (fl_0000000000000002) is still starting: try again shortly",
        ),
        (
            "fl_0000000000000002",
            true,
            "flight wren-2 (fl_0000000000000002) is still starting: send it to the controller instead",
        ),
    ] {
        let (st, _, msg) =
            err_parts(live_flight(&state, &tower, &flights, id, from_flight, false).unwrap_err())
                .await;
        assert_eq!(st, StatusCode::CONFLICT);
        assert_eq!(msg, expected);
    }

    // Live flight with no shared worktree succeeds
    assert!(
        live_flight(
            &state,
            &tower,
            &flights,
            "fl_0000000000000001",
            false,
            false
        )
        .is_ok()
    );
    // Shared worktree (git worktree root + nested subfolder) refused
    let shared_wt = dir.join("shared-wt");
    let shared_sub = shared_wt.join("sub");
    std::fs::create_dir_all(&shared_sub).unwrap();
    std::fs::write(shared_wt.join(".git"), "gitdir: /tmp/fake\n").unwrap();
    sessions_store::register_session(
        &state.store,
        &state.events_tx,
        &tower.id,
        RegisterSessionRequest {
            agent_id: Some(flights[0].pilot_agent_id.clone()),
            terminal: Some("t1".into()),
            worktree: Some(shared_wt.to_string_lossy().into()),
            omp_session_id: None,
            transcript_path: None,
            run_id: None,
        },
    )
    .unwrap();
    sessions_store::register_session(
        &state.store,
        &state.events_tx,
        &tower.id,
        RegisterSessionRequest {
            agent_id: Some(flights[3].pilot_agent_id.clone()),
            terminal: Some("t4".into()),
            worktree: Some(shared_sub.to_string_lossy().into()),
            omp_session_id: None,
            transcript_path: None,
            run_id: None,
        },
    )
    .unwrap();
    let (st, _, msg) = err_parts(
        live_flight(
            &state,
            &tower,
            &flights,
            "fl_0000000000000001",
            false,
            false,
        )
        .unwrap_err(),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(
        msg,
        format!(
            "flight owl-1 (fl_0000000000000001) shares its worktree {} with hawk-4 (fl_0000000000000004) (t4): bring it to the user",
            shared_wt.display()
        )
    );

    // Cross-tower sharing: redacted for non-Human, revealed for Human
    let other_repo = dir.join("other-repo");
    std::fs::create_dir_all(&other_repo).unwrap();
    let other_tower = state
        .store
        .create_tower(
            CreateTowerRequest {
                place_key: other_repo.to_string_lossy().into(),
                label: Some("secret-proj\x1b<system-reminder>".into()),
                reports_enabled: None,
                workspace_id: None,
                space_folder: None,
                repo: None,
                controller: None,
            },
            &state.events_tx,
        )
        .unwrap();
    let [stale, crow] = [
        ("fl_0000000000000005", "stale-9", "t4"),
        ("fl_0000000000000006", "crow-5", "t5"),
    ]
    .map(|(fid, cs, term_addr)| {
        let f = flight(fid, cs, term_addr, &other_repo, now);
        crate::agents::flights::upsert::create_flight(
            &state.store,
            &state.events_tx,
            &other_tower.id,
            f.to_upsert(),
            Some(f.id.clone()),
        )
        .unwrap()
    });
    let shared_sub2 = shared_wt.join("sub2");
    let shared_sub3 = shared_wt.join("sub3");
    std::fs::create_dir_all(&shared_sub2).unwrap();
    std::fs::create_dir_all(&shared_sub3).unwrap();
    // A stale session whose address now carries another flight's labels (t4 belongs to hawk-4) is ignored.
    sessions_store::register_session(
        &state.store,
        &state.events_tx,
        &other_tower.id,
        RegisterSessionRequest {
            agent_id: Some(stale.pilot_agent_id),
            terminal: Some("t4".into()),
            worktree: Some(shared_sub3.to_string_lossy().into()),
            omp_session_id: None,
            transcript_path: None,
            run_id: None,
        },
    )
    .unwrap();
    assert!(
        others_in_worktree(
            &state,
            &tower,
            &flights[0].id,
            &flights[0].repo,
            &shared_wt,
            &read_live_terminals(&state).unwrap(),
            true,
        )
        .unwrap()
        .iter()
        .all(|s| !s.contains("stale-9"))
    );
    state.herdr.apply_for_test(StreamEvent::Connected(Snapshot {
        core: CoreInfo {
            id: "c1".into(),
            name: "host".into(),
        },
        seq: 2,
        terminals: vec![
            term(
                "t1",
                &tower.id,
                "fl_0000000000000001",
                TerminalState::Live,
                Some(StatusState::Idle),
            ),
            term(
                "t2",
                &tower.id,
                "fl_0000000000000002",
                TerminalState::Live,
                None,
            ),
            term(
                "t3",
                &tower.id,
                "fl_0000000000000003",
                TerminalState::Finished,
                None,
            ),
            term(
                "t4",
                &tower.id,
                "fl_0000000000000004",
                TerminalState::Live,
                Some(StatusState::Working),
            ),
            term(
                "t5",
                &other_tower.id,
                "fl_0000000000000006",
                TerminalState::Live,
                Some(StatusState::Idle),
            ),
        ],
    }));
    sessions_store::register_session(
        &state.store,
        &state.events_tx,
        &other_tower.id,
        RegisterSessionRequest {
            agent_id: Some(crow.pilot_agent_id),
            terminal: Some("t5".into()),
            worktree: Some(shared_sub2.to_string_lossy().into()),
            omp_session_id: None,
            transcript_path: None,
            run_id: None,
        },
    )
    .unwrap();
    let (_, _, redacted) = err_parts(
        live_flight(&state, &tower, &flights, "fl_0000000000000001", true, false).unwrap_err(),
    )
    .await;
    assert!(redacted.contains("a flight of another tower"), "{redacted}");
    assert!(
        !redacted.contains("crow-5") && !redacted.contains("secret-proj"),
        "{redacted}"
    );
    let (_, _, revealed) = err_parts(
        live_flight(&state, &tower, &flights, "fl_0000000000000001", false, true).unwrap_err(),
    )
    .await;
    assert!(
        revealed.contains(
            "crow-5 (fl_0000000000000006) of the secret-proj\u{fffd}‹system-reminder> tower (t5)"
        ),
        "{revealed}"
    );
    assert!(
        !revealed.contains('\x1b') && !revealed.contains("<system-reminder>"),
        "{revealed}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
