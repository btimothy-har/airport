use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::plans::contract::{Plan, PlanActor, PlanEventData, PlanState};
pub use crate::plans::flight_store::{create_flight_plan, get_plan_by_flight, update_flight_plan};
use crate::plans::rules::{PlanChange, apply_act};
use crate::store::{Store, StoreConfig, StoreError, insert_event_tx, internal};
use rusqlite::{OptionalExtension, Transaction, params};

pub const PLANS_DDL: &str = "
CREATE TABLE IF NOT EXISTS flight_plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tower_id TEXT,
    flight_id TEXT,
    terminal_key TEXT,
    state TEXT NOT NULL CHECK (state IN ('active', 'held', 'complete', 'ended')),
    holds INTEGER NOT NULL DEFAULT 0,
    doc TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_flight_plans_open_flight
    ON flight_plans (tower_id, flight_id)
    WHERE tower_id IS NOT NULL AND flight_id IS NOT NULL AND state IN ('active', 'held');
CREATE INDEX IF NOT EXISTS idx_flight_plans_flight
    ON flight_plans (tower_id, flight_id) WHERE flight_id IS NOT NULL;
";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanOwner {
    pub tower_id: Option<String>,
    pub flight_id: Option<String>,
    pub terminal_key: Option<String>,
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

pub(super) const SELECT_COLS: &str = "id, tower_id, flight_id, terminal_key, doc";

pub(super) fn row_to_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<PlanRecord> {
    let id: i64 = row.get(0)?;
    let owner = PlanOwner {
        tower_id: row.get(1)?,
        flight_id: row.get(2)?,
        terminal_key: row.get(3)?,
    };
    let doc: String = row.get(4)?;
    let plan: Plan = serde_json::from_str(&doc).map_err(|err| {
        let flight = owner.flight_id.as_deref().unwrap_or("unknown");
        rusqlite::Error::FromSqlConversionFailure(
            4,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("flight plan {id} of flight {flight} is not JSON: {err}"),
            )),
        )
    })?;
    Ok(PlanRecord { plan, owner })
}

pub(super) fn plan_event_data(plan: &Plan) -> PlanEventData {
    PlanEventData {
        plan_id: plan.id,
        flight_id: plan.flight_id.clone(),
        state: plan.state,
        holds: plan.holds,
    }
}

pub fn get_plan(store: &Store, plan_id: i64) -> Result<Option<PlanRecord>, StoreError> {
    store.with_conn(|conn| {
        conn.query_row(
            &format!("SELECT {SELECT_COLS} FROM flight_plans WHERE id = ?1"),
            params![plan_id],
            row_to_record,
        )
        .optional()
        .map_err(internal)
    })
}

/// Ends the open plan of a flight whose row is deleted in `tx`. Returns the plan's id and its event,
/// for the caller to clean up its checks and send the event after the commit.
pub(crate) fn end_plan_of_closed_flight_tx(
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    tower_id: &str,
    flight_id: &str,
    at: i64,
) -> Result<Option<(i64, ServerEvent)>, StoreError> {
    let Some(record) = tx
        .query_row(
            &format!(
                "SELECT {SELECT_COLS} FROM flight_plans
                 WHERE tower_id = ?1 AND flight_id = ?2 AND state IN ('active', 'held')"
            ),
            params![tower_id, flight_id],
            row_to_record,
        )
        .optional()
        .map_err(internal)?
    else {
        return Ok(None);
    };
    let stop = PlanChange::Stop {
        reason: "the flight was closed".into(),
    };
    let plan = apply_act(&record.plan, stop, PlanActor::Program, at)?.plan;
    let doc = serde_json::to_string(&plan).map_err(internal)?;
    tx.execute(
        "UPDATE flight_plans SET state = ?1, doc = ?2 WHERE id = ?3",
        params![state_to_str(plan.state), doc, plan.id],
    )
    .map_err(internal)?;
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

    fn sample_flight_req(flight_id: &str) -> CreateFlightPlanRequest {
        CreateFlightPlanRequest {
            flight_id: flight_id.into(),
            base: "main".into(),
            objectives: vec![PlanText("Ship it".into())],
            tickets: vec![5],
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

    #[test]
    fn corrupt_plan_json_fails_without_affecting_other_flights() {
        let home = TempHome::new("corrupt-json");
        let store = home.open_store();
        let (events_tx, _) = broadcast::channel(16);
        let tower_id = store
            .create_tower(
                crate::agents::towers::CreateTowerRequest {
                    place_key: "/tmp/repo-corrupt".into(),
                    folder: Some("/tmp/repo-corrupt".into()),
                    label: None,
                    controller_terminal_key: None,
                    workspace_id: None,
                    reports_enabled: None,
                    space_folder: None,
                    repo: None,
                    controller: None,
                },
                &events_tx,
            )
            .expect("create tower")
            .id;
        let good_owner = PlanOwner {
            tower_id: Some(tower_id.clone()),
            flight_id: Some("f-good".into()),
            terminal_key: Some("term-1".into()),
        };
        let bad_owner = PlanOwner {
            tower_id: Some(tower_id.clone()),
            flight_id: Some("f-bad".into()),
            terminal_key: Some("term-2".into()),
        };

        let good = create_flight_plan(
            &store,
            &events_tx,
            sample_flight_req("f-good"),
            good_owner,
            false,
            |_| true,
        )
        .expect("create good plan");
        let bad = create_flight_plan(
            &store,
            &events_tx,
            sample_flight_req("f-bad"),
            bad_owner,
            false,
            |_| true,
        )
        .expect("create bad plan");

        store
            .with_conn(|conn| {
                conn.execute(
                    "UPDATE flight_plans SET doc = '{corrupt-json' WHERE id = ?1",
                    params![bad.id],
                )
                .map_err(internal)
            })
            .expect("corrupt doc column");

        let err = get_plan_by_flight(&store, Some(&tower_id), "f-bad").unwrap_err();
        assert!(matches!(err, StoreError::Internal(msg) if msg.contains("not JSON")));
        assert!(get_plan(&store, bad.id).is_err());

        let read_good = get_plan_by_flight(&store, Some(&tower_id), "f-good")
            .expect("good flight read succeeds")
            .expect("good plan exists");
        assert_eq!(read_good.plan.id, good.id);
    }
}
