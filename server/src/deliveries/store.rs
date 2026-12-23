use crate::auth::random_hex;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::deliveries::codec::{
    ack_to_str, kind_to_str, project_sender, sender_kind_to_str, state_to_str, str_to_ack,
    str_to_kind, str_to_sender_kind, str_to_state,
};
use crate::deliveries::contract::{
    AckMode, Delivery, DeliveryCreatedData, DeliveryKind, DeliverySenderKind, DeliveryState,
    DeliveryUpdatedData,
};
use crate::events::insert_event_tx;
use crate::store::{Store, StoreConfig, StoreError, now_ms};
use airport_protocol::{AgentId, AgentKind};
use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::Value;
use tokio::sync::broadcast;

pub const DELIVERIES_DDL: &str = "
CREATE TABLE IF NOT EXISTS deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE RESTRICT,
    recipient_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
    kind TEXT NOT NULL CHECK (kind IN ('assignment', 'direct', 'workspace_send_now', 'plan_hold', 'plan_check')),
    sender_kind TEXT NOT NULL CHECK (sender_kind IN ('controller', 'pilot', 'program', 'human')),
    sender_agent_id TEXT REFERENCES agents(id) ON DELETE RESTRICT,
    nonce TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'delivered', 'failed', 'withdrawn')),
    ack_mode TEXT CHECK (ack_mode IS NULL OR ack_mode IN ('idle_started', 'queued_aside', 'failed')),
    expect_report INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    claimed_at INTEGER,
    CHECK (
        (sender_kind IN ('program', 'human') AND sender_agent_id IS NULL)
        OR (sender_kind IN ('controller', 'pilot') AND sender_agent_id IS NOT NULL)
    )
);
CREATE INDEX IF NOT EXISTS idx_deliveries_recipient_state ON deliveries (recipient_agent_id, state, id);
CREATE INDEX IF NOT EXISTS idx_deliveries_tower ON deliveries (tower_id, id);";

pub struct DeliveryRow {
    pub delivery: Delivery,
    pub claimed_at: Option<i64>,
}

pub struct CreateDeliveryInput {
    pub tower_id: String,
    pub recipient_agent_id: AgentId,
    pub kind: DeliveryKind,
    pub sender_kind: DeliverySenderKind,
    pub sender_agent_id: Option<AgentId>,
    pub payload: Value,
    pub expect_report: bool,
    pub now: i64,
    pub expires_at: i64,
}

fn internal(e: impl std::fmt::Display) -> StoreError {
    StoreError::Internal(e.to_string())
}

const SELECT_FROM: &str = "
    SELECT d.id, d.tower_id, d.recipient_agent_id, d.kind, d.sender_kind, d.sender_agent_id,
           f.callsign, d.nonce, d.payload_json, d.state, d.ack_mode, d.expect_report,
           d.created_at, d.expires_at, d.claimed_at
    FROM deliveries d
    LEFT JOIN agents sa ON sa.id = d.sender_agent_id
    LEFT JOIN flights f ON f.id = sa.flight_id
";

fn row_to_delivery_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<DeliveryRow> {
    let sender_kind = str_to_sender_kind(&r.get::<_, String>(4)?)?;
    let sender_agent_id = r.get::<_, Option<String>>(5)?.map(AgentId::new);
    let callsign: Option<String> = r.get(6)?;
    let payload_s: String = r.get(8)?;
    let payload = serde_json::from_str(&payload_s).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(8, rusqlite::types::Type::Text, Box::new(e))
    })?;
    let ack_mode = r
        .get::<_, Option<String>>(10)?
        .map(|s| str_to_ack(&s))
        .transpose()?;
    Ok(DeliveryRow {
        delivery: Delivery {
            id: r.get(0)?,
            tower_id: r.get(1)?,
            recipient_agent_id: AgentId::new(r.get::<_, String>(2)?),
            kind: str_to_kind(&r.get::<_, String>(3)?)?,
            sender_kind,
            sender_agent_id,
            sender: project_sender(sender_kind, callsign),
            nonce: r.get(7)?,
            payload,
            state: str_to_state(&r.get::<_, String>(9)?)?,
            ack_mode,
            expect_report: r.get::<_, i64>(11)? != 0,
            created_at: r.get(12)?,
            expires_at: r.get(13)?,
        },
        claimed_at: r.get(14)?,
    })
}

