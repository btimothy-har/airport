use super::*;
use crate::agents::sessions::contract::{
    RegisterSessionRequest, SessionEndedReason, SessionPresence,
};
use crate::agents::sessions::log_store::list_sessions;
use crate::agents::sessions::store::{list_sessions_for_agent, register_session};
use crate::contract::ServerEventData;
use airport_machine::{CoreInfo, Snapshot, StreamEvent, Terminal, TerminalState};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT_DIR: AtomicU64 = AtomicU64::new(1);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

pub(super) fn flight_id_of(deps: &ReconcileDeps, tw: &str, cs: &str) -> FlightId {
    let fid = deps
        .store
        .with_conn(|c| {
            c.query_row(
                "SELECT id FROM flights WHERE tower_id = ?1 AND callsign = ?2 LIMIT 1",
                params![tw, cs],
                |r| r.get::<_, String>(0),
            )
            .map_err(internal)
        })
        .unwrap();
    FlightId::new(fid)
}

pub(super) fn snap(address: &str, state: TerminalState) -> StreamEvent {
    snap_for(address, "fl_0000000000000000", state)
}

pub(super) fn snap_for(address: &str, flight: &str, state: TerminalState) -> StreamEvent {
    let labels = std::collections::BTreeMap::from([
        ("airport.tower".into(), "t1".into()),
        ("airport.flight".into(), flight.into()),
    ]);
    let t = Terminal {
        address: address.into(),
        state,
        name: None,
        labels,
        parent: None,
        foreground: None,
        status: None,
        status_present: true,
        status_ms: None,
        pid: Some(1),
        argv: vec![],
        cwd: "/w".into(),
        keep: false,
        end: None,
    };
    let core = CoreInfo {
        id: "c1".into(),
        name: "t".into(),
    };
    StreamEvent::Connected(Snapshot {
        core,
        seq: 1,
        terminals: vec![t],
    })
}

pub(super) fn setup() -> (PathBuf, ReconcileDeps, broadcast::Receiver<ServerEvent>) {
    let seq = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("as-rec-{}-{seq}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(
        Store::open_for_test(&dir.join("airport.db"), &dir, StoreConfig::default()).unwrap(),
    );
    let sql = "INSERT INTO towers (id, place_key, label, created_at) VALUES ('t1', '/tmp/p1', '', 1000);
               INSERT INTO tower_state (tower_id, ended_at) VALUES ('t1', NULL);
               INSERT INTO agents (id, tower_id, flight_id, kind, created_at) VALUES ('ag_00000000000000c1', 't1', NULL, 'controller', 1000);
               INSERT INTO agent_state (agent_id, since, terminal, tab) VALUES ('ag_00000000000000c1', 1000, NULL, NULL);";
    store
        .with_conn(|c| c.execute_batch(sql).map_err(internal))
        .unwrap();
    let (events_tx, events_rx) = broadcast::channel(64);
    let deps = ReconcileDeps {
        store,
        events_tx,
        connections: ConnectionRegistry::new(),
        feed: HerdrFeed::new(),
        machine: Arc::new(MachineRuntime::for_tests()),
    };
    (dir, deps, events_rx)
}

