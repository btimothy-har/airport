use super::*;
use crate::agents::flights::contract::{
    FlightEffort, PlaceRef, UpsertFlightRequest, WorkingCopyKind, WorkingCopyRecord,
};
use crate::agents::flights::store::upsert_flight;
use crate::agents::identities::store::controller_agent_id_conn;
use crate::agents::towers::contract::CreateTowerRequest;
use airport_protocol::Callsign;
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
    let ctrl_agent = store
        .with_conn(|conn| controller_agent_id_conn(conn, &tower.id))
        .expect("ctrl lookup")
        .expect("ctrl agent");
    let pilot_agent = upsert_flight(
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
    let now = 1_700_000_000_000_i64;

    let at_cutoff = create_delivery(
        &store,
        &events_tx,
        CreateDeliveryInput {
            tower_id: tower.id.clone(),
            recipient_agent_id: pilot_agent.clone(),
            kind: DeliveryKind::Direct,
            sender_kind: DeliverySenderKind::Controller,
            sender_agent_id: Some(ctrl_agent.clone()),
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
            tower_id: tower.id.clone(),
            recipient_agent_id: pilot_agent.clone(),
            kind: DeliveryKind::Direct,
            sender_kind: DeliverySenderKind::Controller,
            sender_agent_id: Some(ctrl_agent),
            payload: json!({ "case": "plus-one" }),
            expect_report: false,
            now: now - 100,
            expires_at: now + 1,
        },
    )
    .expect("create just_alive");

    let listed = list_deliveries_at(
        &store,
        &pilot_agent,
        Some(&tower.id),
        Some(DeliveryState::Pending),
        now,
    )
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
