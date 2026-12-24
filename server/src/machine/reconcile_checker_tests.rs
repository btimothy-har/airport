use super::tests::{ensure_pilot, reg, seed_ticket, setup, snap, ticket_state};
use super::{reconcile_snapshot, reconcile_terminal_ended};
use crate::agents::sessions::contract::{AgentId, RegisterSessionRequest, SessionPresence};
use crate::agents::sessions::log_store::list_sessions;
use crate::agents::sessions::store::register_session;
use crate::store::{internal, now_ms};
use airport_machine::herdr::TerminalState;
use rusqlite::params;

#[test]
fn reconcile_snapshot_spares_newer_sessions_spans_towers_and_continues_past_faults() {
    let (dir, deps, _rx) = setup();
    deps.store
        .with_conn(|c| {
            c.execute_batch(
                "INSERT INTO towers(id, place_key, label, created_at) VALUES ('t2', '/p2', '', 1);
                 INSERT INTO tower_state(tower_id, ended_at) VALUES ('t2', NULL);
                 INSERT INTO agents(id, tower_id, flight_id, kind, created_at) VALUES ('ag_00000000000000c2', 't2', NULL, 'controller', 1);
                 INSERT INTO agent_state(agent_id, since, terminal, tab) VALUES ('ag_00000000000000c2', 1, NULL, NULL);",
            )
            .map_err(internal)
        })
        .unwrap();
    reg(&deps, "t1/a@p1", "p1", "ra");
    reg(&deps, "t1/b@p1", "p1", "rb");
    reg(&deps, "t1/new@p9", "p9", "rnew");
    let t2_pilot = ensure_pilot(&deps.store, "t2", "f", "p1");
    register_session(
        &deps.store,
        &deps.events_tx,
        "t2",
        RegisterSessionRequest {
            agent_id: Some(t2_pilot),
            terminal: Some("p1".into()),
            run_id: Some("rt2".into()),
            worktree: None,
            omp_session_id: None,
            transcript_path: None,
        },
    )
    .unwrap();
    let tid_a = seed_ticket(&deps, "t1/a@p1", None);
    let tid_b = seed_ticket(&deps, "t1/b@p1", None);
    let tid_new = seed_ticket(&deps, "t1/new@p9", None);
    let future = now_ms() + 60_000;
    deps.store
        .with_conn(|c| {
            c.execute(
                "UPDATE sessions SET started_at = ?1 WHERE terminal = 'p9'",
                params![future],
            )
            .map_err(internal)?;
            c.execute_batch(
                "CREATE TRIGGER abort_a BEFORE UPDATE ON tickets WHEN OLD.holding_agent_id = (SELECT a.id FROM agents a JOIN flights f ON f.id = a.flight_id WHERE f.tower_id = 't1' AND f.callsign = 'a' AND a.kind = 'pilot') BEGIN SELECT RAISE(ABORT, 'fault'); END;",
            )
            .map_err(internal)
        })
        .unwrap();
    deps.feed
        .apply_for_test(snap("p_live", TerminalState::Live));

    assert!(reconcile_snapshot(&deps).is_err());
    let s1 = list_sessions(&deps.store, "t1", None, None, true).unwrap();
    assert_ne!(
        s1.iter().find(|s| s.key == "t1/a@p1").unwrap().presence,
        SessionPresence::Ended
    );
    assert_eq!(
        s1.iter().find(|s| s.key == "t1/b@p1").unwrap().presence,
        SessionPresence::Ended
    );
    assert_ne!(
        s1.iter().find(|s| s.key == "t1/new@p9").unwrap().presence,
        SessionPresence::Ended
    );
    assert_eq!(
        list_sessions(&deps.store, "t2", None, None, true).unwrap()[0].presence,
        SessionPresence::Ended
    );
    assert_eq!(ticket_state(&deps, tid_a).0, "claimed");
    assert_eq!(ticket_state(&deps, tid_b).0, "ready");
    assert_eq!(ticket_state(&deps, tid_new).0, "claimed");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn reconcile_ignores_checker_sessions_with_terminal() {
    let (dir, deps, _rx) = setup();
    ensure_pilot(&deps.store, "t1", "f1", "p1");
    let flight_id: String = deps
        .store
        .with_conn(|c| {
            c.query_row(
                "SELECT id FROM flights WHERE tower_id = 't1' AND callsign = 'f1'",
                [],
                |r| r.get(0),
            )
            .map_err(internal)
        })
        .unwrap();
    let chk_id = "ag_00000000000000e1";
    deps.store
        .with_conn(|c| {
            c.execute(
                "INSERT INTO agents (id, tower_id, flight_id, kind, created_at)
                 VALUES (?1, 't1', ?2, 'checker', 1000)",
                params![chk_id, flight_id],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO agent_state (agent_id, since, terminal, tab)
                 VALUES (?1, 1000, 'chk-term', NULL)",
                params![chk_id],
            )
            .map_err(internal)?;
            Ok(())
        })
        .unwrap();
    register_session(
        &deps.store,
        &deps.events_tx,
        "t1",
        RegisterSessionRequest {
            agent_id: Some(AgentId::new(chk_id)),
            terminal: Some("chk-term".into()),
            worktree: None,
            omp_session_id: None,
            transcript_path: None,
            run_id: Some("rchk".into()),
        },
    )
    .unwrap();

    deps.feed
        .apply_for_test(snap("chk-term", TerminalState::Finished));
    reconcile_snapshot(&deps).unwrap();
    reconcile_terminal_ended(&deps, "chk-term").unwrap();

    let rows = list_sessions(&deps.store, "t1", None, None, true).unwrap();
    let chk = rows
        .iter()
        .find(|r| r.agent_id.as_str() == chk_id)
        .expect("checker session present");
    assert_eq!(chk.presence, SessionPresence::Live);
    assert!(chk.ended_at.is_none());
    let _ = std::fs::remove_dir_all(&dir);
}
