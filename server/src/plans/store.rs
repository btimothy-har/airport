use crate::agents::pilot_session_key_matches;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::plans::contract::{
    CreateFlightPlanRequest, CreatePlanRequest, Plan, PlanActRequest, PlanEventData, PlanItem,
    PlanState,
};
use crate::plans::rules::{apply_act, new_flight_plan, new_plan};
use crate::store::{Store, StoreError, insert_event_tx, internal, now_ms};
use rusqlite::{ErrorCode, OptionalExtension, TransactionBehavior, params};
use tokio::sync::broadcast;

pub const PLANS_DDL: &str = "
CREATE TABLE IF NOT EXISTS flight_plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    omp_session_id TEXT NOT NULL,
    tower_id TEXT,
    flight_id TEXT,
    terminal_key TEXT,
    state TEXT NOT NULL CHECK (state IN ('active', 'held', 'complete', 'ended')),
    holds INTEGER NOT NULL DEFAULT 0,
    doc TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_flight_plans_open
    ON flight_plans (omp_session_id) WHERE omp_session_id != '' AND state IN ('active', 'held');
CREATE INDEX IF NOT EXISTS idx_flight_plans_session
    ON flight_plans (omp_session_id) WHERE omp_session_id != '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_flight_plans_open_flight
    ON flight_plans (tower_id, flight_id)
    WHERE omp_session_id = '' AND tower_id IS NOT NULL AND flight_id IS NOT NULL AND state IN ('active', 'held');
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

fn state_to_str(s: PlanState) -> &'static str {
    match s {
        PlanState::Active => "active",
        PlanState::Held => "held",
        PlanState::Complete => "complete",
        PlanState::Ended => "ended",
    }
}

const SELECT_COLS: &str = "id, omp_session_id, tower_id, flight_id, terminal_key, doc";

fn row_to_record(r: &rusqlite::Row<'_>) -> rusqlite::Result<PlanRecord> {
    let id: i64 = r.get(0)?;
    let session: String = r.get(1)?;
    let tower_id: Option<String> = r.get(2)?;
    let flight_id: Option<String> = r.get(3)?;
    let terminal_key: Option<String> = r.get(4)?;
    let doc: String = r.get(5)?;
    let plan: Plan = serde_json::from_str(&doc).map_err(|_| {
        rusqlite::Error::FromSqlConversionFailure(
            5,
            rusqlite::types::Type::Text,
            format!("flight plan {id} of {session} cannot be read: its document is not JSON")
                .into(),
        )
    })?;
    Ok(PlanRecord {
        plan,
        owner: PlanOwner {
            tower_id,
            flight_id,
            terminal_key,
        },
    })
}

fn plan_event_data(plan: &Plan) -> PlanEventData {
    PlanEventData {
        plan_id: plan.id,
        omp_session_id: plan.omp_session_id.clone(),
        flight_id: plan.flight_id.clone(),
        state: plan.state,
        holds: plan.holds,
    }
}

