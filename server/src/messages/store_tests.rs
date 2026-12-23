use super::*;
use crate::agents::towers::contract::CreateTowerRequest;
use crate::store::StoreConfig;
use std::fs;

fn test_store(
    label: &str,
) -> (
    std::path::PathBuf,
    Store,
    broadcast::Sender<ServerEvent>,
    String,
) {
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
    (home, store, events_tx, tower.id)
}

#[test]
fn schema_enforces_sender_kind_and_sender_nullability() {
    let (home, store, _tx, tower_id) = test_store("schema");
    store
        .with_conn(|conn| {
            assert!(
                conn.execute(
                    "INSERT INTO messages (tower_id, sender_kind, sender, recipient, text, at)
                     VALUES (?1, 'program', 'airport', 'controller', 'hi', 1)",
                    params![tower_id],
                )
                .is_err()
            );
            assert!(
                conn.execute(
                    "INSERT INTO messages (tower_id, sender_kind, sender, recipient, text, at)
                     VALUES (?1, 'pilot', NULL, 'controller', 'hi', 1)",
                    params![tower_id],
                )
                .is_err()
            );
            assert!(
                conn.execute(
                    "INSERT INTO messages (tower_id, sender_kind, sender, recipient, text, at)
                     VALUES (?1, 'unknown', 'x', 'controller', 'hi', 1)",
                    params![tower_id],
                )
                .is_err()
            );
            Ok(())
        })
        .unwrap();
    let _ = fs::remove_dir_all(&home);
}

#[test]
fn insert_unread_filtering_and_newest_message_id() {
    let (home, store, events_tx, tower_id) = test_store("crud");
    let mut rx = events_tx.subscribe();

    assert_eq!(
        store
            .with_conn(|conn| newest_message_id(conn, &tower_id))
            .unwrap(),
        0
    );

    // Validation guards
    assert!(matches!(
        insert_message(
            &store,
            &events_tx,
            &tower_id,
            MessageSenderKind::Pilot,
            Some("owl-1"),
            "controller",
            "",
        ),
        Err(StoreError::BadRequest(_))
    ));
    assert!(matches!(
        insert_message(
            &store,
            &events_tx,
            &tower_id,
            MessageSenderKind::Controller,
            Some("controller"),
            "owl-1",
            "",
        ),
        Err(StoreError::BadRequest(_))
    ));
    assert!(matches!(
        insert_message(
            &store,
            &events_tx,
            &tower_id,
            MessageSenderKind::Pilot,
            Some("owl-1"),
            "controller",
            &"a".repeat(MAX_TEXT + 1),
        ),
        Err(StoreError::BadRequest(_))
    ));
    assert!(matches!(
        insert_message(
            &store,
            &events_tx,
            &tower_id,
            MessageSenderKind::Program,
            None,
            "controller",
            &"a".repeat(MAX_TEXT + 1),
        ),
        Err(StoreError::BadRequest(_))
    ));
    assert!(matches!(
        insert_message(
            &store,
            &events_tx,
            &tower_id,
            MessageSenderKind::Program,
            Some("airport"),
            "controller",
            "notice",
        ),
        Err(StoreError::BadRequest(_))
    ));
    assert!(matches!(
        insert_message(
            &store,
            &events_tx,
            &tower_id,
            MessageSenderKind::Pilot,
            None,
            "controller",
            "hi",
        ),
        Err(StoreError::BadRequest(_))
    ));

    // 1. Pilot -> controller (appears in inbox)
    let m1 = insert_message(
        &store,
        &events_tx,
        &tower_id,
        MessageSenderKind::Pilot,
        Some("owl-1"),
        "controller",
        "build\u{202E}ready",
    )
    .unwrap();
    assert_eq!(m1.text, "build\u{FFFD}ready");

    // 2. Controller -> pilot with leading/trailing spaces preserved verbatim in DB (excluded from inbox)
    let m2 = insert_message(
        &store,
        &events_tx,
        &tower_id,
        MessageSenderKind::Controller,
        Some("controller"),
        "owl-1",
        "  ship it  ",
    )
    .unwrap();
    assert_eq!(m2.text, "  ship it  ");

    // 3. Pilot -> pilot (excluded from inbox)
    let m3 = insert_message(
        &store,
        &events_tx,
        &tower_id,
        MessageSenderKind::Pilot,
        Some("owl-1"),
        "hawk-2",
        "contract ready",
    )
    .unwrap();

    // 4. Program -> controller (appears in inbox with sender == None)
    let m4 = insert_message(
        &store,
        &events_tx,
        &tower_id,
        MessageSenderKind::Program,
        None,
        "controller",
        "Flight owl-1: size notice",
    )
    .unwrap();
    assert_eq!(m4.sender, None);

    // Verify stored raw text for m2 is untrimmed
    let raw_m2: String = store
        .with_conn(|conn| {
            conn.query_row("SELECT text FROM messages WHERE id = ?1", [m2.id], |r| {
                r.get(0)
            })
            .map_err(internal)
        })
        .unwrap();
    assert_eq!(raw_m2, "  ship it  ");

    // Verify newest_message_id includes all tower messages
    assert_eq!(
        store
            .with_conn(|conn| newest_message_id(conn, &tower_id))
            .unwrap(),
        m4.id
    );

    // Verify unread_controller_messages filters and orders properly
    let unread_all = store
        .with_conn(|conn| unread_controller_messages(conn, &tower_id, 0))
        .unwrap();
    assert_eq!(unread_all.len(), 2);
    assert_eq!(unread_all[0].id, m1.id);
    assert_eq!(unread_all[0].sender_kind, MessageSenderKind::Pilot);
    assert_eq!(unread_all[0].sender.as_deref(), Some("owl-1"));
    assert_eq!(unread_all[0].text, "build\u{FFFD}ready");
    assert_eq!(unread_all[1].id, m4.id);
    assert_eq!(unread_all[1].sender_kind, MessageSenderKind::Program);
    assert_eq!(unread_all[1].sender, None);

    let unread_after_m1 = store
        .with_conn(|conn| unread_controller_messages(conn, &tower_id, m1.id))
        .unwrap();
    assert_eq!(unread_after_m1.len(), 1);
    assert_eq!(unread_after_m1[0].id, m4.id);

    // Verify broadcast events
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

    let _ = fs::remove_dir_all(&home);
}

#[test]
fn controller_messages_have_no_length_limit() {
    let (home, store, events_tx, tower_id) = test_store("controller-long");
    let long_text = "a".repeat(MAX_TEXT + 2_000);
    let msg = insert_message(
        &store,
        &events_tx,
        &tower_id,
        MessageSenderKind::Controller,
        Some("controller"),
        "owl-1",
        &long_text,
    )
    .unwrap();
    assert_eq!(msg.text, long_text);
    let stored: String = store
        .with_conn(|conn| {
            conn.query_row("SELECT text FROM messages WHERE id = ?1", [msg.id], |r| {
                r.get(0)
            })
            .map_err(internal)
        })
        .unwrap();
    assert_eq!(stored, long_text);
    let _ = fs::remove_dir_all(&home);
}
