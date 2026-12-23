use super::*;
use crate::agents::flights::contract::{
    FlightEffort, PlaceRef, UpsertFlightRequest, WorkingCopyKind, WorkingCopyRecord,
};
use crate::agents::flights::store::upsert_flight;
use crate::agents::identities::store::controller_agent_id_conn;
use crate::agents::towers::contract::CreateTowerRequest;
use crate::store::StoreConfig;
use airport_protocol::Callsign;
use std::fs;

struct TestWorld {
    home: std::path::PathBuf,
    store: Store,
    events_tx: broadcast::Sender<ServerEvent>,
    tower_id: String,
    ctrl_agent: AgentId,
    owl_agent: AgentId,
    hawk_agent: AgentId,
}

fn test_store(label: &str) -> TestWorld {
    let home = std::env::temp_dir().join(format!(
        "airport-messages-{label}-{}-{}",
        std::process::id(),
        now_ms()
    ));
    fs::create_dir_all(&home).unwrap();
    let store =
        Store::open_for_test(&home.join("airport.db"), &home, StoreConfig::default()).unwrap();
    let (events_tx, _) = broadcast::channel(32);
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
        .unwrap();
    let ctrl_agent = store
        .with_conn(|conn| controller_agent_id_conn(conn, &tower.id))
        .unwrap()
        .expect("ctrl");
    let seed_pilot = |cs: &str, term: &str| {
        upsert_flight(
            &store,
            &events_tx,
            &tower.id,
            cs,
            UpsertFlightRequest {
                callsign: Callsign::new(cs),
                title: "t".into(),
                charter: "c".into(),
                repo: PlaceRef {
                    key: "/tmp/repo".into(),
                    label: "repo".into(),
                    main: "/tmp/repo".into(),
                    folder: None,
                },
                effort: Some(FlightEffort::Med),
                terminal: term.into(),
                launched: 1,
                copy: WorkingCopyRecord {
                    kind: WorkingCopyKind::Full,
                    path: format!("/tmp/wt-{cs}"),
                    branch: format!("feat/{cs}"),
                    base: "main".into(),
                    subfolder: None,
                },
            },
            None,
        )
        .unwrap()
        .pilot_agent_id
    };
    let owl_agent = seed_pilot("owl-1", "t1");
    let hawk_agent = seed_pilot("hawk-2", "t2");
    TestWorld {
        home,
        store,
        events_tx,
        tower_id: tower.id,
        ctrl_agent,
        owl_agent,
        hawk_agent,
    }
}

#[test]
fn schema_enforces_sender_kind_and_sender_nullability() {
    let w = test_store("schema");
    w.store
        .with_conn(|conn| {
            assert!(
                conn.execute(
                    "INSERT INTO messages (tower_id, sender_kind, sender_agent_id, recipient_agent_id, text, at)
                     VALUES (?1, 'program', ?2, ?3, 'hi', 1)",
                    params![w.tower_id, w.owl_agent.as_str(), w.ctrl_agent.as_str()],
                )
                .is_err()
            );
            assert!(
                conn.execute(
                    "INSERT INTO messages (tower_id, sender_kind, sender_agent_id, recipient_agent_id, text, at)
                     VALUES (?1, 'pilot', NULL, ?2, 'hi', 1)",
                    params![w.tower_id, w.ctrl_agent.as_str()],
                )
                .is_err()
            );
            assert!(
                conn.execute(
                    "INSERT INTO messages (tower_id, sender_kind, sender_agent_id, recipient_agent_id, text, at)
                     VALUES (?1, 'unknown', ?2, ?3, 'hi', 1)",
                    params![w.tower_id, w.owl_agent.as_str(), w.ctrl_agent.as_str()],
                )
                .is_err()
            );
            Ok(())
        })
        .unwrap();
    let _ = fs::remove_dir_all(&w.home);
}