fn pilot_owns_session(
    tx: &rusqlite::Transaction<'_>,
    owner: &PlanOwner,
    omp_session_id: &str,
) -> Result<bool, StoreError> {
    let (Some(tower_id), Some(terminal_key)) =
        (owner.tower_id.as_deref(), owner.terminal_key.as_deref())
    else {
        return Ok(false);
    };
    let mut stmt = tx
        .prepare(
            "SELECT key FROM sessions
             WHERE tower_id = ?1 AND terminal = ?2 AND omp_session_id = ?3",
        )
        .map_err(internal)?;
    let rows = stmt
        .query_map(params![tower_id, terminal_key, omp_session_id], |r| {
            r.get::<_, String>(0)
        })
        .map_err(internal)?;
    for row in rows {
        let key = row.map_err(internal)?;
        if pilot_session_key_matches(tower_id, owner.flight_id.as_deref(), terminal_key, &key) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn create_plan(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    req: CreatePlanRequest,
    owner: PlanOwner,
    require_pilot_session: bool,
    same_scope: impl FnOnce(&PlanOwner) -> bool,
) -> Result<Plan, StoreError> {
    let at = now_ms();
    let explicit_id = req.id;
    let mut plan = new_plan(req, at)?;
    let cfg = store.cfg();

    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;

        if require_pilot_session && !pilot_owns_session(&tx, &owner, &plan.omp_session_id)? {
            return Err(StoreError::Forbidden(
                "pilots can only file a plan for their own session".into(),
            ));
        }

        let existing: Option<(i64, PlanOwner)> = tx
            .query_row(
                "SELECT id, tower_id, flight_id, terminal_key FROM flight_plans
                 WHERE omp_session_id = ?1 AND state IN ('active', 'held')",
                params![&plan.omp_session_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        PlanOwner {
                            tower_id: r.get(1)?,
                            flight_id: r.get(2)?,
                            terminal_key: r.get(3)?,
                        },
                    ))
                },
            )
            .optional()
            .map_err(internal)?;

        if let Some((open_id, open_owner)) = existing {
            if same_scope(&open_owner) {
                return Err(StoreError::Conflict(format!(
                    "flight plan {open_id} is open: only a person ends a plan (/flightplan stop <reason>)"
                )));
            }
            return Err(StoreError::Conflict(
                "session already has an open flight plan".into(),
            ));
        }

        let insert_res: rusqlite::Result<(i64, i64)> = tx.query_row(
            "INSERT INTO flight_plans (id, omp_session_id, tower_id, flight_id, terminal_key, state, holds, doc)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, (SELECT COALESCE(MAX(holds), 0) FROM flight_plans WHERE omp_session_id = ?2), '{}')
             RETURNING id, holds",
            params![
                explicit_id,
                &plan.omp_session_id,
                &owner.tower_id,
                &owner.flight_id,
                &owner.terminal_key,
                state_to_str(plan.state)
            ],
            |r| Ok((r.get(0)?, r.get(1)?)),
        );

        let (id, holds) = match insert_res {
            Ok(pair) => pair,
            Err(rusqlite::Error::SqliteFailure(f, _))
                if matches!(f.code, ErrorCode::ConstraintViolation) =>
            {
                return Err(StoreError::Conflict(
                    "flight plan id or open session already exists".into(),
                ));
            }
            Err(e) => return Err(internal(e)),
        };

        plan.id = id;
        plan.holds = holds;
        let doc = serde_json::to_string(&plan).map_err(internal)?;
        tx.execute(
            "UPDATE flight_plans SET doc = ?1 WHERE id = ?2",
            params![doc, plan.id],
        )
        .map_err(internal)?;

        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::PlanUpdated,
            owner.tower_id.clone(),
            at,
            ServerEventData::PlanUpdated(plan_event_data(&plan)),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok(plan)
    })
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

pub fn get_plan_by_session(
    store: &Store,
    omp_session_id: &str,
) -> Result<Option<PlanRecord>, StoreError> {
    store.with_conn(|conn| {
        conn.query_row(
            &format!(
                "SELECT {SELECT_COLS} FROM flight_plans WHERE omp_session_id = ?1
                 ORDER BY state IN ('active', 'held') DESC, id DESC LIMIT 1"
            ),
            params![omp_session_id],
            row_to_record,
        )
        .optional()
        .map_err(internal)
    })
}

pub fn create_flight_plan(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    req: CreateFlightPlanRequest,
    owner: PlanOwner,
    require_pilot_flight: bool,
    same_scope: impl FnOnce(&PlanOwner) -> bool,
) -> Result<Plan, StoreError> {
    let at = now_ms();
    let mut plan = new_flight_plan(req, at)?;
    let flight_id = plan
        .flight_id
        .clone()
        .ok_or_else(|| StoreError::BadRequest("flight_id must be non-empty".into()))?;
    if require_pilot_flight && owner.flight_id.as_deref() != Some(flight_id.as_str()) {
        return Err(StoreError::Forbidden(
            "pilots can only file a plan for their own flight".into(),
        ));
    }
    let tower_id = owner.tower_id.clone();
    let cfg = store.cfg();

    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;

        let existing: Option<(i64, PlanOwner)> = tx
            .query_row(
                "SELECT id, tower_id, flight_id, terminal_key FROM flight_plans
                 WHERE omp_session_id = '' AND tower_id IS ?1 AND flight_id = ?2 AND state IN ('active', 'held')",
                params![&tower_id, &flight_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        PlanOwner {
                            tower_id: r.get(1)?,
                            flight_id: r.get(2)?,
                            terminal_key: r.get(3)?,
                        },
                    ))
                },
            )
            .optional()
            .map_err(internal)?;
        if let Some((open_id, open_owner)) = existing {
            if same_scope(&open_owner) {
                return Err(StoreError::Conflict(format!(
                    "flight plan {open_id} is open: only a person ends a plan (/flightplan stop <reason>)"
                )));
            }
            return Err(StoreError::Conflict(
                "flight already has an open flight plan".into(),
            ));
        }

        let insert_res: rusqlite::Result<(i64, i64)> = tx.query_row(
            "INSERT INTO flight_plans (omp_session_id, tower_id, flight_id, terminal_key, state, holds, doc)
             VALUES ('', ?1, ?2, ?3, ?4, (SELECT COALESCE(MAX(holds), 0) FROM flight_plans WHERE tower_id IS ?1 AND flight_id = ?2), '{}')
             RETURNING id, holds",
            params![
                &tower_id,
                &flight_id,
                &owner.terminal_key,
                state_to_str(plan.state)
            ],
            |r| Ok((r.get(0)?, r.get(1)?)),
        );
        let (id, holds) = match insert_res {
            Ok(pair) => pair,
            Err(rusqlite::Error::SqliteFailure(f, _))
                if matches!(f.code, ErrorCode::ConstraintViolation) =>
            {
                return Err(StoreError::Conflict(
                    "flight already has an open flight plan".into(),
                ));
            }
            Err(e) => return Err(internal(e)),
        };

        plan.id = id;
        plan.holds = holds;
        let doc = serde_json::to_string(&plan).map_err(internal)?;
        tx.execute(
            "UPDATE flight_plans SET doc = ?1 WHERE id = ?2",
            params![doc, plan.id],
        )
        .map_err(internal)?;

        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::PlanUpdated,
            tower_id,
            at,
            ServerEventData::PlanUpdated(plan_event_data(&plan)),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok(plan)
    })
}

