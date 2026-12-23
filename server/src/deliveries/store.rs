use crate::auth::random_hex;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::deliveries::contract::{
    AckMode, Delivery, DeliveryCreatedData, DeliveryKind, DeliveryState, DeliveryUpdatedData,
};
use crate::messages::MessageSenderKind;
use crate::messages::store::{NewMessage, insert_message_tx};
use crate::store::{Store, StoreConfig, StoreError, insert_event_tx, now_ms};
use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::Value;
use tokio::sync::broadcast;

pub const DELIVERIES_DDL: &str = "
CREATE TABLE IF NOT EXISTS deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tower_id TEXT NOT NULL,
    terminal_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('assignment', 'direct', 'workspace_send_now', 'plan_hold', 'plan_check')),
    sender TEXT NOT NULL,
    sender_token_id TEXT,
    nonce TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'delivered', 'failed', 'withdrawn')),
    ack_mode TEXT CHECK (ack_mode IN ('idle_started', 'queued_aside', 'failed')),
    expect_report INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    claimed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_deliveries_terminal_state ON deliveries (terminal_key, state, id);";

pub struct DeliveryRow {
    pub delivery: Delivery,
    pub sender_token_id: Option<String>,
    pub claimed_at: Option<i64>,
}

pub struct CreateDeliveryInput<'a> {
    pub tower_id: String,
    pub terminal_key: String,
    pub kind: DeliveryKind,
    pub sender: String,
    pub sender_token_id: Option<&'a str>,
    pub payload: Value,
    pub expect_report: bool,
    pub now: i64,
    pub expires_at: i64,
}

pub struct DirectMessageRecord<'a> {
    pub sender_kind: MessageSenderKind,
    pub sender: Option<&'a str>,
    pub recipient: &'a str,
    pub text: &'a str,
}

fn internal(e: impl std::fmt::Display) -> StoreError {
    StoreError::Internal(e.to_string())
}

pub(super) fn kind_to_str(k: DeliveryKind) -> &'static str {
    match k {
        DeliveryKind::Assignment => "assignment",
        DeliveryKind::Direct => "direct",
        DeliveryKind::WorkspaceSendNow => "workspace_send_now",
        DeliveryKind::PlanHold => "plan_hold",
        DeliveryKind::PlanCheck => "plan_check",
    }
}