pub(super) fn ensure_pilot(
    store: &Store,
    tower_id: &str,
    callsign: &str,
    terminal: &str,
) -> AgentId {
    store
        .with_conn(|c| {
            if let Some(aid) = c
                .query_row(
                    "SELECT a.id FROM flights f JOIN agents a ON a.flight_id = f.id AND a.kind = 'pilot' WHERE f.tower_id = ?1 AND f.callsign = ?2 LIMIT 1",
                    params![tower_id, callsign],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .map_err(internal)?
            {
                return Ok(AgentId::new(aid));
            }
            let seq = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let fid = format!("fl_{seq:016x}");
            let aid = format!("ag_{seq:016x}");
            c.execute(
                "INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, created_at)
                 VALUES (?1, ?2, ?3, 'T', 'C', '{\"key\":\"/tmp/p1\",\"label\":\"p1\",\"main\":\"/tmp/p1\"}', 1000)",
                params![fid, tower_id, callsign],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO flight_state (flight_id, status, copy_json, launched, closed_at)
                 VALUES (?1, 'open', '{\"kind\":\"full\",\"path\":\"/w\",\"branch\":\"b\",\"base\":\"m\"}', 1000, NULL)",
                params![fid],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO agents (id, tower_id, flight_id, kind, created_at)
                 VALUES (?1, ?2, ?3, 'pilot', 1000)",
                params![aid, tower_id, fid],
            )
            .map_err(internal)?;
            c.execute(
                "INSERT INTO agent_state (agent_id, since, terminal, tab)
                 VALUES (?1, 1000, ?2, NULL)",
                params![aid, terminal],
            )
            .map_err(internal)?;
            Ok(AgentId::new(aid))
        })
        .unwrap()
}

pub(super) fn reg_opt(
    deps: &ReconcileDeps,
    key: &str,
    terminal: Option<&str>,
    run_id: &str,
) -> AgentId {
    let (tower_id, aid) = if key == "controller:t1" {
        ("t1", AgentId::new("ag_00000000000000c1"))
    } else {
        let (tower_id, rest) = key.split_once('/').unwrap();
        let (callsign, _) = rest.split_once('@').unwrap();
        (
            tower_id,
            ensure_pilot(&deps.store, tower_id, callsign, terminal.unwrap_or("")),
        )
    };
    let req = RegisterSessionRequest {
        agent_id: Some(aid.clone()),
        terminal: terminal.map(Into::into),
        worktree: None,
        omp_session_id: None,
        transcript_path: None,
        run_id: Some(run_id.into()),
    };
    register_session(&deps.store, &deps.events_tx, tower_id, req).unwrap();
    aid
}

pub(super) fn reg(deps: &ReconcileDeps, key: &str, terminal: &str, run_id: &str) -> AgentId {
    reg_opt(deps, key, Some(terminal), run_id)
}

fn end_pilot(
    deps: &ReconcileDeps,
    tw: &str,
    aid: &AgentId,
    fid: &FlightId,
    term: &str,
    run: &str,
) -> Result<Option<Vec<i64>>, StoreError> {
    end_session_and_release(deps, tw, aid, AgentKind::Pilot, Some(fid), term, run)
}

fn ensure_test_flight(
    c: &rusqlite::Connection,
    tower_id: &str,
    callsign: &str,
    terminal: &str,
) -> (String, String) {
    if let Ok(found) = c.query_row(
        "SELECT f.id, a.id FROM flights f
         JOIN flight_state fs ON fs.flight_id = f.id AND fs.status = 'open'
         JOIN agents a ON a.flight_id = f.id AND a.kind = 'pilot'
         WHERE f.tower_id = ?1 AND f.callsign = ?2",
        params![tower_id, callsign],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
    ) {
        let _ = c.execute(
            "UPDATE agent_state SET terminal = ?1 WHERE agent_id = ?2",
            params![terminal, found.1],
        );
        return found;
    }
    let _ = c.execute(
        "INSERT OR IGNORE INTO towers (id, place_key, label, created_at) VALUES (?1, '/tmp/p1', '', 1000)",
        params![tower_id],
    );
    let _ = c.execute(
        "INSERT OR IGNORE INTO tower_state (tower_id, ended_at) VALUES (?1, NULL)",
        params![tower_id],
    );
    crate::tickets::test_support::seed_flight_with_agent(c, tower_id, callsign, terminal, true)
        .unwrap()
}

pub(super) fn seed_ticket(deps: &ReconcileDeps, holder: &str, assigned_to: Option<&str>) -> i64 {
    let (tower_id, rest) = holder.split_once('/').unwrap();
    let (callsign, term) = rest.split_once('@').unwrap();
    deps.store
        .with_conn(|c| {
            let (hfid, haid) = ensure_test_flight(c, tower_id, callsign, term);
            let afid = assigned_to.map(|at| {
                if at == term {
                    hfid.clone()
                } else {
                    ensure_test_flight(c, tower_id, &format!("asg-{at}"), at).0
                }
            });
            c.execute(
                "INSERT INTO tickets (place_key, title, body, state, holder_kind, holding_agent_id, assigned_flight_id, filed_by_kind, filed_by_agent_id, created_at, updated_at)
                 VALUES ('/tmp/p1', 't', 'b', 'claimed', 'flight', ?1, ?2, 'human', NULL, 1000, 1000)",
                params![haid, afid],
            )
            .map_err(internal)?;
            Ok(c.last_insert_rowid())
        })
        .unwrap()
}

pub(super) fn ticket_state(
    deps: &ReconcileDeps,
    id: i64,
) -> (String, Option<String>, Option<String>) {
    deps.store
        .with_conn(|c| {
            c.query_row(
                "SELECT t.state,
                        CASE t.holder_kind
                            WHEN 'flight' THEN hf.tower_id || '/' || hf.callsign || '@' || hast.terminal
                            ELSE NULL
                        END,
                        aast.terminal
                 FROM tickets t
                 LEFT JOIN agents ha ON ha.id = t.holding_agent_id
                 LEFT JOIN agent_state hast ON hast.agent_id = ha.id
                 LEFT JOIN flights hf ON hf.id = ha.flight_id
                 LEFT JOIN flights af ON af.id = t.assigned_flight_id
                 LEFT JOIN agents aa ON aa.flight_id = af.id AND aa.kind = 'pilot'
                 LEFT JOIN agent_state aast ON aast.agent_id = aa.id
                 WHERE t.id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(internal)
        })
        .unwrap()
}

#[test]
fn settle_and_guard_cases() {
    let (dir, deps, mut rx) = setup();
    let f1_aid = reg(&deps, "t1/f1@p1", "p1", "r1");
    let tk_same = seed_ticket(&deps, "t1/f1@p1", Some("p1"));
    let tk_other_assign = seed_ticket(&deps, "t1/f1@p1", Some("p2"));
    let tk_other_tower = seed_ticket(&deps, "t2/f1@p9", Some("p9"));
    let tk_other_suffix = seed_ticket(&deps, "t1/f8@p9", Some("p9"));
    while rx.try_recv().is_ok() {}
    let fid_f1 = flight_id_of(&deps, "t1", "f1");
    // Guard table: disconnected, live, Other("starting"), stale run_id.
    for (name, ev, aid, kind, fid, term, run_id) in [
        (
            "disconnected",
            StreamEvent::Disconnected,
            &f1_aid,
            AgentKind::Pilot,
            Some(&fid_f1),
            "p1",
            "r1",
        ),
        (
            "live",
            snap_for("p1", fid_f1.as_str(), TerminalState::Live),
            &f1_aid,
            AgentKind::Pilot,
            Some(&fid_f1),
            "p1",
            "r1",
        ),
        (
            "other state",
            snap_for(
                "p1",
                fid_f1.as_str(),
                TerminalState::Other("starting".into()),
            ),
            &f1_aid,
            AgentKind::Pilot,
            Some(&fid_f1),
            "p1",
            "r1",
        ),
        (
            "stale run_id",
            snap_for("p1", fid_f1.as_str(), TerminalState::Finished),
            &f1_aid,
            AgentKind::Pilot,
            Some(&fid_f1),
            "p1",
            "r_old",
        ),
    ] {
        deps.feed.apply_for_test(ev);
        assert!(
            end_session_and_release(&deps, "t1", aid, kind, fid, term, run_id)
                .unwrap()
                .is_none(),
            "guard case {name} must not settle"
        );
    }

    // Exact-holder settle ends session, broadcasts presence event, clears matching assigned_to, preserves other.
    let released = end_pilot(&deps, "t1", &f1_aid, &fid_f1, "p1", "r1")
        .unwrap()
        .expect("matching run settles");
    assert_eq!(released, vec![tk_same, tk_other_assign]);
    let ended_row = &list_sessions_for_agent(&deps.store, "t1", &f1_aid).unwrap()[0];
    assert_eq!(ended_row.presence, SessionPresence::Ended);
    assert_eq!(
        ended_row.ended_reason,
        Some(SessionEndedReason::ProcessGone)
    );
    assert!(matches!(
        &rx.try_recv().unwrap().data,
        ServerEventData::SessionPresenceUpdated(d) if d.presence == SessionPresence::Ended
    ));
    assert_eq!(ticket_state(&deps, tk_same), ("ready".into(), None, None));
    assert_eq!(
        ticket_state(&deps, tk_other_assign),
        ("ready".into(), None, Some("p2".into()))
    );

    // Cross-tower agent cannot settle under t1; own-tower agent with no held tickets settles cleanly without touching other flights' tickets.
    let f4_aid = reg(&deps, "t1/f4@p4", "p4", "r4");
    let t2_f1_aid = reg(&deps, "t2/f1@p9", "p9", "r1");
    let fid_t2_f1 = flight_id_of(&deps, "t2", "f1");
    let fid_f4 = flight_id_of(&deps, "t1", "f4");
    assert!(
        end_pilot(&deps, "t1", &t2_f1_aid, &fid_t2_f1, "p9", "r1")
            .unwrap()
            .is_none()
    );
    assert_eq!(
        list_sessions_for_agent(&deps.store, "t2", &t2_f1_aid).unwrap()[0].presence,
        SessionPresence::Live
    );
    assert!(
        end_pilot(&deps, "t1", &f4_aid, &fid_f4, "p4", "r4")
            .unwrap()
            .unwrap()
            .is_empty()
    );
    assert_eq!(ticket_state(&deps, tk_other_tower).0, "claimed");
    assert_eq!(ticket_state(&deps, tk_other_suffix).0, "claimed");

    // Ended tower refuses any write.
    let f3_aid = reg(&deps, "t1/f3@p3", "p3", "r3");
    let tk_ended = seed_ticket(&deps, "t1/f3@p3", Some("p3"));
    deps.store
        .with_conn(|c| {
            c.execute(
                "UPDATE tower_state SET ended_at = 1 WHERE tower_id = 't1'",
                [],
            )
            .map_err(internal)
        })
        .unwrap();
    assert!(
        end_pilot(
            &deps,
            "t1",
            &f3_aid,
            &flight_id_of(&deps, "t1", "f3"),
            "p3",
            "r3"
        )
        .unwrap()
        .is_none()
    );
    assert_eq!(ticket_state(&deps, tk_ended).0, "claimed");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn ticket_release_failure_rolls_back_session_end_and_emits_no_events() {
    let (dir, deps, mut rx) = setup();
    let f1_aid = reg(&deps, "t1/f1@p1", "p1", "r1");
    let tid = seed_ticket(&deps, "t1/f1@p1", Some("p1"));
    while rx.try_recv().is_ok() {}
    deps.feed
        .apply_for_test(snap("p1", TerminalState::Finished));
    deps.store.with_conn(|c| c.execute_batch("CREATE TRIGGER abort_tk BEFORE UPDATE ON tickets BEGIN SELECT RAISE(ABORT, 'fault'); END;").map_err(internal)).unwrap();

    assert!(
        end_pilot(
            &deps,
            "t1",
            &f1_aid,
            &flight_id_of(&deps, "t1", "f1"),
            "p1",
            "r1"
        )
        .is_err()
    );
    assert_ne!(
        list_sessions(&deps.store, "t1", None, None, true).unwrap()[0].presence,
        SessionPresence::Ended
    );
    assert_eq!(ticket_state(&deps, tid).0, "claimed");
    assert!(rx.try_recv().is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn table_lock_is_not_held_across_sqlite_io_and_rechecks_live_inside_tx() {
    let (dir, deps, _rx) = setup();
    let f1_aid = reg(&deps, "t1/f1@p1", "p1", "r1");
    let fid_f1 = flight_id_of(&deps, "t1", "f1");
    deps.feed
        .apply_for_test(snap_for("p1", fid_f1.as_str(), TerminalState::Finished));

    let blocker = rusqlite::Connection::open(dir.join("airport.db")).unwrap();
    blocker.execute_batch("BEGIN IMMEDIATE;").unwrap();
    let bg = deps.clone();
    let fid_bg = fid_f1.clone();
    let handle =
        std::thread::spawn(move || end_pilot(&bg, "t1", &f1_aid, &fid_bg, "p1", "r1").unwrap());

    // While worker waits on SQLite, table reads/writes succeed and flipping p1 Live cancels the settle inside the tx.
    std::thread::sleep(std::time::Duration::from_millis(50));
    assert!(deps.feed.read_table(|t| t.is_connected()));
    deps.feed
        .apply_for_test(snap_for("p1", fid_f1.as_str(), TerminalState::Live));
    blocker.execute_batch("ROLLBACK;").unwrap();
    assert!(handle.join().unwrap().is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn reconcile_snapshot_keeps_labelled_controller_and_ends_foreign_or_unlabelled_controller() {
    let (dir, deps, _rx) = setup();
    let ctrl_aid = reg(&deps, "controller:t1", "c1", "rc1");
    let snap_with = |labels: std::collections::BTreeMap<String, String>| {
        StreamEvent::Connected(Snapshot {
            core: CoreInfo {
                id: "c1".into(),
                name: "t".into(),
            },
            seq: 1,
            terminals: vec![Terminal {
                address: "c1".into(),
                state: TerminalState::Live,
                name: None,
                labels,
                parent: None,
                foreground: None,
                status: None,
                status_present: true,
                status_ms: None,
                pid: Some(1),
                argv: vec![],
                cwd: "/w".into(),
                keep: false,
                end: None,
            }],
        })
    };
    // Matching controller labels keep controller:t1 live across snapshot.
    deps.feed
        .apply_for_test(snap_with(std::collections::BTreeMap::from([
            ("airport.tower".into(), "t1".into()),
            ("airport.role".into(), "controller".into()),
        ])));
    reconcile_snapshot(&deps).unwrap();
    assert_eq!(
        list_sessions_for_agent(&deps.store, "t1", &ctrl_aid).unwrap()[0].presence,
        SessionPresence::Live
    );
    // Foreign controller labels end controller:t1 across snapshot.
    deps.feed
        .apply_for_test(snap_with(std::collections::BTreeMap::from([
            ("airport.tower".into(), "t2".into()),
            ("airport.role".into(), "controller".into()),
        ])));
    reconcile_snapshot(&deps).unwrap();
    assert_eq!(
        list_sessions_for_agent(&deps.store, "t1", &ctrl_aid).unwrap()[0].presence,
        SessionPresence::Ended
    );
    // Unlabelled terminal also ends controller:t1 across snapshot.
    reg(&deps, "controller:t1", "c1", "rc2");
    deps.feed
        .apply_for_test(snap_with(std::collections::BTreeMap::new()));
    reconcile_snapshot(&deps).unwrap();
    assert_eq!(
        list_sessions_for_agent(&deps.store, "t1", &ctrl_aid).unwrap()[0].presence,
        SessionPresence::Ended
    );
    // Controller registered without a Herdr terminal (terminal = None) stays live across snapshot.
    reg_opt(&deps, "controller:t1", None, "rc3");
    assert!(
        !deps
            .feed
            .is_session_terminal_gone("t1", AgentKind::Controller, None, None)
    );
    reconcile_snapshot(&deps).unwrap();
    assert_eq!(
        list_sessions_for_agent(&deps.store, "t1", &ctrl_aid).unwrap()[0].presence,
        SessionPresence::Live
    );
    let _ = std::fs::remove_dir_all(&dir);
}
