use super::*;
use airport_machine::launch::BIRDS;
use http_body_util::BodyExt;

#[tokio::test]
async fn callsign_pick_avoids_other_tower_flights_and_open_ticket_reserved_names() {
    let h = crate::machine::test_support::LaunchHarness::new("callsign-ex", true);
    let main_s = h.main.to_string_lossy().into_owned();
    // Fill 4228 of the 4230 pickable callsigns (47 BIRDS x 10..=99) in tw_2,
    // leaving only "heron-13" (reserved by an open ticket on tw_1) and "wren-99" (free).
    h.state
        .store
        .with_conn(|c| {
            c.execute_batch(
                "INSERT INTO towers (id, place_key, folder, label, created_at) VALUES ('tw_2', '/other', '/other', '', 1000);
                 INSERT INTO tower_state (tower_id, ended_at) VALUES ('tw_2', NULL);
                 INSERT INTO agents (id, tower_id, flight_id, kind, created_at) VALUES ('ag_c000000000000002', 'tw_2', NULL, 'controller', 1000);
                 INSERT INTO agent_state (agent_id, present, since, current_session_id, terminal, tab) VALUES ('ag_c000000000000002', 0, 1000, NULL, NULL, NULL);",
            )
            .map_err(internal)?;
            let tx = c.unchecked_transaction().map_err(internal)?;
            {
                let mut stmt_f = tx
                    .prepare(
                        "INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, created_at)
                         VALUES (?1, 'tw_2', ?2, 'T', 'C', '{\"key\":\"/o\",\"label\":\"o\",\"main\":\"/o\"}', 1)",
                    )
                    .map_err(internal)?;
                let mut stmt_fs = tx
                    .prepare(
                        "INSERT INTO flight_state (flight_id, status, copy_json, launched, closed_at)
                         VALUES (?1, 'open', '{\"kind\":\"full\",\"path\":\"/w\",\"branch\":\"b\",\"base\":\"m\"}', 1, NULL)",
                    )
                    .map_err(internal)?;
                let mut stmt_a = tx
                    .prepare(
                        "INSERT INTO agents (id, tower_id, flight_id, kind, created_at)
                         VALUES (?1, 'tw_2', ?2, 'pilot', 1)",
                    )
                    .map_err(internal)?;
                let mut stmt_as = tx
                    .prepare(
                        "INSERT INTO agent_state (agent_id, present, since, current_session_id, terminal, tab)
                         VALUES (?1, 0, 1, NULL, 't', NULL)",
                    )
                    .map_err(internal)?;
                let mut idx: u64 = 1;
                for bird in BIRDS {
                    for n in 10..=99u32 {
                        let name = format!("{bird}-{n}");
                        if name == "heron-13" || name == "wren-99" {
                            continue;
                        }
                        let fid = format!("fl_{idx:016x}");
                        let aid = format!("ag_{idx:016x}");
                        idx += 1;
                        stmt_f.execute([&fid, &name]).map_err(internal)?;
                        stmt_fs.execute([&fid]).map_err(internal)?;
                        stmt_a.execute([&aid, &fid]).map_err(internal)?;
                        stmt_as.execute([&aid]).map_err(internal)?;
                    }
                }
            }
            tx.commit().map_err(internal)?;
            Ok(())
        })
        .unwrap();
    h.seed_claimed_ticket(1, "tw_1/heron-13@t0");
    let resp = handle_new_flight(
        h.state.clone(),
        "tw_1".into(),
        NewFlightRequest {
            id: None,
            title: "Auto".into(),
            charter: "Go".into(),
            repo: Some(main_s),
            effort: None,
        },
    )
    .await;
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let body = resp.into_body().collect().await.unwrap().to_bytes();
    let text = String::from_utf8(body.to_vec()).unwrap();
    assert!(
        text.contains("flight wren-99:"),
        "expected only free callsign wren-99, got: {text}"
    );

    // Take wren-99 in tw_2 as well; only ticket-reserved heron-13 remains, so pick must 409.
    h.state
        .store
        .with_conn(|c| {
            c.execute(
                "INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, created_at)
                 VALUES ('fl_000000000000ffff', 'tw_2', 'wren-99', 'T', 'C', '{\"key\":\"/o\",\"label\":\"o\",\"main\":\"/o\"}', 1)",
                [],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO flight_state (flight_id, status, copy_json, launched, closed_at)
                 VALUES ('fl_000000000000ffff', 'open', '{\"kind\":\"full\",\"path\":\"/w\",\"branch\":\"b\",\"base\":\"m\"}', 1, NULL)",
                [],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO agents (id, tower_id, flight_id, kind, created_at)
                 VALUES ('ag_000000000000ffff', 'tw_2', 'fl_000000000000ffff', 'pilot', 1)",
                [],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO agent_state (agent_id, present, since, current_session_id, terminal, tab)
                 VALUES ('ag_000000000000ffff', 0, 1, NULL, 't', NULL)",
                [],
            )
            .map_err(internal)
        })
        .unwrap();
    let resp2 = handle_new_flight(
        h.state.clone(),
        "tw_1".into(),
        NewFlightRequest {
            id: None,
            title: "Auto".into(),
            charter: "Go".into(),
            repo: None,
            effort: None,
        },
    )
    .await;
    assert_eq!(resp2.status(), StatusCode::CONFLICT);
    let body2 = resp2.into_body().collect().await.unwrap().to_bytes();
    assert!(
        String::from_utf8(body2.to_vec())
            .unwrap()
            .contains("every callsign is taken")
    );
}

