use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::plans::contract::{CreatePlanRequest, Plan, PlanActRequest, PlanEventData, PlanState};
use crate::plans::rules::{apply_act, new_plan};
use crate::store::{Store, StoreError, insert_event_tx, now_ms};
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
    ON flight_plans (omp_session_id) WHERE state IN ('active', 'held');
CREATE INDEX IF NOT EXISTS idx_flight_plans_session
    ON flight_plans (omp_session_id);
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
fn internal(e: impl std::fmt::Display) -> StoreError {
    StoreError::Internal(e.to_string())
}

fn state_to_str(s: PlanState) -> &'static str {
    match s {
        PlanState::Active => "active",
        PlanState::Held => "held",
        PlanState::Complete => "complete",
        PlanState::Ended => "ended",
    }
}

fn parse_record(
    id: i64,
    session: String,
    tower_id: Option<String>,
    flight_id: Option<String>,
    terminal_key: Option<String>,
    doc: String,
) -> Result<PlanRecord, StoreError> {
    let plan: Plan = serde_json::from_str(&doc).map_err(|_| {
        StoreError::Internal(format!(
            "flight plan {id} of {session} cannot be read: its document is not JSON"
        ))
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
        state: plan.state,
        holds: plan.holds,
    }
}

pub fn create_plan(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    req: CreatePlanRequest,
    owner: PlanOwner,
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

        let insert_res: rusqlite::Result<(i64, i64)> = match explicit_id {
            Some(eid) => tx.query_row(
                "INSERT INTO flight_plans (id, omp_session_id, tower_id, flight_id, terminal_key, state, holds, doc)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, (SELECT COALESCE(MAX(holds), 0) FROM flight_plans WHERE omp_session_id = ?2), '{}')
                 RETURNING id, holds",
                params![
                    eid,
                    &plan.omp_session_id,
                    &owner.tower_id,
                    &owner.flight_id,
                    &owner.terminal_key,
                    state_to_str(plan.state)
                ],
                |r| Ok((r.get(0)?, r.get(1)?)),
            ),
            None => tx.query_row(
                "INSERT INTO flight_plans (omp_session_id, tower_id, flight_id, terminal_key, state, holds, doc)
                 VALUES (?1, ?2, ?3, ?4, ?5, (SELECT COALESCE(MAX(holds), 0) FROM flight_plans WHERE omp_session_id = ?1), '{}')
                 RETURNING id, holds",
                params![
                    &plan.omp_session_id,
                    &owner.tower_id,
                    &owner.flight_id,
                    &owner.terminal_key,
                    state_to_str(plan.state)
                ],
                |r| Ok((r.get(0)?, r.get(1)?)),
            ),
        };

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
            "UPDATE flight_plans SET state = ?1, holds = ?2, doc = ?3 WHERE id = ?4",
            params![state_to_str(plan.state), plan.holds, doc, plan.id],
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
        let row = conn
            .query_row(
                "SELECT id, omp_session_id, tower_id, flight_id, terminal_key, doc
                 FROM flight_plans WHERE id = ?1",
                params![plan_id],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, String>(5)?,
                    ))
                },
            )
            .optional()
            .map_err(internal)?;
        row.map(|(id, sess, tid, fid, tkey, doc)| parse_record(id, sess, tid, fid, tkey, doc))
            .transpose()
    })
}

pub fn get_plan_by_session(
    store: &Store,
    omp_session_id: &str,
) -> Result<Option<PlanRecord>, StoreError> {
    store.with_conn(|conn| {
        let row = conn
            .query_row(
                "SELECT id, omp_session_id, tower_id, flight_id, terminal_key, doc
                 FROM flight_plans WHERE omp_session_id = ?1
                 ORDER BY state IN ('active', 'held') DESC, id DESC LIMIT 1",
                params![omp_session_id],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, String>(5)?,
                    ))
                },
            )
            .optional()
            .map_err(internal)?;
        row.map(|(id, sess, tid, fid, tkey, doc)| parse_record(id, sess, tid, fid, tkey, doc))
            .transpose()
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

        let row = tx
            .query_row(
                "SELECT id, omp_session_id, tower_id, flight_id, terminal_key, doc
                 FROM flight_plans WHERE id = ?1",
                params![plan_id],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, String>(5)?,
                    ))
                },
            )
            .optional()
            .map_err(internal)?;

        let Some((id, sess, tid, fid, tkey, doc)) = row else {
            return Err(StoreError::NotFound(format!("plan {plan_id} not found")));
        };
        let record = parse_record(id, sess, tid, fid, tkey, doc)?;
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
        let long = format!("{} tail", "word ".repeat(50));
        let h = headline(&long);
        assert!(h.chars().count() <= HEADLINE_MAX);
        assert!(h.ends_with('…'));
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
}