#[test]
fn insert_unread_filtering_and_newest_message_id() {
    let w = test_store("crud");
    let mut rx = w.events_tx.subscribe();

    assert_eq!(
        w.store
            .with_conn(|conn| newest_message_id(conn, &w.tower_id))
            .unwrap(),
        0
    );

    assert!(matches!(
        insert_message(
            &w.store,
            &w.events_tx,
            &w.tower_id,
            MessageSenderKind::Pilot,
            Some(&w.owl_agent),
            &w.ctrl_agent,
            "",
        ),
        Err(StoreError::BadRequest(_))
    ));
    assert!(matches!(
        insert_message(
            &w.store,
            &w.events_tx,
            &w.tower_id,
            MessageSenderKind::Controller,
            Some(&w.ctrl_agent),
            &w.owl_agent,
            "",
        ),
        Err(StoreError::BadRequest(_))
    ));
    assert!(matches!(
        insert_message(
            &w.store,
            &w.events_tx,
            &w.tower_id,
            MessageSenderKind::Pilot,
            Some(&w.owl_agent),
            &w.ctrl_agent,
            &"a".repeat(MAX_TEXT + 1),
        ),
        Err(StoreError::BadRequest(_))
    ));
    assert!(matches!(
        insert_message(
            &w.store,
            &w.events_tx,
            &w.tower_id,
            MessageSenderKind::Program,
            None,
            &w.ctrl_agent,
            &"a".repeat(MAX_TEXT + 1),
        ),
        Err(StoreError::BadRequest(_))
    ));
    assert!(matches!(
        insert_message(
            &w.store,
            &w.events_tx,
            &w.tower_id,
            MessageSenderKind::Program,
            Some(&w.owl_agent),
            &w.ctrl_agent,
            "notice",
        ),
        Err(StoreError::BadRequest(_))
    ));
    assert!(matches!(
        insert_message(
            &w.store,
            &w.events_tx,
            &w.tower_id,
            MessageSenderKind::Pilot,
            None,
            &w.ctrl_agent,
            "hi",
        ),
        Err(StoreError::BadRequest(_))
    ));

    let m1 = insert_message(
        &w.store,
        &w.events_tx,
        &w.tower_id,
        MessageSenderKind::Pilot,
        Some(&w.owl_agent),
        &w.ctrl_agent,
        "build\u{202E}ready",
    )
    .unwrap();
    assert_eq!(m1.text, "build\u{FFFD}ready");
    assert_eq!(m1.sender_agent_id.as_ref(), Some(&w.owl_agent));
    assert_eq!(m1.sender.as_deref(), Some("owl-1"));
    assert_eq!(m1.recipient_agent_id, w.ctrl_agent);

    let m2 = insert_message(
        &w.store,
        &w.events_tx,
        &w.tower_id,
        MessageSenderKind::Controller,
        Some(&w.ctrl_agent),
        &w.owl_agent,
        "  ship it  ",
    )
    .unwrap();
    assert_eq!(m2.text, "  ship it  ");

    let m3 = insert_message(
        &w.store,
        &w.events_tx,
        &w.tower_id,
        MessageSenderKind::Pilot,
        Some(&w.owl_agent),
        &w.hawk_agent,
        "contract ready",
    )
    .unwrap();

    let m4 = insert_message(
        &w.store,
        &w.events_tx,
        &w.tower_id,
        MessageSenderKind::Program,
        None,
        &w.ctrl_agent,
        "Flight owl-1: size notice",
    )
    .unwrap();
    assert_eq!(m4.sender, None);
    assert_eq!(m4.sender_agent_id, None);

    let raw_m2: String = w
        .store
        .with_conn(|conn| {
            conn.query_row("SELECT text FROM messages WHERE id = ?1", [m2.id], |r| {
                r.get(0)
            })
            .map_err(internal)
        })
        .unwrap();
    assert_eq!(raw_m2, "  ship it  ");

    assert_eq!(
        w.store
            .with_conn(|conn| newest_message_id(conn, &w.tower_id))
            .unwrap(),
        m4.id
    );

    let unread_all = w
        .store
        .with_conn(|conn| unread_controller_messages(conn, &w.tower_id, &w.ctrl_agent, 0))
        .unwrap();
    assert_eq!(unread_all.len(), 2);
    assert_eq!(unread_all[0].id, m1.id);
    assert_eq!(unread_all[0].sender_kind, MessageSenderKind::Pilot);
    assert_eq!(unread_all[0].sender_agent_id.as_ref(), Some(&w.owl_agent));
    assert_eq!(unread_all[0].sender.as_deref(), Some("owl-1"));
    assert_eq!(unread_all[0].text, "build\u{FFFD}ready");
    assert_eq!(unread_all[1].id, m4.id);
    assert_eq!(unread_all[1].sender_kind, MessageSenderKind::Program);
    assert_eq!(unread_all[1].sender, None);

    let unread_after_m1 = w
        .store
        .with_conn(|conn| unread_controller_messages(conn, &w.tower_id, &w.ctrl_agent, m1.id))
        .unwrap();
    assert_eq!(unread_after_m1.len(), 1);
    assert_eq!(unread_after_m1[0].id, m4.id);

    let mut received = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        if ev.event_type == EventType::MessageCreated {
            received.push(ev);
        }
    }
    assert_eq!(received.len(), 4);
    assert!(matches!(
        &received[0].data,
        ServerEventData::MessageCreated(d) if d.message_id == m1.id && d.sender_kind == MessageSenderKind::Pilot
    ));
    assert!(matches!(
        &received[1].data,
        ServerEventData::MessageCreated(d) if d.message_id == m2.id && d.sender_kind == MessageSenderKind::Controller
    ));
    assert!(matches!(
        &received[2].data,
        ServerEventData::MessageCreated(d) if d.message_id == m3.id && d.sender_kind == MessageSenderKind::Pilot
    ));
    assert!(matches!(
        &received[3].data,
        ServerEventData::MessageCreated(d) if d.message_id == m4.id && d.sender_kind == MessageSenderKind::Program
    ));

    let _ = fs::remove_dir_all(&w.home);
}

#[test]
fn controller_messages_have_no_length_limit() {
    let w = test_store("controller-long");
    let long_text = "a".repeat(MAX_TEXT + 2_000);
    let msg = insert_message(
        &w.store,
        &w.events_tx,
        &w.tower_id,
        MessageSenderKind::Controller,
        Some(&w.ctrl_agent),
        &w.owl_agent,
        &long_text,
    )
    .unwrap();
    assert_eq!(msg.text, long_text);
    let stored: String = w
        .store
        .with_conn(|conn| {
            conn.query_row("SELECT text FROM messages WHERE id = ?1", [msg.id], |r| {
                r.get(0)
            })
            .map_err(internal)
        })
        .unwrap();
    assert_eq!(stored, long_text);
    let _ = fs::remove_dir_all(&w.home);
}