#[tokio::test]
async fn done_ticket_with_later_controller_note_still_reserves_finishing_flight_id() {
    let h = crate::machine::test_support::LaunchHarness::new("done-note", true);
    let main_s = h.main.to_string_lossy().into_owned();
    h.state
        .store
        .with_conn(|c| {
            c.execute(
                "INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, effort, created_at)
                 VALUES ('fl_0000000000000013', 'tw_1', 'heron-13', 'Done', 'c', '{\"key\":\"/k\",\"label\":\"p\",\"main\":\"/m\"}', 'med', 1000)",
                [],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO flight_state (flight_id, status, copy_json, launched, closed_at)
                 VALUES ('fl_0000000000000013', 'closed', '{\"kind\":\"full\",\"path\":\"/w\",\"branch\":\"b\",\"base\":\"main\"}', 1000, 1500)",
                [],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO agents (id, tower_id, flight_id, kind, created_at)
                 VALUES ('ag_0000000000000013', 'tw_1', 'fl_0000000000000013', 'pilot', 1000)",
                [],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO agent_state (agent_id, present, since, terminal)
                 VALUES ('ag_0000000000000013', 0, 1000, 't0')",
                [],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO tickets (id, place_key, place_label, title, body, state, filed_by_kind, filed_by_agent_id, created_at, updated_at)
                 VALUES (1, ?1, 'repo-a', 'Done', 'B', 'done', 'human', NULL, 1000, 2000)",
                [&main_s],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO ticket_updates (ticket_id, state, kind, author_kind, author_agent_id, text, at)
                 VALUES (1, 'done', 'done', 'agent', 'ag_0000000000000013', 'finished', 1500)",
                [],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO ticket_updates (ticket_id, state, kind, author_kind, author_agent_id, text, at)
                 VALUES (1, NULL, 'note', 'human', NULL, 'looks good', 2000)",
                [],
            )
            .map_err(internal)
        })
        .unwrap();

    let resp = handle_new_flight(
        h.state.clone(),
        "tw_1".into(),
        NewFlightRequest {
            id: Some(airport_protocol::Callsign::new("heron-13")),
            title: "Reuse".into(),
            charter: "Go".into(),
            repo: None,
            effort: None,
        },
    )
    .await;
    assert_eq!(resp.status(), StatusCode::CONFLICT);
    let body = resp.into_body().collect().await.unwrap().to_bytes();
    assert!(
        String::from_utf8(body.to_vec())
            .unwrap()
            .contains("a closed flight of this tower had that name and still holds open tickets")
    );
}