fn str_to_kind(s: &str) -> rusqlite::Result<DeliveryKind> {
    match s {
        "assignment" => Ok(DeliveryKind::Assignment),
        "direct" => Ok(DeliveryKind::Direct),
        "workspace_send_now" => Ok(DeliveryKind::WorkspaceSendNow),
        "plan_hold" => Ok(DeliveryKind::PlanHold),
        "plan_check" => Ok(DeliveryKind::PlanCheck),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "kind".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn state_to_str(s: DeliveryState) -> &'static str {
    match s {
        DeliveryState::Pending => "pending",
        DeliveryState::Claimed => "claimed",
        DeliveryState::Delivered => "delivered",
        DeliveryState::Failed => "failed",
        DeliveryState::Withdrawn => "withdrawn",
    }
}

fn str_to_state(s: &str) -> rusqlite::Result<DeliveryState> {
    match s {
        "pending" => Ok(DeliveryState::Pending),
        "claimed" => Ok(DeliveryState::Claimed),
        "delivered" => Ok(DeliveryState::Delivered),
        "failed" => Ok(DeliveryState::Failed),
        "withdrawn" => Ok(DeliveryState::Withdrawn),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "state".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn ack_to_str(m: AckMode) -> &'static str {
    match m {
        AckMode::IdleStarted => "idle_started",
        AckMode::QueuedAside => "queued_aside",
        AckMode::Failed => "failed",
    }
}

fn str_to_ack(s: &str) -> rusqlite::Result<AckMode> {
    match s {
        "idle_started" => Ok(AckMode::IdleStarted),
        "queued_aside" => Ok(AckMode::QueuedAside),
        "failed" => Ok(AckMode::Failed),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "ack_mode".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

const SELECT_COLS: &str = "id, tower_id, terminal_key, kind, sender, nonce, payload_json, state, ack_mode, expect_report, created_at, expires_at, sender_token_id, claimed_at";

fn row_to_delivery_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<DeliveryRow> {
    let payload_s: String = r.get(6)?;
    let payload = serde_json::from_str(&payload_s).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Text, Box::new(e))
    })?;
    let ack_mode = r
        .get::<_, Option<String>>(8)?
        .map(|s| str_to_ack(&s))
        .transpose()?;
    Ok(DeliveryRow {
        delivery: Delivery {
            id: r.get(0)?,
            tower_id: r.get(1)?,
            terminal_key: r.get(2)?,
            kind: str_to_kind(&r.get::<_, String>(3)?)?,
            sender: r.get(4)?,
            nonce: r.get(5)?,
            payload,
            state: str_to_state(&r.get::<_, String>(7)?)?,
            ack_mode,
            expect_report: r.get::<_, i64>(9)? != 0,
            created_at: r.get(10)?,
            expires_at: r.get(11)?,
        },
        sender_token_id: r.get(12)?,
        claimed_at: r.get(13)?,
    })
}

pub fn fetch_delivery(store: &Store, id: i64) -> Result<Option<DeliveryRow>, StoreError> {
    store.with_conn(|conn| {
        conn.query_row(
            &format!("SELECT {SELECT_COLS} FROM deliveries WHERE id = ?1"),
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
    input: CreateDeliveryInput<'_>,
) -> Result<(Delivery, ServerEvent), StoreError> {
    crate::agents::towers::store::require_tower_not_ended(tx, &input.tower_id)?;
    let nonce = random_hex(6).map_err(internal)?;
    let payload_json = serde_json::to_string(&input.payload).map_err(internal)?;
    tx.execute(
        "INSERT INTO deliveries (tower_id, terminal_key, kind, sender, sender_token_id, nonce, payload_json, state, expect_report, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?9, ?10)",
        params![
            input.tower_id,
            input.terminal_key,
            kind_to_str(input.kind),
            input.sender,
            input.sender_token_id,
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
            terminal_key: input.terminal_key.clone(),
            kind: input.kind,
        }),
    )?;
    Ok((
        Delivery {
            id,
            tower_id: input.tower_id,
            terminal_key: input.terminal_key,
            kind: input.kind,
            sender: input.sender,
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

pub fn create_delivery_with_message(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    input: CreateDeliveryInput<'_>,
    message: Option<DirectMessageRecord<'_>>,
) -> Result<Delivery, StoreError> {
    let cfg = store.cfg();
    let (delivery, delivery_event, message_event) = store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let tower_id = input.tower_id.clone();
        let now = input.now;
        let (delivery, delivery_event) = create_delivery_tx(&tx, cfg, input)?;
        let message_event = match message {
            Some(m) => Some(
                insert_message_tx(
                    &tx,
                    cfg,
                    NewMessage {
                        tower_id: &tower_id,
                        sender_kind: m.sender_kind,
                        sender: m.sender,
                        recipient: m.recipient,
                        text: m.text,
                        at: now,
                    },
                )?
                .1,
            ),
            None => None,
        };
        tx.commit().map_err(internal)?;
        Ok((delivery, delivery_event, message_event))
    })?;
    let _ = events_tx.send(delivery_event);
    if let Some(ev) = message_event {
        let _ = events_tx.send(ev);
    }
    Ok(delivery)
}

pub fn create_delivery(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    input: CreateDeliveryInput<'_>,
) -> Result<Delivery, StoreError> {
    create_delivery_with_message(store, events_tx, input, None)
}

pub fn list_deliveries(
    store: &Store,
    terminal_key: &str,
    tower_filter: Option<&str>,
    state_filter: Option<DeliveryState>,
) -> Result<Vec<Delivery>, StoreError> {
    list_deliveries_at(store, terminal_key, tower_filter, state_filter, now_ms())
}

fn list_deliveries_at(
    store: &Store,
    terminal_key: &str,
    tower_filter: Option<&str>,
    state_filter: Option<DeliveryState>,
    now: i64,
) -> Result<Vec<Delivery>, StoreError> {
    let state_s = state_filter.map(state_to_str);
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {SELECT_COLS} FROM deliveries
                 WHERE terminal_key = ?1
                   AND (?2 IS NULL OR tower_id = ?2)
                   AND (?3 IS NULL OR state = ?3)
                   AND (?3 IS NOT 'pending' OR expires_at > ?4)
                 ORDER BY id ASC"
            ))
            .map_err(internal)?;
        let rows = stmt
            .query_map(params![terminal_key, tower_filter, state_s, now], |r| {
                Ok(row_to_delivery_row(r)?.delivery)
            })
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
                &format!("SELECT {SELECT_COLS} FROM deliveries WHERE id = ?1"),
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
                &format!("SELECT {SELECT_COLS} FROM deliveries WHERE id = ?1"),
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
                &format!("SELECT {SELECT_COLS} FROM deliveries WHERE id = ?1"),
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
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TempHome(PathBuf);

    impl TempHome {
        fn new(label: &str) -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "airport-deliveries-{label}-{}-{}-{n}",
                std::process::id(),
                now_ms()
            ));
            std::fs::create_dir_all(&dir).expect("create temp dir");
            Self(dir)
        }

        fn open_store(&self) -> Store {
            Store::open_for_test(&self.0.join("airport.db"), &self.0, StoreConfig::default())
                .expect("open store")
        }
    }

    impl Drop for TempHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn exact_expiry_cutoff_excludes_equal_timestamp_and_allows_plus_one() {
        let home = TempHome::new("expiry-cutoff");
        let store = home.open_store();
        let (events_tx, _) = broadcast::channel(16);
        let now = 1_700_000_000_000_i64;

        let at_cutoff = create_delivery(
            &store,
            &events_tx,
            CreateDeliveryInput {
                tower_id: "t1".into(),
                terminal_key: "p1".into(),
                kind: DeliveryKind::Direct,
                sender: "controller".into(),
                sender_token_id: None,
                payload: json!({ "case": "at-cutoff" }),
                expect_report: false,
                now: now - 100,
                expires_at: now,
            },
        )
        .expect("create at_cutoff");

        let just_alive = create_delivery(
            &store,
            &events_tx,
            CreateDeliveryInput {
                tower_id: "t1".into(),
                terminal_key: "p1".into(),
                kind: DeliveryKind::Direct,
                sender: "controller".into(),
                sender_token_id: None,
                payload: json!({ "case": "plus-one" }),
                expect_report: false,
                now: now - 100,
                expires_at: now + 1,
            },
        )
        .expect("create just_alive");

        let listed =
            list_deliveries_at(&store, "p1", Some("t1"), Some(DeliveryState::Pending), now)
                .expect("list pending");
        assert_eq!(
            listed.iter().map(|d| d.id).collect::<Vec<_>>(),
            vec![just_alive.id]
        );

        let claim_equal =
            claim_delivery_at(&store, &events_tx, at_cutoff.id, now).expect("claim at_cutoff");
        assert!(claim_equal.is_none());
        assert_eq!(
            fetch_delivery(&store, at_cutoff.id)
                .expect("fetch at_cutoff")
                .expect("row present")
                .delivery
                .state,
            DeliveryState::Pending
        );

        let claim_alive =
            claim_delivery_at(&store, &events_tx, just_alive.id, now).expect("claim just_alive");
        let claimed = claim_alive.expect("expires_at == now + 1 must be claimable");
        assert_eq!(claimed.id, just_alive.id);
        assert_eq!(claimed.state, DeliveryState::Claimed);
    }

    #[test]
    fn create_delivery_with_message_rolls_back_on_message_insert_failure() {
        use crate::agents::towers::contract::CreateTowerRequest;

        let home = TempHome::new("atomic-rollback");
        let store = home.open_store();
        let (events_tx, _) = broadcast::channel(16);
        let tower = store
            .create_tower(
                CreateTowerRequest {
                    place_key: "/tmp/repo".into(),
                    place_path: "/tmp/repo".into(),
                    repo_label: None,
                    controller_terminal_key: Some("controller:tw".into()),
                    workspace_id: None,
                },
                &events_tx,
            )
            .expect("create tower");

        store
            .with_conn(|conn| {
                conn.execute_batch(
                    "CREATE TRIGGER abort_message_insert
                     BEFORE INSERT ON messages
                     BEGIN
                         SELECT RAISE(ABORT, 'simulated message insert failure');
                     END;",
                )
                .map_err(internal)
            })
            .expect("install abort trigger");

        let mut rx = events_tx.subscribe();
        let now = 1_700_000_000_000_i64;
        let err = create_delivery_with_message(
            &store,
            &events_tx,
            CreateDeliveryInput {
                tower_id: tower.id.clone(),
                terminal_key: "p1".into(),
                kind: DeliveryKind::Direct,
                sender: "controller".into(),
                sender_token_id: None,
                payload: json!("hello"),
                expect_report: false,
                now,
                expires_at: now + 5_000,
            },
            Some(DirectMessageRecord {
                sender_kind: MessageSenderKind::Controller,
                sender: Some("controller"),
                recipient: "owl-1",
                text: "hello",
            }),
        );
        assert!(err.is_err());

        let (delivery_count, message_count, delivery_event_count): (i64, i64, i64) = store
            .with_conn(|conn| {
                let d = conn
                    .query_row("SELECT COUNT(*) FROM deliveries", [], |r| r.get(0))
                    .map_err(internal)?;
                let m = conn
                    .query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0))
                    .map_err(internal)?;
                let e = conn
                    .query_row(
                        "SELECT COUNT(*) FROM events WHERE event_type IN ('delivery_created', 'message_created')",
                        [],
                        |r| r.get(0),
                    )
                    .map_err(internal)?;
                Ok((d, m, e))
            })
            .expect("query counts");
        assert_eq!(delivery_count, 0);
        assert_eq!(message_count, 0);
        assert_eq!(delivery_event_count, 0);
        assert!(rx.try_recv().is_err());
    }
}
