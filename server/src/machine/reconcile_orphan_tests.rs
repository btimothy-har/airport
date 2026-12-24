use super::tests::{reg, seed_ticket, setup, snap, snap_for, ticket_state};
use super::{OrphanHolder, release_orphan_holder};
use crate::store::{internal, now_ms};
use airport_machine::{StreamEvent, TerminalState};
use airport_protocol::{Callsign, FlightId};
use rusqlite::params;

fn holder_of(deps: &super::ReconcileDeps, tw: &str, cs: &str, term: &str) -> OrphanHolder {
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
    OrphanHolder {
        flight_id: FlightId::new(fid),
        callsign: Callsign::new(cs),
        terminal: term.into(),
    }
}

#[test]
fn orphan_holder_guards_and_release() {
    let (dir, deps, _rx) = setup();
    let tk_other_tower = seed_ticket(&deps, "t2/f1@p9", Some("p9"));

    // Cross-tower holder cannot release under t1.
    assert!(
        release_orphan_holder(&deps, "t1", &holder_of(&deps, "t2", "f1", "p9"), None)
            .unwrap()
            .is_empty()
    );
    assert_eq!(ticket_state(&deps, tk_other_tower).0, "claimed");

    // Disconnected, live holder term, and newer-session skip refuse; gone settles.
    reg(&deps, "t1/f2@p2", "p2", "r2");
    let tk_orphan = seed_ticket(&deps, "t1/f2@p2", Some("p2"));
    let h_f2 = holder_of(&deps, "t1", "f2", "p2");
    for (ev, snap_at) in [
        (StreamEvent::Disconnected, None),
        (snap_for("p2", "f2", TerminalState::Live), None),
        (snap("p1", TerminalState::Finished), Some(now_ms() - 60_000)),
    ] {
        deps.feed.apply_for_test(ev);
        assert!(
            release_orphan_holder(&deps, "t1", &h_f2, snap_at)
                .unwrap()
                .is_empty()
        );
    }
    assert_eq!(
        release_orphan_holder(&deps, "t1", &h_f2, Some(now_ms() + 60_000)).unwrap(),
        vec![tk_orphan]
    );

    // Terminal or active session terminal reused under foreign labels still releases.
    let tk_foreign_orphan = seed_ticket(&deps, "t1/f4@p4", Some("p4"));
    deps.feed
        .apply_for_test(snap_for("p4", "other", TerminalState::Live));
    assert_eq!(
        release_orphan_holder(&deps, "t1", &holder_of(&deps, "t1", "f4", "p4"), None).unwrap(),
        vec![tk_foreign_orphan]
    );
    reg(&deps, "t1/f5@p5", "p5", "r5");
    let tk_foreign_active = seed_ticket(&deps, "t1/f5@p5", Some("p5"));
    deps.feed
        .apply_for_test(snap_for("p5", "other", TerminalState::Live));
    assert_eq!(
        release_orphan_holder(&deps, "t1", &holder_of(&deps, "t1", "f5", "p5"), None).unwrap(),
        vec![tk_foreign_active]
    );

    // Ended tower refuses orphan release.
    reg(&deps, "t1/f3@p3", "p3", "r3");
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
        release_orphan_holder(&deps, "t1", &holder_of(&deps, "t1", "f3", "p3"), None)
            .unwrap()
            .is_empty()
    );
    assert_eq!(ticket_state(&deps, tk_ended).0, "claimed");
    let _ = std::fs::remove_dir_all(&dir);
}
