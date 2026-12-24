use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::events::insert_event_tx;
use crate::plans::contract::{Plan, PlanActor, PlanEventData, PlanState, PlanStep};
pub use crate::plans::flight_store::{create_flight_plan, get_plan_by_flight, update_flight_plan};
pub(super) use crate::plans::persistence::{
    insert_plan_tx, load_plan_conn, load_plan_step_conn, save_plan_tx,
};
use crate::plans::rules::{PlanChange, apply_act};
use crate::store::{Store, StoreConfig, StoreError, internal};
use rusqlite::{OptionalExtension, Transaction, params};

pub const PLANS_DDL: &str = "
CREATE TABLE plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    flight_id TEXT NOT NULL REFERENCES flights(id) ON DELETE RESTRICT,
    state TEXT NOT NULL CHECK (state IN ('active', 'held', 'complete', 'ended')),
    base TEXT NOT NULL,
    objectives_json TEXT NOT NULL,
    holds INTEGER NOT NULL DEFAULT 0,
    hold_reason TEXT CHECK (hold_reason IS NULL OR hold_reason IN ('declined', 'blocking_standing', 'checker_failed', 'drop', 'criteria', 'objective')),
    hold_step_id TEXT,
    hold_text TEXT,
    hold_value_json TEXT,
    hold_since INTEGER,
    ended_by TEXT CHECK (ended_by IS NULL OR ended_by IN ('pilot', 'checker', 'controller', 'person', 'program')),
    ended_reason TEXT,
    filed_at INTEGER NOT NULL,
    closed_at INTEGER
);
CREATE UNIQUE INDEX idx_plans_open_flight ON plans (flight_id) WHERE state IN ('active', 'held');
CREATE INDEX idx_plans_flight ON plans (flight_id);
CREATE TABLE plan_tickets (
    plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id),
    position INTEGER NOT NULL,
    PRIMARY KEY (plan_id, ticket_id)
);

CREATE TABLE steps (
    plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
    id TEXT NOT NULL,
    position INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('research', 'design', 'spec', 'build')),
    state TEXT NOT NULL CHECK (state IN ('planned', 'open', 'held', 'checking', 'completed', 'dropped')),
    goal TEXT NOT NULL,
    criteria_json TEXT NOT NULL,
    spec TEXT,
    result TEXT,
    dropped_reason TEXT,
    start_tree TEXT,
    estimate_lines INTEGER,
    size_noticed INTEGER NOT NULL DEFAULT 0,
    looks INTEGER,
    patch_json TEXT,
    check_state_json TEXT,
    checker_agent_id TEXT REFERENCES agents(id) ON DELETE RESTRICT,
    started_at INTEGER,
    finished_at INTEGER,
    PRIMARY KEY (plan_id, id)
);
CREATE INDEX idx_steps_plan_position ON steps (plan_id, position);

CREATE TABLE check_items (
    plan_id INTEGER NOT NULL,
    step_id TEXT NOT NULL,
    id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('blocking', 'suggestion')),
    title TEXT NOT NULL,
    evidence TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'fixed', 'declined', 'accepted', 'resolved', 'still_standing', 'actioned', 'ignored', 'duplicate')),
    duplicate_of TEXT,
    PRIMARY KEY (plan_id, step_id, id),
    FOREIGN KEY (plan_id, step_id) REFERENCES steps(plan_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_check_items_step_seq ON check_items (plan_id, step_id, seq);

CREATE TABLE check_item_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id INTEGER NOT NULL,
    step_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    by TEXT NOT NULL CHECK (by IN ('pilot', 'checker', 'controller', 'person', 'program')),
    event TEXT NOT NULL CHECK (event IN ('raised', 'fixed', 'declined', 'accepted', 'reopened', 'resolved', 'still_standing', 'actioned', 'ignored', 'duplicate')),
    places_json TEXT,
    reason TEXT,
    duplicate_of TEXT,
    look INTEGER,
    FOREIGN KEY (plan_id, step_id, item_id) REFERENCES check_items(plan_id, step_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_check_item_events_item ON check_item_events (plan_id, step_id, item_id, id);

CREATE TABLE plan_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
    seq INTEGER NOT NULL,
    at INTEGER NOT NULL,
    who TEXT NOT NULL CHECK (who IN ('pilot', 'checker', 'controller', 'person', 'program')),
    what TEXT NOT NULL CHECK (what IN ('filed', 'started', 'checking', 'passed', 'failed', 'held', 'continued', 'asked', 'approved', 'refused', 'added', 'moved', 'dropped', 'changed', 'completed', 'stopped')),
    step_id TEXT,
    look INTEGER,
    text TEXT NOT NULL,
    UNIQUE (plan_id, seq)
);
";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanOwner {
    pub tower_id: Option<String>,
    pub flight_id: Option<airport_protocol::FlightId>,
    pub callsign: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PlanRecord {
    pub plan: Plan,
    pub owner: PlanOwner,
}

pub(super) fn state_to_str(state: PlanState) -> &'static str {
    match state {
        PlanState::Active => "active",
        PlanState::Held => "held",
        PlanState::Complete => "complete",
        PlanState::Ended => "ended",
    }
}

