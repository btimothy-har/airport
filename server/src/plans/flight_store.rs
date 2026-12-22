//! Flight-keyed plan persistence helpers sharing the `flight_plans` table with `store.rs`.

use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::plans::contract::{CreateFlightPlanRequest, Plan, PlanItem, PlanState};
use crate::plans::rules::new_flight_plan;
use crate::plans::store::{
    PlanOwner, PlanRecord, SELECT_COLS, get_plan, plan_event_data, row_to_record, state_to_str,
};
use crate::store::{Store, StoreError, insert_event_tx, internal, now_ms};
use rusqlite::{ErrorCode, OptionalExtension, TransactionBehavior, params};
use tokio::sync::broadcast;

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
    mutate: impl FnOnce(&Plan, i64) -> Result<(Option<Plan>, R), StoreError>,
) -> Result<(Plan, R), StoreError> {
    let (plan, extra, _) =
        update_flight_plan_with_delivery(store, events_tx, plan_id, authorize, |plan, at| {
            let (next, extra) = mutate(plan, at)?;
            Ok((next, extra, None))
        })?;
    Ok((plan, extra))
}

/// Optional `DeliveryKind::PlanCheck` payload written in the same SQLite transaction as the plan update.
pub struct PendingPlanDelivery {
    pub payload: serde_json::Value,
    pub ttl_ms: i64,
}

/// Delivery id and unbroadcast event returned from an atomic plan+delivery commit.
pub type CommittedDelivery = (i64, ServerEvent);

/// Persists a flight-keyed plan mutation and an optional `PlanCheck` delivery in one SQLite transaction.
/// Looks up the flight's current live terminal inside the transaction so late results follow restarts.
/// Returns the created delivery id and its unbroadcast `ServerEvent` so callers with a live waiter can
/// settle the row before broadcasting.
pub fn update_flight_plan_with_delivery<R>(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    plan_id: i64,
    authorize: impl FnOnce(&PlanOwner) -> Result<(), StoreError>,
    mutate: impl FnOnce(
        &Plan,
        i64,
    ) -> Result<(Option<Plan>, R, Option<PendingPlanDelivery>), StoreError>,
) -> Result<(Plan, R, Option<CommittedDelivery>), StoreError> {
    let at = now_ms();
    let cfg = store.cfg();
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let Some(record) = tx
            .query_row(
                &format!(
                    "SELECT {SELECT_COLS} FROM flight_plans WHERE id = ?1 AND omp_session_id = ''"
                ),
                params![plan_id],
                row_to_record,
            )
            .optional()
            .map_err(internal)?
        else {
            return Err(StoreError::NotFound(format!("plan {plan_id} not found")));
        };
        authorize(&record.owner)?;
        let (maybe_next, extra, pending_deliv) = mutate(&record.plan, at)?;
        let Some(next_plan) = maybe_next else {
            tx.commit().map_err(internal)?;
            return Ok((record.plan, extra, None));
        };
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
        let live_terminal = match (
            record.owner.tower_id.as_deref(),
            record.owner.flight_id.as_deref(),
        ) {
            (Some(tid), Some(fid)) => tx
                .query_row(
                    "SELECT terminal FROM flights WHERE tower_id = ?1 AND id = ?2",
                    params![tid, fid],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .map_err(internal)?
                .or_else(|| record.owner.terminal_key.clone()),
            _ => record.owner.terminal_key.clone(),
        };
        if record.plan.state == PlanState::Held
            && next_plan.state != PlanState::Held
            && let (Some(tid), Some(fid), Some(term)) = (
                record.owner.tower_id.as_deref(),
                record.owner.flight_id.as_deref(),
                live_terminal.as_deref(),
            )
        {
            let ft = format!("{fid}@{term}");
            tx.execute(
                "DELETE FROM flight_conditions WHERE tower_id = ?1 AND flight_terminal = ?2 AND condition = 'held'",
                params![tid, ft],
            )
            .map_err(internal)?;
        }
        // Insert PlanUpdated before DeliveryCreated so their monotonic event IDs match broadcast
        // order (PlanUpdated broadcasts here; DeliveryCreated broadcasts later only if detached).
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::PlanUpdated,
            record.owner.tower_id.clone(),
            at,
            ServerEventData::PlanUpdated(plan_event_data(&next_plan)),
        )?;
        let deliv_info = if let (Some(pd), Some(tid), Some(term)) = (
            pending_deliv,
            record.owner.tower_id.as_deref(),
            live_terminal.as_deref(),
        ) {
            let (deliv, dev) = crate::deliveries::store::create_delivery_tx(
                &tx,
                cfg,
                crate::deliveries::store::CreateDeliveryInput {
                    tower_id: tid.to_string(),
                    terminal_key: term.to_string(),
                    kind: airport_protocol::DeliveryKind::PlanCheck,
                    sender: "airport".into(),
                    sender_token_id: None,
                    payload: pd.payload,
                    expect_report: false,
                    now: at,
                    expires_at: at + pd.ttl_ms,
                },
            )?;
            Some((deliv.id, dev))
        } else {
            None
        };
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok((next_plan, extra, deliv_info))
    })
}

/// Lists all active flight-keyed plans that currently have a step in `Checking` state.
pub fn list_checking_flight_plans(store: &Store) -> Result<Vec<PlanRecord>, StoreError> {
    store.with_conn(|conn| {
        let sql = format!(
            "SELECT {SELECT_COLS} FROM flight_plans
             WHERE omp_session_id = '' AND state = 'active'
             ORDER BY id ASC"
        );
        let mut stmt = conn.prepare(&sql).map_err(internal)?;
        let rows = stmt.query_map([], row_to_record).map_err(internal)?;
        let mut out = Vec::new();
        for row in rows {
            let rec = row.map_err(internal)?;
            if rec
                .plan
                .steps
                .iter()
                .any(|s| s.state == crate::plans::contract::PlanStepState::Checking)
            {
                out.push(rec);
            }
        }
        Ok(out)
    })
}
