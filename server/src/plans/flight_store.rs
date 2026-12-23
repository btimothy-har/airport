//! Flight-keyed plan persistence helpers backed by the normalized plan tables.

use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::events::insert_event_tx;
use crate::plans::contract::{CreateFlightPlanRequest, Plan, PlanState};
use crate::plans::rules::new_flight_plan;
use crate::plans::store::{
    PlanOwner, PlanRecord, insert_plan_tx, load_plan_conn, plan_event_data, save_plan_tx,
};
use crate::store::{Store, StoreError, internal, now_ms};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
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
    let req_flight = plan
        .flight_id
        .clone()
        .ok_or_else(|| StoreError::BadRequest("flight_id must be non-empty".into()))?;
    if require_pilot_flight
        && owner.flight_id.as_ref().map(|f| f.as_str()) != Some(req_flight.as_str())
        && owner.callsign.as_deref() != Some(req_flight.as_str())
    {
        return Err(StoreError::Forbidden(
            "pilots can only file a plan for their own flight".into(),
        ));
    }
    let owner_flight_id = owner.flight_id.clone().ok_or_else(|| {
        StoreError::BadRequest("flight_id is required to file a flight plan".into())
    })?;
    if let Some(cs) = owner.callsign.clone() {
        plan.flight_id = Some(cs);
    }
    let tower_id = owner.tower_id.clone();
    let cfg = store.cfg();

    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;

        let existing: Option<(i64, PlanOwner)> = tx
            .query_row(
                "SELECT p.id, f.tower_id, p.flight_id, f.callsign
                 FROM plans p JOIN flights f ON f.id = p.flight_id
                 WHERE p.flight_id = ?1 AND p.state IN ('active', 'held')",
                params![owner_flight_id.as_str()],
                |r| {
                    Ok((
                        r.get(0)?,
                        PlanOwner {
                            tower_id: Some(r.get(1)?),
                            flight_id: Some(airport_protocol::FlightId::new(r.get::<_, String>(2)?)),
                            callsign: Some(r.get(3)?),
                        },
                    ))
                },
            )
            .optional()
            .map_err(internal)?;
        if let Some((open_id, open_owner)) = existing {
            if same_scope(&open_owner) {
                return Err(StoreError::Conflict(format!(
                    "flight plan {open_id} is open: a person ends it with /flightplan stop <reason>, or it ends when the flight is closed"
                )));
            }
            return Err(StoreError::Conflict(
                "flight already has an open flight plan".into(),
            ));
        }

        insert_plan_tx(&tx, &mut plan, &owner)?;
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
    flight_ref: &str,
) -> Result<Option<PlanRecord>, StoreError> {
    store.with_conn(|conn| {
        let plan_id: Option<i64> = if crate::identifiers::is_flight_id_shape(flight_ref) {
            if let Some(tid) = tower_id {
                conn.query_row(
                    "SELECT p.id FROM plans p JOIN flights f ON f.id = p.flight_id
                     WHERE f.tower_id = ?1 AND p.flight_id = ?2
                     ORDER BY p.state IN ('active', 'held') DESC, p.id DESC LIMIT 1",
                    params![tid, flight_ref],
                    |r| r.get(0),
                )
            } else {
                conn.query_row(
                    "SELECT id FROM plans WHERE flight_id = ?1
                     ORDER BY state IN ('active', 'held') DESC, id DESC LIMIT 1",
                    params![flight_ref],
                    |r| r.get(0),
                )
            }
        } else if let Some(tid) = tower_id {
            conn.query_row(
                "SELECT p.id FROM plans p
                 JOIN flights f ON f.id = p.flight_id
                 JOIN flight_state fs ON fs.flight_id = f.id
                 WHERE f.tower_id = ?1 AND f.callsign = ?2
                 ORDER BY (fs.status = 'open') DESC, p.state IN ('active', 'held') DESC, p.id DESC LIMIT 1",
                params![tid, flight_ref],
                |r| r.get(0),
            )
        } else {
            conn.query_row(
                "SELECT p.id FROM plans p
                 JOIN flights f ON f.id = p.flight_id
                 JOIN flight_state fs ON fs.flight_id = f.id
                 WHERE f.callsign = ?1
                 ORDER BY (fs.status = 'open') DESC, p.state IN ('active', 'held') DESC, p.id DESC LIMIT 1",
                params![flight_ref],
                |r| r.get(0),
            )
        }
        .optional()
        .map_err(internal)?;
        match plan_id {
            Some(id) => load_plan_conn(conn, id),
            None => Ok(None),
        }
    })
}