pub(super) fn plan_event_data(plan: &Plan) -> PlanEventData {
    PlanEventData {
        plan_id: plan.id,
        flight_id: plan.flight_id.clone(),
        callsign: plan.callsign.clone(),
        state: plan.state,
        holds: plan.holds,
    }
}

pub fn get_plan(store: &Store, plan_id: i64) -> Result<Option<PlanRecord>, StoreError> {
    store.with_conn(|conn| load_plan_conn(conn, plan_id))
}

pub fn get_plan_step(
    store: &Store,
    plan_id: i64,
    step_id: &str,
) -> Result<Option<(PlanOwner, Option<PlanStep>)>, StoreError> {
    store.with_conn(|conn| load_plan_step_conn(conn, plan_id, step_id))
}

/// Ends the open plan of a flight whose row is deleted in `tx`. Returns the plan's id and its event,
/// for the caller to clean up its checks and send the event after the commit.
pub(crate) fn end_plan_of_closed_flight_tx(
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    tower_id: &str,
    flight_id: &airport_protocol::FlightId,
    at: i64,
) -> Result<Option<(i64, ServerEvent)>, StoreError> {
    let Some(plan_id): Option<i64> = tx
        .query_row(
            "SELECT id FROM plans
             WHERE flight_id = ?1 AND state IN ('active', 'held')",
            params![flight_id.as_str()],
            |r| r.get(0),
        )
        .optional()
        .map_err(internal)?
    else {
        return Ok(None);
    };
    let Some(record) = load_plan_conn(tx, plan_id)? else {
        return Ok(None);
    };
    let stop = PlanChange::Stop {
        reason: "the flight was closed".into(),
    };
    let plan = apply_act(&record.plan, stop, PlanActor::Program, at)?.plan;
    save_plan_tx(tx, &record.plan, &plan)?;
    let event = insert_event_tx(
        tx,
        cfg,
        EventType::PlanUpdated,
        Some(tower_id.to_string()),
        at,
        ServerEventData::PlanUpdated(plan_event_data(&plan)),
    )?;
    Ok(Some((plan.id, event)))
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::plans::contract::{
        CreateFlightPlanRequest, NewFlightPlanStep, PlanStepKind, PlanText,
    };
    use crate::plans::rules::{HEADLINE_MAX, headline, is_valid_step_id};
    use crate::store::now_ms;
    use tokio::sync::broadcast;

    fn sample_flight_req(flight_id: &str, tickets: Vec<i64>) -> CreateFlightPlanRequest {
        CreateFlightPlanRequest {
            flight_id: airport_protocol::FlightId::new(flight_id),
            base: "main".into(),
            objectives: vec![PlanText("Ship it".into())],
            tickets,
            steps: vec![NewFlightPlanStep {
                id: "build".into(),
                kind: PlanStepKind::Build,
                goal: "Build it".into(),
                criteria: vec![PlanText("tests pass".into())],
                estimate_lines: None,
            }],
        }
    }

    #[test]
    fn headline_collapses_whitespace_and_truncates_at_word_boundary() {
        assert_eq!(headline("  hello   world \n second line "), "hello world");
        let exact_200 = "a".repeat(HEADLINE_MAX);
        assert_eq!(headline(&exact_200), exact_200);
        let straddle = format!("{} abcdefghij", "a".repeat(195));
        assert_eq!(headline(&straddle), format!("{}…", "a".repeat(195)));
        let long_word = "x".repeat(250);
        assert_eq!(
            headline(&long_word),
            format!("{}…", "x".repeat(HEADLINE_MAX - 1))
        );
    }

    #[test]
    fn valid_step_id_matches_contract_pattern() {
        assert!(is_valid_step_id("build"));
        assert!(is_valid_step_id("build-2"));
        assert!(!is_valid_step_id(""));
        assert!(!is_valid_step_id("-build"));
        assert!(!is_valid_step_id("Build"));
        assert!(!is_valid_step_id("build_1"));
    }

    struct TempHome(std::path::PathBuf);

    impl TempHome {
        fn new(label: &str) -> Self {
            static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "airport-plans-{label}-{}-{}-{n}",
                std::process::id(),
                now_ms()
            ));
            std::fs::create_dir_all(&dir).expect("create temp dir");
            Self(dir)
        }

        fn open_store(&self) -> Store {
            Store::open_for_test(
                &self.0.join("airport.db"),
                &self.0,
                crate::store::StoreConfig::default(),
            )
            .expect("open store")
        }
    }

    impl Drop for TempHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn seed_tower(store: &Store, tower_id: &str) {
        store
            .with_conn(|conn| {
                conn.execute(
                    "INSERT INTO towers (id, place_key, folder, label, created_at)
                     VALUES (?1, 'pk', '/tmp/test', 'test', 1)",
                    params![tower_id],
                )
                .map_err(internal)?;
                Ok(())
            })
            .expect("seed tower");
    }

    #[test]
    fn corrupt_plan_json_fails_without_affecting_other_flights() {
        let home = TempHome::new("corrupt-json");
        let store = home.open_store();
        seed_tower(&store, "t1");
        store
            .with_conn(|c| {
                for (fid, cs) in [
                    ("fl_00000000000000a1", "f-good"),
                    ("fl_00000000000000a2", "f-bad"),
                ] {
                    c.execute(
                        "INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, created_at)
                         VALUES (?1, 't1', ?2, 'T', 'C', '{}', 1)",
                        params![fid, cs],
                    )
                    .map_err(internal)?;
                    c.execute(
                        "INSERT INTO flight_state (flight_id, launched, copy_json, status) VALUES (?1, 1, '{}', 'open')",
                        params![fid],
                    )
                    .map_err(internal)?;
                }
                Ok(())
            })
            .unwrap();
        let (events_tx, _) = broadcast::channel(16);
        let good_owner = PlanOwner {
            tower_id: Some("t1".into()),
            flight_id: Some(airport_protocol::FlightId::new("fl_00000000000000a1")),
            callsign: Some("f-good".into()),
        };
        let bad_owner = PlanOwner {
            tower_id: Some("t1".into()),
            flight_id: Some(airport_protocol::FlightId::new("fl_00000000000000a2")),
            callsign: Some("f-bad".into()),
        };

        let good = create_flight_plan(
            &store,
            &events_tx,
            sample_flight_req("fl_00000000000000a1", vec![]),
            good_owner,
            false,
            |_| true,
        )
        .expect("create good plan");
        let bad = create_flight_plan(
            &store,
            &events_tx,
            sample_flight_req("fl_00000000000000a2", vec![]),
            bad_owner,
            false,
            |_| true,
        )
        .expect("create bad plan");

        store
            .with_conn(|conn| {
                conn.execute(
                    "UPDATE plans SET objectives_json = '{corrupt-json' WHERE id = ?1",
                    params![bad.id],
                )
                .map_err(internal)
            })
            .expect("corrupt objectives_json column");

        let err = get_plan_by_flight(
            &store,
            Some("t1"),
            &airport_protocol::FlightId::new("fl_00000000000000a2"),
        )
        .unwrap_err();
        assert!(matches!(err, StoreError::Internal(msg) if msg.contains("JSON")));
        assert!(get_plan(&store, bad.id).is_err());

        let read_good = get_plan_by_flight(
            &store,
            Some("t1"),
            &airport_protocol::FlightId::new("fl_00000000000000a1"),
        )
        .expect("good flight read succeeds")
        .expect("good plan exists");
        assert_eq!(read_good.plan.id, good.id);
    }
}