pub fn get_plan_by_flight(
    store: &Store,
    tower_id: Option<&str>,
    flight_id: &str,
) -> Result<Option<PlanRecord>, StoreError> {
    store.with_conn(|conn| {
        let sql = if tower_id.is_some() {
            format!(
                "SELECT {SELECT_COLS} FROM flight_plans
                 WHERE omp_session_id = '' AND tower_id = ?1 AND flight_id = ?2
                 ORDER BY state IN ('active', 'held') DESC, id DESC LIMIT 1"
            )
        } else {
            format!(
                "SELECT {SELECT_COLS} FROM flight_plans
                 WHERE omp_session_id = '' AND flight_id = ?1
                 ORDER BY state IN ('active', 'held') DESC, id DESC LIMIT 1"
            )
        };
        if let Some(tid) = tower_id {
            conn.query_row(&sql, params![tid, flight_id], row_to_record)
        } else {
            conn.query_row(&sql, params![flight_id], row_to_record)
        }
        .optional()
        .map_err(internal)
    })
}

pub fn get_plan_item(
    store: &Store,
    plan_id: i64,
    step_id: &str,
    item_id: &str,
) -> Result<Option<(PlanOwner, PlanItem)>, StoreError> {
    let Some(record) = get_plan(store, plan_id)? else {
        return Ok(None);
    };
    let item = record
        .plan
        .steps
        .into_iter()
        .find(|s| s.id == step_id)
        .and_then(|s| s.items.into_iter().find(|i| i.id == item_id));
    Ok(item.map(|i| (record.owner, i)))
}

/// Persists a flight-keyed plan mutation atomically, clears `held` conditions on unhold, and emits `PlanUpdated`.
pub fn update_flight_plan<R>(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    plan_id: i64,
    authorize: impl FnOnce(&PlanOwner) -> Result<(), StoreError>,
    mutate: impl FnOnce(&Plan, i64) -> Result<(Plan, R), StoreError>,
) -> Result<(Plan, R), StoreError> {
    let at = now_ms();
    let cfg = store.cfg();
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let Some(record) = tx
            .query_row(
                &format!("SELECT {SELECT_COLS} FROM flight_plans WHERE id = ?1 AND omp_session_id = ''"),
                params![plan_id],
                row_to_record,
            )
            .optional()
            .map_err(internal)?
        else {
            return Err(StoreError::NotFound(format!("plan {plan_id} not found")));
        };
        authorize(&record.owner)?;
        let (next_plan, extra) = mutate(&record.plan, at)?;
        let next_doc = serde_json::to_string(&next_plan).map_err(internal)?;
        tx.execute(
            "UPDATE flight_plans SET state = ?1, holds = ?2, doc = ?3 WHERE id = ?4",
            params![
                state_to_str(next_plan.state),
                next_plan.holds,
                next_doc,
                next_plan.id
            ],
        )
        .map_err(internal)?;
        if record.plan.state == PlanState::Held
            && next_plan.state != PlanState::Held
            && let (Some(tid), Some(fid), Some(term)) = (
                record.owner.tower_id.as_deref(),
                record.owner.flight_id.as_deref(),
                record.owner.terminal_key.as_deref(),
            )
        {
            let ft = format!("{fid}@{term}");
            tx.execute(
                "DELETE FROM flight_conditions WHERE tower_id = ?1 AND flight_terminal = ?2 AND condition = 'held'",
                params![tid, ft],
            )
            .map_err(internal)?;
        }
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::PlanUpdated,
            record.owner.tower_id,
            at,
            ServerEventData::PlanUpdated(plan_event_data(&next_plan)),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok((next_plan, extra))
    })
}