pub(crate) struct AssignmentDeliveryActors {
    pub tower_id: String,
    pub recipient_agent_id: AgentId,
    pub sender_kind: DeliverySenderKind,
    pub sender_agent_id: Option<AgentId>,
}

/// Resolves the recipient pilot agent and sender actor for a ticket assignment before the
/// assignment is committed. Returns `Ok(None)` when the ticket does not exist or has no active
/// tower, letting `record_assignment` return its own error or record without a delivery.
pub(crate) fn resolve_ticket_assignment_actors(
    store: &Store,
    ticket_id: i64,
    caller: &crate::tickets::store::CallerScope,
    target: &str,
) -> Result<Option<AssignmentDeliveryActors>, StoreError> {
    use crate::agents::identities::store::controller_agent_id_conn;
    use crate::auth::TokenRole;
    let target = target.trim();
    if target.is_empty() {
        return Ok(None);
    }
    store.with_conn(|conn| {
        let place_key: Option<String> = conn
            .query_row(
                "SELECT place_key FROM tickets WHERE id = ?1 AND state IN ('ready', 'claimed', 'blocked', 'done')",
                params![ticket_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?;
        let Some(place_key) = place_key else {
            return Ok(None);
        };
        let Some(tower_id) = crate::tickets::store::event_tower_for_place(conn, caller, &place_key)? else {
            return Ok(None);
        };
        let recipient: Option<String> = conn
            .query_row(
                "SELECT pa.id
                 FROM flights f
                 JOIN flight_state fs ON fs.flight_id = f.id AND fs.status = 'open'
                 JOIN agents pa ON pa.flight_id = f.id AND pa.kind = 'pilot'
                 JOIN agent_state ast ON ast.agent_id = pa.id
                 WHERE f.tower_id = ?1 AND (f.id = ?2 OR f.callsign = ?2 OR ast.terminal = ?2)",
                params![&tower_id, target],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?;
        let recipient = recipient.ok_or_else(|| {
            StoreError::NotFound(format!(
                "pilot agent for target '{target}' not found in tower '{tower_id}'"
            ))
        })?;
        let (sk, sa) = if caller.role == TokenRole::Human {
            (DeliverySenderKind::Human, None)
        } else {
            let ctrl = controller_agent_id_conn(conn, &tower_id)?.ok_or_else(|| {
                StoreError::NotFound(format!("controller agent not found for tower '{tower_id}'"))
            })?;
            (DeliverySenderKind::Controller, Some(ctrl))
        };
        Ok(Some(AssignmentDeliveryActors {
            tower_id,
            recipient_agent_id: AgentId::new(recipient),
            sender_kind: sk,
            sender_agent_id: sa,
        }))
    })
}

pub fn fetch_delivery(store: &Store, id: i64) -> Result<Option<DeliveryRow>, StoreError> {
    store.with_conn(|conn| {
        conn.query_row(
            &format!("{SELECT_FROM} WHERE d.id = ?1"),
            params![id],
            row_to_delivery_row,
        )
        .optional()
        .map_err(internal)
    })
}

pub fn create_delivery_tx(
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    input: CreateDeliveryInput,
) -> Result<(Delivery, ServerEvent), StoreError> {
    crate::agents::towers::store::require_tower_not_ended(tx, &input.tower_id)?;
    let needs_sender_agent = matches!(
        input.sender_kind,
        DeliverySenderKind::Controller | DeliverySenderKind::Pilot
    );
    if needs_sender_agent != input.sender_agent_id.is_some() {
        return Err(StoreError::BadRequest(
            "controller and pilot deliveries require sender_agent_id; program and human deliveries must omit it"
                .into(),
        ));
    }
    let _ = crate::agents::identities::store::load_agent_in_tower_conn(
        tx,
        &input.tower_id,
        &input.recipient_agent_id,
        "recipient",
    )?;
    let sender_display = match &input.sender_agent_id {
        Some(sid) => {
            let (kind, callsign) = crate::agents::identities::store::load_agent_in_tower_conn(
                tx,
                &input.tower_id,
                sid,
                "sender",
            )?;
            let expected = match input.sender_kind {
                DeliverySenderKind::Controller => AgentKind::Controller,
                DeliverySenderKind::Pilot => AgentKind::Pilot,
                _ => unreachable!(),
            };
            if kind != expected {
                return Err(StoreError::BadRequest(
                    "sender_agent_id kind does not match sender_kind".into(),
                ));
            }
            project_sender(input.sender_kind, callsign)
        }
        None => project_sender(input.sender_kind, None),
    };
    let nonce = random_hex(6).map_err(internal)?;
    let payload_json = serde_json::to_string(&input.payload).map_err(internal)?;
    tx.execute(
        "INSERT INTO deliveries (tower_id, recipient_agent_id, kind, sender_kind, sender_agent_id, nonce, payload_json, state, expect_report, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?9, ?10)",
        params![
            input.tower_id,
            input.recipient_agent_id.as_str(),
            kind_to_str(input.kind),
            sender_kind_to_str(input.sender_kind),
            input.sender_agent_id.as_ref().map(AgentId::as_str),
            nonce,
            payload_json,
            i64::from(input.expect_report),
            input.now,
            input.expires_at
        ],
    )
    .map_err(internal)?;
    let id = tx.last_insert_rowid();
    let event = insert_event_tx(
        tx,
        cfg,
        EventType::DeliveryCreated,
        Some(input.tower_id.clone()),
        input.now,
        ServerEventData::DeliveryCreated(DeliveryCreatedData {
            delivery_id: id,
            recipient_agent_id: input.recipient_agent_id.clone(),
            sender_agent_id: input.sender_agent_id.clone(),
            kind: input.kind,
        }),
    )?;
    Ok((
        Delivery {
            id,
            tower_id: input.tower_id,
            recipient_agent_id: input.recipient_agent_id,
            kind: input.kind,
            sender_kind: input.sender_kind,
            sender_agent_id: input.sender_agent_id,
            sender: sender_display,
            nonce,
            payload: input.payload,
            state: DeliveryState::Pending,
            ack_mode: None,
            expect_report: input.expect_report,
            created_at: input.now,
            expires_at: input.expires_at,
        },
        event,
    ))
}

pub fn create_delivery(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    input: CreateDeliveryInput,
) -> Result<Delivery, StoreError> {
    let cfg = store.cfg();
    let (delivery, event) = store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let res = create_delivery_tx(&tx, cfg, input)?;
        tx.commit().map_err(internal)?;
        Ok(res)
    })?;
    let _ = events_tx.send(event);
    Ok(delivery)
}

pub fn list_deliveries(
    store: &Store,
    recipient_agent_id: &AgentId,
    tower_filter: Option<&str>,
    state_filter: Option<DeliveryState>,
) -> Result<Vec<Delivery>, StoreError> {
    list_deliveries_at(
        store,
        recipient_agent_id,
        tower_filter,
        state_filter,
        now_ms(),
    )
}

fn list_deliveries_at(
    store: &Store,
    recipient_agent_id: &AgentId,
    tower_filter: Option<&str>,
    state_filter: Option<DeliveryState>,
    now: i64,
) -> Result<Vec<Delivery>, StoreError> {
    let state_s = state_filter.map(state_to_str);
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(&format!(
                "{SELECT_FROM}
                 WHERE d.recipient_agent_id = ?1
                   AND (?2 IS NULL OR d.tower_id = ?2)
                   AND (?3 IS NULL OR d.state = ?3)
                   AND (?3 IS NOT 'pending' OR d.expires_at > ?4)
                 ORDER BY d.id ASC"
            ))
            .map_err(internal)?;
        let rows = stmt
            .query_map(
                params![recipient_agent_id.as_str(), tower_filter, state_s, now],
                |r| Ok(row_to_delivery_row(r)?.delivery),
            )
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(rows)
    })
}