/// Persists a flight-keyed plan mutation atomically, clears `held` conditions on unhold, and emits `PlanUpdated`.
pub fn update_flight_plan<R>(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    plan_id: i64,
    authorize: impl FnOnce(&PlanOwner) -> Result<(), StoreError>,
    mutate: impl FnOnce(&Plan, i64) -> Result<(Option<Plan>, R), StoreError>,
) -> Result<(Plan, R), StoreError> {
    update_flight_plan_with_delivery(store, events_tx, plan_id, authorize, |plan, at| {
        let (next, extra) = mutate(plan, at)?;
        Ok((next, extra, None))
    })
}

/// Optional `DeliveryKind::PlanCheck` payload written in the same SQLite transaction as the plan update.
pub struct PendingPlanDelivery {
    pub payload: serde_json::Value,
    pub ttl_ms: i64,
}

/// Persists a flight-keyed plan mutation and an optional `PlanCheck` delivery in one SQLite transaction.
/// Looks up the flight's current live terminal inside the transaction so late results follow restarts.
/// Both events are sent in id order while the store is held. With no next plan the message alone is stored.
pub fn update_flight_plan_with_delivery<R>(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    plan_id: i64,
    authorize: impl FnOnce(&PlanOwner) -> Result<(), StoreError>,
    mutate: impl FnOnce(
        &Plan,
        i64,
    ) -> Result<(Option<Plan>, R, Option<PendingPlanDelivery>), StoreError>,
) -> Result<(Plan, R), StoreError> {
    let at = now_ms();
    let cfg = store.cfg();
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let Some(record) = load_plan_conn(&tx, plan_id)? else {
            return Err(StoreError::NotFound(format!("plan {plan_id} not found")));
        };
        authorize(&record.owner)?;
        let (maybe_next, extra, pending_deliv) = mutate(&record.plan, at)?;
        let open_flight: Option<(String, String)> = match record.owner.flight_id.as_ref() {
            Some(fid) => tx
                .query_row(
                    "SELECT f.id, pa.id
                     FROM flights f
                     JOIN flight_state fs ON fs.flight_id = f.id
                     JOIN agents pa ON pa.flight_id = f.id AND pa.kind = 'pilot'
                     WHERE f.id = ?1 AND fs.status = 'open'",
                    params![fid.as_str()],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(internal)?,
            None => None,
        };
        let live_pilot_agent_id = open_flight
            .as_ref()
            .map(|(_, aid)| airport_protocol::AgentId::new(aid.clone()));
        let mut events = Vec::new();
        if let Some(next_plan) = &maybe_next {
            save_plan_tx(&tx, &record.plan, next_plan)?;
            if record.plan.state == PlanState::Held
                && next_plan.state != PlanState::Held
                && let Some((open_flight_id, _)) = &open_flight
            {
                tx.execute(
                    "DELETE FROM controller_condition_acks WHERE flight_id = ?1 AND condition = 'held'",
                    params![open_flight_id],
                )
                .map_err(internal)?;
            }
            events.push(insert_event_tx(
                &tx,
                cfg,
                EventType::PlanUpdated,
                record.owner.tower_id.clone(),
                at,
                ServerEventData::PlanUpdated(plan_event_data(next_plan)),
            )?);
        }
        if let (Some(pd), Some(tid), Some(recipient_agent_id)) = (
            pending_deliv,
            record.owner.tower_id.as_deref(),
            live_pilot_agent_id,
        ) {
            let (_, created) = crate::deliveries::store::create_delivery_tx(
                &tx,
                cfg,
                crate::deliveries::store::CreateDeliveryInput {
                    tower_id: tid.to_string(),
                    recipient_agent_id,
                    kind: airport_protocol::DeliveryKind::PlanCheck,
                    sender_kind: airport_protocol::DeliverySenderKind::Program,
                    sender_agent_id: None,
                    payload: pd.payload,
                    expect_report: false,
                    now: at,
                    expires_at: at + pd.ttl_ms,
                },
            )?;
            events.push(created);
        }
        tx.commit().map_err(internal)?;
        for event in events {
            let _ = events_tx.send(event);
        }
        Ok((maybe_next.unwrap_or(record.plan), extra))
    })
}

/// Lists all active flight-keyed plans that currently have a step in `Checking` state.
pub fn list_checking_flight_plans(store: &Store) -> Result<Vec<PlanRecord>, StoreError> {
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT p.id FROM plans p
                 JOIN steps s ON s.plan_id = p.id
                 WHERE p.state = 'active' AND s.state = 'checking'
                 ORDER BY p.id ASC",
            )
            .map_err(internal)?;
        let ids: Vec<i64> = stmt
            .query_map([], |r| r.get(0))
            .map_err(internal)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(internal)?;
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(rec) = load_plan_conn(conn, id)? {
                out.push(rec);
            }
        }
        Ok(out)
    })
}