#[tokio::test]
async fn callsign_pick_prefers_bird_not_already_used_by_this_tower() {
    let h = crate::machine::test_support::LaunchHarness::new("callsign-beside", true);
    let main_s = h.main.to_string_lossy().into_owned();
    // Seed kestrel-11 on tw_1, and fill every other pickable callsign in tw_2 EXCEPT
    // kestrel-12 (same bird as tw_1) and wren-99 (unused bird on tw_1).
    h.state
        .store
        .with_conn(|c| {
            c.execute_batch(
                "INSERT INTO towers (id, place_key, folder, label, created_at) VALUES ('tw_2', '/other', '/other', '', 1000);
                 INSERT INTO tower_state (tower_id, ended_at) VALUES ('tw_2', NULL);
                 INSERT INTO agents (id, tower_id, flight_id, kind, created_at) VALUES ('ag_c000000000000002', 'tw_2', NULL, 'controller', 1000);
                 INSERT INTO agent_state (agent_id, present, since, current_session_id, terminal, tab) VALUES ('ag_c000000000000002', 0, 1000, NULL, NULL, NULL);",
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, created_at)
                 VALUES ('fl_0000000000010000', 'tw_1', 'kestrel-11', 'T', 'C', '{\"key\":\"/o\",\"label\":\"o\",\"main\":\"/o\"}', 1)",
                [],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO flight_state (flight_id, status, copy_json, launched, closed_at)
                 VALUES ('fl_0000000000010000', 'open', '{\"kind\":\"full\",\"path\":\"/w\",\"branch\":\"b\",\"base\":\"m\"}', 1, NULL)",
                [],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO agents (id, tower_id, flight_id, kind, created_at)
                 VALUES ('ag_0000000000010000', 'tw_1', 'fl_0000000000010000', 'pilot', 1)",
                [],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO agent_state (agent_id, present, since, current_session_id, terminal, tab)
                 VALUES ('ag_0000000000010000', 0, 1, NULL, 't', NULL)",
                [],
            )
            .map_err(internal)?;
            let tx = c.unchecked_transaction().map_err(internal)?;
            {
                let mut stmt_f = tx
                    .prepare(
                        "INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, created_at)
                         VALUES (?1, 'tw_2', ?2, 'T', 'C', '{\"key\":\"/o\",\"label\":\"o\",\"main\":\"/o\"}', 1)",
                    )
                    .map_err(internal)?;
                let mut stmt_fs = tx
                    .prepare(
                        "INSERT INTO flight_state (flight_id, status, copy_json, launched, closed_at)
                         VALUES (?1, 'open', '{\"kind\":\"full\",\"path\":\"/w\",\"branch\":\"b\",\"base\":\"m\"}', 1, NULL)",
                    )
                    .map_err(internal)?;
                let mut stmt_a = tx
                    .prepare(
                        "INSERT INTO agents (id, tower_id, flight_id, kind, created_at)
                         VALUES (?1, 'tw_2', ?2, 'pilot', 1)",
                    )
                    .map_err(internal)?;
                let mut stmt_as = tx
                    .prepare(
                        "INSERT INTO agent_state (agent_id, present, since, current_session_id, terminal, tab)
                         VALUES (?1, 0, 1, NULL, 't', NULL)",
                    )
                    .map_err(internal)?;
                let mut idx: u64 = 0x20000;
                for bird in BIRDS {
                    for n in 10..=99u32 {
                        let name = format!("{bird}-{n}");
                        if (bird == "kestrel" && n >= 11) || name == "wren-99" {
                            continue;
                        }
                        let fid = format!("fl_{idx:016x}");
                        let aid = format!("ag_{idx:016x}");
                        idx += 1;
                        stmt_f.execute([&fid, &name]).map_err(internal)?;
                        stmt_fs.execute([&fid]).map_err(internal)?;
                        stmt_a.execute([&aid, &fid]).map_err(internal)?;
                        stmt_as.execute([&aid]).map_err(internal)?;
                    }
                }
            }
            tx.commit().map_err(internal)?;
            Ok(())
        })
        .unwrap();

    for _ in 0..5 {
        let resp = handle_new_flight(
            h.state.clone(),
            "tw_1".into(),
            NewFlightRequest {
                id: None,
                title: "Auto".into(),
                charter: "Go".into(),
                repo: Some(main_s.clone()),
                effort: None,
            },
        )
        .await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(
            text.contains("flight wren-99:"),
            "expected unused bird wren-99 over kestrel-*, got: {text}"
        );
    }
}