pub fn act_on_plan(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    plan_id: i64,
    req: PlanActRequest,
    authorize: impl FnOnce(&PlanOwner, &PlanActRequest) -> Result<(), StoreError>,
) -> Result<Plan, StoreError> {
    let at = now_ms();
    let cfg = store.cfg();

    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;

        let Some(record) = tx
            .query_row(
                &format!("SELECT {SELECT_COLS} FROM flight_plans WHERE id = ?1"),
                params![plan_id],
                row_to_record,
            )
            .optional()
            .map_err(internal)?
        else {
            return Err(StoreError::NotFound(format!("plan {plan_id} not found")));
        };
        authorize(&record.owner, &req)?;

        let outcome = apply_act(&record.plan, req.act, req.by, at)?;
        if !outcome.mutated {
            tx.commit().map_err(internal)?;
            return Ok(outcome.plan);
        }

        let next_doc = serde_json::to_string(&outcome.plan).map_err(internal)?;
        tx.execute(
            "UPDATE flight_plans SET state = ?1, holds = ?2, doc = ?3 WHERE id = ?4",
            params![
                state_to_str(outcome.plan.state),
                outcome.plan.holds,
                next_doc,
                outcome.plan.id
            ],
        )
        .map_err(internal)?;
        if record.plan.state == PlanState::Held
            && outcome.plan.state != PlanState::Held
            && let (Some(tid), Some(fid), Some(term)) = (
                record.owner.tower_id.as_deref(),
                record.owner.flight_id.as_deref(),
                record.owner.terminal_key.as_deref(),
            )
        {
            let ft = format!("{fid}@{term}");
            tx.execute(
                "DELETE FROM flight_conditions WHERE tower_id = ?1 AND flight_terminal = ?2 AND condition = 'held'",
                params![tid, ft],
            )
            .map_err(internal)?;
        }

        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::PlanUpdated,
            record.owner.tower_id,
            at,
            ServerEventData::PlanUpdated(plan_event_data(&outcome.plan)),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok(outcome.plan)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plans::contract::{
        NewPlanStep, PlanAct, PlanActor, PlanCommandResult, PlanFinding, PlanPriority,
        PlanStepKind, PlanText, PlanVerdict,
    };
    use crate::plans::rules::{HEADLINE_MAX, headline, is_valid_step_id};

    fn sample_req() -> CreatePlanRequest {
        CreatePlanRequest {
            id: None,
            omp_session_id: "s1".into(),
            base: "main".into(),
            objectives: vec![PlanText("Ship it".into())],
            tickets: vec![5],
            steps: vec![
                NewPlanStep {
                    id: "build".into(),
                    kind: PlanStepKind::Build,
                    goal: "Build it".into(),
                    criteria: vec![PlanText("tests pass".into())],
                },
                NewPlanStep {
                    id: "review".into(),
                    kind: PlanStepKind::Review,
                    goal: "Review it".into(),
                    criteria: vec![],
                },
            ],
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
    }

    #[test]
    fn idempotent_start_returns_mutated_false() {
        let p = new_plan(sample_req(), 100).unwrap();
        let o1 = apply_act(
            &p,
            PlanAct::Start {
                id: "build".into(),
                spec: Some("spec.md".into()),
                base_commit: Some("abc".into()),
            },
            PlanActor::Pilot,
            200,
        )
        .unwrap();
        assert!(o1.mutated);
        assert_eq!(
            o1.plan.steps[0].base_commit_at_start.as_deref(),
            Some("abc")
        );

        let o2 = apply_act(
            &o1.plan,
            PlanAct::Start {
                id: "build".into(),
                spec: Some("other.md".into()),
                base_commit: Some("def".into()),
            },
            PlanActor::Pilot,
            300,
        )
        .unwrap();
        assert!(!o2.mutated);
        assert_eq!(o2.plan.steps[0].started, Some(200));
        assert_eq!(
            o2.plan.steps[0].base_commit_at_start.as_deref(),
            Some("abc")
        );
    }

    #[test]
    fn verdict_try_consumption_separates_commands_and_priority() {
        let p = new_plan(sample_req(), 100).unwrap();
        let p = apply_act(
            &p,
            PlanAct::Start {
                id: "build".into(),
                spec: None,
                base_commit: None,
            },
            PlanActor::Pilot,
            101,
        )
        .unwrap()
        .plan;
        let p = apply_act(
            &p,
            PlanAct::End {
                id: "build".into(),
                result: "done".into(),
                commits: vec![PlanText("c1".into())],
                answers: vec![],
            },
            PlanActor::Pilot,
            102,
        )
        .unwrap()
        .plan;

        // P2-only with exit-0 command does not consume a try.
        let p_non_blocking = apply_act(
            &p,
            PlanAct::Verdict {
                id: "build".into(),
                n: 1,
                verdict: PlanVerdict::Fail,
                explanation: "nit".into(),
                findings: vec![PlanFinding {
                    priority: PlanPriority::P2,
                    title: "nit".into(),
                    evidence: "style".into(),
                    answer: None,
                }],
                corrections: vec![],
                commands: vec![PlanCommandResult {
                    command: "cargo test".into(),
                    exit_code: 0,
                }],
                checker: "c1".into(),
            },
            PlanActor::Checker,
            103,
        )
        .unwrap()
        .plan;
        assert_eq!(p_non_blocking.steps[0].fails, 0);
        assert_eq!(p_non_blocking.state, PlanState::Active);

        // Empty findings with exit-0 command DOES consume a try.
        let p_empty = apply_act(
            &p,
            PlanAct::Verdict {
                id: "build".into(),
                n: 1,
                verdict: PlanVerdict::Fail,
                explanation: "prose only".into(),
                findings: vec![],
                corrections: vec![],
                commands: vec![PlanCommandResult {
                    command: "cargo test".into(),
                    exit_code: 0,
                }],
                checker: "c1".into(),
            },
            PlanActor::Checker,
            103,
        )
        .unwrap()
        .plan;
        assert_eq!(p_empty.steps[0].fails, 1);
    }

    #[test]
    fn verdict_on_checking_step_without_open_check_returns_conflict() {
        let mut p = new_plan(sample_req(), 100).unwrap();
        p.steps[0].state = crate::plans::contract::PlanStepState::Checking;
        let err = apply_act(
            &p,
            PlanAct::Verdict {
                id: "build".into(),
                n: 1,
                verdict: PlanVerdict::Pass,
                explanation: "ok".into(),
                findings: vec![],
                corrections: vec![],
                commands: vec![],
                checker: "c1".into(),
            },
            PlanActor::Checker,
            101,
        )
        .unwrap_err();
        assert!(matches!(err, StoreError::Conflict(msg) if msg.contains("has no open check")));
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
    fn corrupt_plan_json_fails_with_plan_and_session_error_without_affecting_other_sessions() {
        let home = TempHome::new("corrupt-json");
        let store = home.open_store();
        let (events_tx, _) = broadcast::channel(16);
        let owner = PlanOwner {
            tower_id: Some("t1".into()),
            flight_id: Some("f1".into()),
            terminal_key: Some("term-1".into()),
        };

        let mut good_req = sample_req();
        good_req.omp_session_id = "sess-good".into();
        let good = create_plan(&store, &events_tx, good_req, owner.clone(), false, |_| true)
            .expect("create good plan");

        let mut bad_req = sample_req();
        bad_req.omp_session_id = "sess-bad".into();
        let bad = create_plan(&store, &events_tx, bad_req, owner, false, |_| true)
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

        let err_by_session = get_plan_by_session(&store, "sess-bad").unwrap_err();
        match err_by_session {
            StoreError::Internal(msg) => {
                assert!(
                    msg.contains(&format!("flight plan {} of sess-bad", bad.id)),
                    "expected plan and session in error, got: {msg}"
                );
                assert!(msg.contains("not JSON"), "expected JSON error, got: {msg}");
            }
            other => panic!("expected Internal error for corrupt doc, got: {other:?}"),
        }

        let err_by_id = get_plan(&store, bad.id).unwrap_err();
        assert!(matches!(
            &err_by_id,
            StoreError::Internal(msg)
                if msg.contains(&format!("flight plan {} of sess-bad", bad.id))
        ));

        let read_good = get_plan_by_session(&store, "sess-good")
            .expect("good session read succeeds")
            .expect("good plan exists");
        assert_eq!(read_good.plan.id, good.id);
        assert_eq!(read_good.plan.omp_session_id, "sess-good");
    }
}