pub fn claim_delivery(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    id: i64,
) -> Result<Option<Delivery>, StoreError> {
    claim_delivery_at(store, events_tx, id, now_ms())
}

fn claim_delivery_at(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    id: i64,
    now: i64,
) -> Result<Option<Delivery>, StoreError> {
    let cfg = store.cfg();
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let changed = tx
            .execute(
                "UPDATE deliveries SET state = 'claimed', claimed_at = ?1
                 WHERE id = ?2 AND state = 'pending' AND expires_at > ?1",
                params![now, id],
            )
            .map_err(internal)?;
        if changed != 1 {
            return Ok(None);
        }
        let updated = tx
            .query_row(
                &format!("{SELECT_FROM} WHERE d.id = ?1"),
                params![id],
                row_to_delivery_row,
            )
            .map_err(internal)?
            .delivery;
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::DeliveryUpdated,
            Some(updated.tower_id.clone()),
            now,
            ServerEventData::DeliveryUpdated(DeliveryUpdatedData {
                delivery_id: id,
                state: DeliveryState::Claimed,
                ack_mode: None,
            }),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok(Some(updated))
    })
}

pub fn ack_delivery(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    id: i64,
    mode: AckMode,
) -> Result<Option<Delivery>, StoreError> {
    let next_state = match mode {
        AckMode::IdleStarted | AckMode::QueuedAside => DeliveryState::Delivered,
        AckMode::Failed => DeliveryState::Failed,
    };
    let now = now_ms();
    let cfg = store.cfg();
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let changed = tx
            .execute(
                "UPDATE deliveries SET state = ?1, ack_mode = ?2
                 WHERE id = ?3 AND state = 'claimed'",
                params![state_to_str(next_state), ack_to_str(mode), id],
            )
            .map_err(internal)?;
        if changed != 1 {
            return Ok(None);
        }
        let updated = tx
            .query_row(
                &format!("{SELECT_FROM} WHERE d.id = ?1"),
                params![id],
                row_to_delivery_row,
            )
            .map_err(internal)?
            .delivery;
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::DeliveryUpdated,
            Some(updated.tower_id.clone()),
            now,
            ServerEventData::DeliveryUpdated(DeliveryUpdatedData {
                delivery_id: id,
                state: next_state,
                ack_mode: Some(mode),
            }),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok(Some(updated))
    })
}

pub fn try_withdraw(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    id: i64,
) -> Result<Option<Delivery>, StoreError> {
    let now = now_ms();
    let cfg = store.cfg();
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let changed = tx
            .execute(
                "UPDATE deliveries SET state = 'withdrawn' WHERE id = ?1 AND state = 'pending'",
                params![id],
            )
            .map_err(internal)?;
        if changed != 1 {
            return Ok(None);
        }
        let row = tx
            .query_row(
                &format!("{SELECT_FROM} WHERE d.id = ?1"),
                params![id],
                row_to_delivery_row,
            )
            .map_err(internal)?;
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::DeliveryUpdated,
            Some(row.delivery.tower_id.clone()),
            now,
            ServerEventData::DeliveryUpdated(DeliveryUpdatedData {
                delivery_id: id,
                state: DeliveryState::Withdrawn,
                ack_mode: None,
            }),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok(Some(row.delivery))
    })
}

#[cfg(test)]
#[path = "store_tests.rs"]
mod tests;