#[tokio::test]
async fn excluded_callsigns_keeps_open_and_ticket_reserved_but_not_unreserved_closed() {
    let h = crate::machine::test_support::LaunchHarness::new("callsign-closed", true);
    h.state
        .store
        .with_conn(|c| {
            c.execute_batch(
                "INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, created_at)
                   VALUES ('fl_0000000000000001', 'tw_1', 'falcon-10', 'Open', 'C', '{\"key\":\"/o\",\"label\":\"o\",\"main\":\"/o\"}', 1),
                          ('fl_0000000000000002', 'tw_1', 'heron-13', 'Closed reserved', 'C', '{\"key\":\"/o\",\"label\":\"o\",\"main\":\"/o\"}', 1),
                          ('fl_0000000000000003', 'tw_1', 'wren-22', 'Closed free', 'C', '{\"key\":\"/o\",\"label\":\"o\",\"main\":\"/o\"}', 1);
                 INSERT INTO flight_state (flight_id, status, copy_json, launched, closed_at)
                   VALUES ('fl_0000000000000001', 'open', '{\"kind\":\"full\",\"path\":\"/w1\",\"branch\":\"b1\",\"base\":\"m\"}', 1, NULL),
                          ('fl_0000000000000002', 'closed', '{\"kind\":\"full\",\"path\":\"/w2\",\"branch\":\"b2\",\"base\":\"m\"}', 1, 2),
                          ('fl_0000000000000003', 'closed', '{\"kind\":\"full\",\"path\":\"/w3\",\"branch\":\"b3\",\"base\":\"m\"}', 1, 2);
                 INSERT INTO agents (id, tower_id, flight_id, kind, created_at)
                   VALUES ('ag_0000000000000001', 'tw_1', 'fl_0000000000000001', 'pilot', 1),
                          ('ag_0000000000000002', 'tw_1', 'fl_0000000000000002', 'pilot', 1),
                          ('ag_0000000000000003', 'tw_1', 'fl_0000000000000003', 'pilot', 1);
                 INSERT INTO agent_state (agent_id, present, since, current_session_id, terminal, tab)
                   VALUES ('ag_0000000000000001', 0, 1, NULL, 't1', NULL),
                          ('ag_0000000000000002', 0, 1, NULL, 't2', NULL),
                          ('ag_0000000000000003', 0, 1, NULL, 't3', NULL);",
            )
            .map_err(internal)
        })
        .unwrap();
    h.seed_claimed_ticket(1, "tw_1/heron-13@t2");
    let reserved: std::collections::HashSet<String> =
        open_ticket_actors_with_prefix(&h.state.store, &tower_session_prefix("tw_1"))
            .unwrap()
            .iter()
            .map(|a| flight_of_session(a).to_string())
            .collect();
    let taken = excluded_callsigns(&h.state.store, &reserved).unwrap();
    assert!(taken.contains("falcon-10"));
    assert!(taken.contains("heron-13"));
    assert!(!taken.contains("wren-22"));
}
