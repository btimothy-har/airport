use crate::contract::ServerEvent;
use crate::deliveries::contract::{CreateDeliveryRequest, CreateDeliveryResponse, Delivery};
use crate::deliveries::routes::{
    self, DEFAULT_TTL_MS, MAX_TTL_MS, MAX_WAIT_TTL_MS, bad_request, map_store_err,
};
use crate::deliveries::store::{CreateDeliveryInput, create_delivery_tx};
use crate::messages::MessageSenderKind;
use crate::messages::store::{NewMessage, insert_message_tx};
use crate::routes::AppState;
use crate::store::{Store, StoreError, internal, now_ms};
use airport_protocol::AgentId;
use axum::response::Response;
use tokio::sync::broadcast;

pub struct DirectMessageRecord<'a> {
    pub sender_kind: MessageSenderKind,
    pub sender_agent_id: Option<&'a AgentId>,
    pub recipient_agent_id: &'a AgentId,
    pub text: &'a str,
}

pub fn create_delivery_with_message(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    input: CreateDeliveryInput,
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
                        sender_agent_id: m.sender_agent_id,
                        recipient_agent_id: m.recipient_agent_id,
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

pub async fn create_delivery_with_message_op(
    state: &AppState,
    req: CreateDeliveryRequest,
    wait: bool,
    message: Option<DirectMessageRecord<'_>>,
) -> Result<CreateDeliveryResponse, Response> {
    let tower_id = req.tower_id.trim().to_string();
    let recipient_trim = req.recipient_agent_id.as_str().trim();
    if tower_id.is_empty() || recipient_trim.is_empty() {
        return Err(bad_request(
            "tower_id and recipient_agent_id must be non-empty",
        ));
    }
    let recipient_agent_id = AgentId::new(recipient_trim);
    let sender_agent_id = match req.sender_agent_id {
        Some(id) => {
            let t = id.as_str().trim();
            if t.is_empty() {
                return Err(bad_request("sender_agent_id must be non-empty"));
            }
            Some(AgentId::new(t))
        }
        None => None,
    };
    let ttl_ms = req.ttl_ms.unwrap_or(DEFAULT_TTL_MS);
    let max_ttl = if wait { MAX_WAIT_TTL_MS } else { MAX_TTL_MS };
    if ttl_ms <= 0 || ttl_ms > max_ttl {
        return Err(bad_request("ttl_ms out of allowed range"));
    }
    let now = now_ms();
    let expires_at = now
        .checked_add(ttl_ms)
        .ok_or_else(|| bad_request("ttl_ms overflow"))?;
    let expect_report = req.expect_report.unwrap_or(false);

    // Subscribe before committing so fast claim/ack events are never missed.
    let rx = wait.then(|| state.events_tx.subscribe());

    let delivery = create_delivery_with_message(
        &state.store,
        &state.events_tx,
        CreateDeliveryInput {
            tower_id,
            recipient_agent_id,
            kind: req.kind,
            sender_kind: req.sender_kind,
            sender_agent_id,
            payload: req.payload,
            expect_report,
            now,
            expires_at,
        },
        message,
    )
    .map_err(map_store_err)?;

    routes::wait_or_return_delivery(state, delivery, ttl_ms, rx).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::towers::contract::CreateTowerRequest;
    use crate::deliveries::contract::DeliveryKind;
    use crate::store::StoreConfig;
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
    fn create_delivery_with_message_rolls_back_on_message_insert_failure() {
        use crate::agents::flights::contract::{
            FlightEffort, PlaceRef, UpsertFlightRequest, WorkingCopyKind, WorkingCopyRecord,
        };
        use crate::agents::flights::store::upsert_flight;
        use crate::agents::identities::store::controller_agent_id_conn;
        use crate::deliveries::contract::DeliverySenderKind;
        use airport_protocol::Callsign;
        let home = TempHome::new("atomic-rollback");
        let store = home.open_store();
        let (events_tx, _) = broadcast::channel(16);
        let tower = store
            .create_tower(
                CreateTowerRequest {
                    place_key: "/tmp/repo".into(),
                    folder: Some("/tmp/repo".into()),
                    label: None,
                    controller_terminal_key: Some("controller:tw".into()),
                    workspace_id: None,
                    reports_enabled: None,
                    space_folder: None,
                    repo: None,
                    controller: None,
                },
                &events_tx,
            )
            .expect("create tower");
        let ctrl_agent_id = store
            .with_conn(|conn| controller_agent_id_conn(conn, &tower.id))
            .expect("ctrl")
            .expect("ctrl agent");
        let pilot_agent_id = upsert_flight(
            &store,
            &events_tx,
            &tower.id,
            "owl-1",
            UpsertFlightRequest {
                callsign: Callsign::new("owl-1"),
                title: "t".into(),
                charter: "c".into(),
                repo: PlaceRef {
                    key: "/tmp/repo".into(),
                    label: "repo".into(),
                    main: "/tmp/repo".into(),
                    folder: None,
                },
                effort: Some(FlightEffort::Med),
                terminal: "p1".into(),
                launched: 1,
                copy: WorkingCopyRecord {
                    kind: WorkingCopyKind::Full,
                    path: "/tmp/wt".into(),
                    branch: "feat/x".into(),
                    base: "main".into(),
                    subfolder: None,
                },
            },
            None,
        )
        .expect("upsert flight")
        .pilot_agent_id;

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
                recipient_agent_id: pilot_agent_id.clone(),
                kind: DeliveryKind::Direct,
                sender_kind: DeliverySenderKind::Controller,
                sender_agent_id: Some(ctrl_agent_id.clone()),
                payload: json!("sync complete"),
                expect_report: false,
                now,
                expires_at: now + 5_000,
            },
            Some(DirectMessageRecord {
                sender_kind: MessageSenderKind::Controller,
                sender_agent_id: Some(&ctrl_agent_id),
                recipient_agent_id: &pilot_agent_id,
                text: "sync complete",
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
