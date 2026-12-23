use crate::auth::TokenRole;
use crate::contract::ServerEvent;
use crate::store::{Store, StoreConfig, StoreError, internal};
use crate::tickets::contract::{
    CloseReason, CreateTicketRequest, LabelColour, LabelName, PostTicketUpdateRequest,
    PostTicketUpdateResponse, ReleaseAllTicketsRequest, Ticket, TicketMetadataUpdateRequest,
    TicketState, TicketView,
};
use crate::tickets::metadata::{update_label_colour, update_ticket_metadata};
use crate::tickets::store::{
    CallerScope, ListTicketsFilter, create_ticket, get_ticket, list_tickets,
};
use crate::tickets::updates::{post_ticket_update, release_all_tickets};
use rusqlite::{params, types::Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::broadcast;

const PLACE_A: &str = "/place/alpha";
const PLACE_B: &str = "/place/beta";
const TRIGGER_NAME: &str = "inject_abort";

static NEXT_DIR_ID: AtomicU64 = AtomicU64::new(1);

struct TestDb {
    store: Store,
    events_tx: broadcast::Sender<ServerEvent>,
    home: PathBuf,
}

impl TestDb {
    fn new(label: &str) -> Self {
        let seq = NEXT_DIR_ID.fetch_add(1, Ordering::Relaxed);
        let home = std::env::temp_dir().join(format!(
            "airport-ticket-store-tests-{label}-{}-{seq}",
            std::process::id(),
        ));
        fs::create_dir_all(&home).expect("create test home dir");
        let db_path = home.join("airport.db");
        let store =
            Store::open_for_test(&db_path, &home, StoreConfig::default()).expect("open test store");
        store
            .with_conn(|conn| {
                conn.execute_batch("PRAGMA synchronous = OFF;")
                    .map_err(internal)?;
                for (id, place) in [("t1", PLACE_A), ("t2", PLACE_B)] {
                    conn.execute(
                        "INSERT INTO towers (id, place_key, place_path, created_at)
                         VALUES (?1, ?2, ?2, 1000)",
                        params![id, place],
                    )
                    .map_err(internal)?;
                }
                Ok(())
            })
            .expect("seed test towers");
        let (events_tx, _) = broadcast::channel(64);
        Self {
            store,
            events_tx,
            home,
        }
    }

    fn create(&self, caller: &CallerScope, req: CreateTicketRequest) -> Result<Ticket, StoreError> {
        create_ticket(&self.store, &self.events_tx, caller, req)
    }

    fn update(
        &self,
        caller: &CallerScope,
        id: i64,
        req: PostTicketUpdateRequest,
    ) -> Result<PostTicketUpdateResponse, StoreError> {
        post_ticket_update(&self.store, &self.events_tx, caller, id, req)
    }

    fn meta(
        &self,
        caller: &CallerScope,
        id: i64,
        req: TicketMetadataUpdateRequest,
    ) -> Result<TicketView, StoreError> {
        update_ticket_metadata(&self.store, &self.events_tx, caller, id, req)
    }

    fn release_all(
        &self,
        caller: &CallerScope,
        req: ReleaseAllTicketsRequest,
    ) -> Result<Vec<Ticket>, StoreError> {
        release_all_tickets(&self.store, &self.events_tx, caller, req)
    }

    fn exec_sql(&self, sql: &str) {
        self.store
            .with_conn(|conn| conn.execute_batch(sql).map_err(internal))
            .expect("execute test sql");
    }

    fn install_trigger(&self, body: &str) {
        self.drop_trigger();
        self.exec_sql(&format!("CREATE TEMP TRIGGER {TRIGGER_NAME} {body}"));
    }

    fn drop_trigger(&self) {
        self.exec_sql(&format!("DROP TRIGGER IF EXISTS temp.{TRIGGER_NAME};"));
    }
}

impl Drop for TestDb {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.home);
    }
}

fn human_caller() -> CallerScope {
    CallerScope {
        role: TokenRole::Human,
        actor: "human".into(),
        tower_id: None,
        place_key: None,
        flight_key: None,
        terminal_key: None,
    }
}

fn controller_caller(tower: &str, terminal: &str) -> CallerScope {
    CallerScope {
        role: TokenRole::Controller,
        actor: format!("controller:{tower}"),
        tower_id: Some(tower.into()),
        terminal_key: Some(terminal.into()),
        ..human_caller()
    }
}

fn pilot_caller(tower: &str, place: &str, flight: &str, terminal: &str) -> CallerScope {
    CallerScope {
        role: TokenRole::Pilot,
        actor: format!("{tower}/{flight}@{terminal}"),
        tower_id: Some(tower.into()),
        place_key: Some(place.into()),
        flight_key: Some(format!("{tower}\0{flight}")),
        terminal_key: Some(terminal.into()),
    }
}

fn create_req(place: &str, title: &str) -> CreateTicketRequest {
    CreateTicketRequest {
        id: None,
        place_key: place.into(),
        place_label: if place == PLACE_A { "alpha" } else { "beta" }.into(),
        title: title.into(),
        body: format!("body for {title}"),
        parent: None,
        waits_for: None,
        labels: None,
    }
}

fn update_req(state: TicketState, text: &str) -> PostTicketUpdateRequest {
    PostTicketUpdateRequest {
        state: Some(state),
        text: text.into(),
        rank: None,
        branch: None,
        pull: None,
        closed_as: None,
    }
}

fn meta_req() -> TicketMetadataUpdateRequest {
    TicketMetadataUpdateRequest {
        parent: None,
        clear_parent: None,
        waits_for: None,
        labels: None,
    }
}

fn label_names(names: &[&str]) -> Vec<LabelName> {
    names.iter().map(|n| LabelName((*n).into())).collect()
}

type DbSnapshot = Vec<(&'static str, Vec<Vec<Value>>)>;

fn db_snapshot(store: &Store) -> DbSnapshot {
    const QUERIES: [(&str, &str); 8] = [
        ("tickets", "SELECT * FROM tickets ORDER BY id"),
        ("ticket_updates", "SELECT * FROM ticket_updates ORDER BY id"),
        ("ticket_links", "SELECT * FROM ticket_links ORDER BY id"),
        (
            "ticket_waits",
            "SELECT * FROM ticket_waits ORDER BY ticket_id, waits_for",
        ),
        ("labels", "SELECT * FROM labels ORDER BY name"),
        (
            "ticket_labels",
            "SELECT * FROM ticket_labels ORDER BY ticket_id, label",
        ),
        (
            "ticket_withdrawals",
            "SELECT * FROM ticket_withdrawals ORDER BY ticket_id, terminal_key",
        ),
        ("events", "SELECT * FROM events ORDER BY id"),
    ];
    store
        .with_conn(|conn| {
            QUERIES
                .into_iter()
                .map(|(name, sql)| {
                    let mut stmt = conn.prepare(sql).map_err(internal)?;
                    let cols = stmt.column_count();
                    let rows = stmt
                        .query_map([], |r| (0..cols).map(|i| r.get::<_, Value>(i)).collect())
                        .map_err(internal)?
                        .collect::<Result<Vec<Vec<Value>>, _>>()
                        .map_err(internal)?;
                    Ok((name, rows))
                })
                .collect()
        })
        .expect("capture db snapshot")
}

fn assert_trigger_rollback<T: std::fmt::Debug>(
    db: &TestDb,
    before: &DbSnapshot,
    clause: &str,
    context: &str,
    run: impl FnOnce() -> Result<T, StoreError>,
) {
    db.install_trigger(&format!(
        "{clause} BEGIN SELECT RAISE(ABORT, 'injected'); END;"
    ));
    match run() {
        Err(StoreError::Internal(msg)) if msg.contains("injected") => {}
        other => panic!("{context}: expected injected StoreError::Internal, got {other:?}"),
    }
    assert_eq!(&db_snapshot(&db.store), before, "{context}: db changed");
}

fn assert_update_and_row_rollback<T: std::fmt::Debug>(
    db: &TestDb,
    before: &DbSnapshot,
    id: i64,
    kind: &str,
    row_id: i64,
    run: impl Fn() -> Result<T, StoreError>,
) {
    let update_clause = format!(
        "BEFORE INSERT ON ticket_updates WHEN NEW.ticket_id = {id} AND NEW.kind = '{kind}'"
    );
    assert_trigger_rollback(db, before, &update_clause, &format!("{kind} updates"), &run);
    let row_clause = format!("BEFORE UPDATE ON tickets WHEN NEW.id = {row_id}");
    assert_trigger_rollback(db, before, &row_clause, &format!("{kind} ticket row"), &run);
}

fn file_basic(db: &TestDb, caller: &CallerScope, place: &str, title: &str) -> i64 {
    db.create(caller, create_req(place, title))
        .expect("file")
        .id
}

fn promote_ticket(db: &TestDb, caller: &CallerScope, id: i64, rank: Option<i64>) {
    let mut req = update_req(TicketState::Ready, "");
    req.rank = rank;
    db.update(caller, id, req).expect("promote");
}

fn claim_ticket(db: &TestDb, caller: &CallerScope, id: i64) {
    db.update(caller, id, update_req(TicketState::Claimed, ""))
        .expect("claim");
}

fn setup_claimed(db: &TestDb, count: usize) -> Vec<i64> {
    let ctrl = controller_caller("t1", "ctrl-1");
    let pilot = pilot_caller("t1", PLACE_A, "f1", "p1");
    (1..=count)
        .map(|idx| {
            let id = file_basic(db, &ctrl, PLACE_A, &format!("task {idx}"));
            promote_ticket(db, &ctrl, id, None);
            claim_ticket(db, &pilot, id);
            id
        })
        .collect()
}

// =========================================================================
// Group 1: Live write-failure transactional rollback
// =========================================================================

#[test]
fn create_ticket_with_labels_and_waits_rolls_back_on_trigger_failures() {
    let db = TestDb::new("rb-create");
    let ctrl = controller_caller("t1", "ctrl-1");
    let t1 = file_basic(&db, &ctrl, PLACE_A, "first");
    let t2 = file_basic(&db, &ctrl, PLACE_A, "second");
    let before = db_snapshot(&db.store);

    for (label, clause) in [
        (
            "second wait insert",
            format!("BEFORE INSERT ON ticket_waits WHEN NEW.waits_for = {t2}"),
        ),
        (
            "second label insert",
            "BEFORE INSERT ON ticket_labels WHEN NEW.label = 'idea'".to_string(),
        ),
        (
            "filed update insert",
            "BEFORE INSERT ON ticket_updates WHEN NEW.kind = 'filed'".to_string(),
        ),
    ] {
        assert_trigger_rollback(&db, &before, &clause, label, || {
            let mut req = create_req(PLACE_A, "third");
            req.waits_for = Some(vec![t1, t2]);
            req.labels = Some(label_names(&["bug", "idea"]));
            db.create(&ctrl, req)
        });
        // Newly minted label colours must roll back too.
        assert!(matches!(
            update_label_colour(&db.store, &ctrl, "bug", LabelColour::Red),
            Err(StoreError::NotFound(_))
        ));
    }

    db.drop_trigger();
    let fresh = file_basic(&db, &ctrl, PLACE_A, "clean third");
    assert_eq!(fresh, t2 + 1);
    let view = get_ticket(&db.store, fresh).expect("read fresh ticket");
    assert!(view.waits_for.is_empty());
    assert!(view.labels.is_empty());
}

#[test]
fn post_ticket_update_claim_rolls_back_on_updates_and_ticket_trigger_failures() {
    let db = TestDb::new("rb-claim");
    let ctrl = controller_caller("t1", "ctrl-1");
    let pilot = pilot_caller("t1", PLACE_A, "f1", "p1");
    let id = file_basic(&db, &ctrl, PLACE_A, "claimable");
    promote_ticket(&db, &ctrl, id, None);
    let before = db_snapshot(&db.store);

    assert_update_and_row_rollback(&db, &before, id, "claim", id, || {
        let mut req = update_req(TicketState::Claimed, "picking up");
        req.branch = Some("feat/claim".into());
        db.update(&pilot, id, req)
    });
}

#[test]
fn post_ticket_update_note_rolls_back_on_updates_and_ticket_trigger_failures() {
    let db = TestDb::new("rb-note");
    let ctrl = controller_caller("t1", "ctrl-1");
    let pilot = pilot_caller("t1", PLACE_A, "f1", "p1");
    let id = setup_claimed(&db, 1)[0];
    let before = db_snapshot(&db.store);

    assert_update_and_row_rollback(&db, &before, id, "note", id, || {
        let mut req = update_req(TicketState::Claimed, "progress note");
        req.branch = Some("feat/note".into());
        req.pull = Some("https://example.test/pull/9".into());
        db.update(&pilot, id, req)
    });
    let note_clause =
        format!("BEFORE INSERT ON ticket_updates WHEN NEW.ticket_id = {id} AND NEW.kind = 'note'");
    assert_trigger_rollback(&db, &before, &note_clause, "controller note", || {
        db.update(&ctrl, id, update_req(TicketState::Claimed, "hint"))
    });
}

#[test]
fn post_ticket_update_done_rolls_back_on_updates_and_ticket_trigger_failures() {
    let db = TestDb::new("rb-done");
    let pilot = pilot_caller("t1", PLACE_A, "f1", "p1");
    let id = setup_claimed(&db, 1)[0];
    let before = db_snapshot(&db.store);

    assert_update_and_row_rollback(&db, &before, id, "done", id, || {
        let mut req = update_req(TicketState::Done, "finished");
        req.branch = Some("feat/done".into());
        req.pull = Some("https://example.test/pull/11".into());
        db.update(&pilot, id, req)
    });
}

#[test]
fn post_ticket_update_single_release_rolls_back_on_updates_and_ticket_trigger_failures() {
    let db = TestDb::new("rb-release");
    let ctrl = controller_caller("t1", "ctrl-1");
    let pilot = pilot_caller("t1", PLACE_A, "f1", "p1");
    let claimed_id = file_basic(&db, &ctrl, PLACE_A, "held");
    promote_ticket(&db, &ctrl, claimed_id, None);
    claim_ticket(&db, &pilot, claimed_id);
    // Promote ready_id after claim so ready_id holds rank 1 and shifts to rank 2 on ranked release.
    let ready_id = file_basic(&db, &ctrl, PLACE_A, "waiting");
    promote_ticket(&db, &ctrl, ready_id, None);
    let before = db_snapshot(&db.store);

    assert_update_and_row_rollback(&db, &before, claimed_id, "release", ready_id, || {
        let mut req = update_req(TicketState::Ready, "letting go");
        req.rank = Some(1);
        req.branch = Some("feat/wip".into());
        db.update(&pilot, claimed_id, req)
    });
}

#[test]
fn post_ticket_update_promote_and_rerank_roll_back_all_ranks_on_trigger_failures() {
    let db = TestDb::new("rb-promote-rerank");
    let ctrl = controller_caller("t1", "ctrl-1");
    let t1 = file_basic(&db, &ctrl, PLACE_A, "first");
    let t2 = file_basic(&db, &ctrl, PLACE_A, "second");
    let t3 = file_basic(&db, &ctrl, PLACE_A, "third");
    promote_ticket(&db, &ctrl, t1, None);
    promote_ticket(&db, &ctrl, t2, None);
    let before_promote = db_snapshot(&db.store);

    assert_update_and_row_rollback(&db, &before_promote, t3, "promote", t1, || {
        let mut req = update_req(TicketState::Ready, "");
        req.rank = Some(1);
        db.update(&ctrl, t3, req)
    });

    db.drop_trigger();
    promote_ticket(&db, &ctrl, t3, Some(1));
    let before_rerank = db_snapshot(&db.store);

    assert_update_and_row_rollback(&db, &before_rerank, t1, "rerank", t2, || {
        let mut req = update_req(TicketState::Ready, "");
        req.rank = Some(1);
        db.update(&ctrl, t1, req)
    });
}

#[test]
fn post_ticket_update_close_rolls_back_on_updates_and_ticket_trigger_failures() {
    let db = TestDb::new("rb-close");
    let ctrl = controller_caller("t1", "ctrl-1");
    let id = setup_claimed(&db, 1)[0];
    let before = db_snapshot(&db.store);

    assert_update_and_row_rollback(&db, &before, id, "close", id, || {
        let mut req = update_req(TicketState::Closed, "closing");
        req.closed_as = Some(CloseReason::Dropped);
        db.update(&ctrl, id, req)
    });
}

#[test]
fn release_all_failing_on_second_ticket_rolls_back_first_ticket_too() {
    let db = TestDb::new("rb-release-all");
    let ctrl = controller_caller("t1", "ctrl-1");
    let second = setup_claimed(&db, 3)[1];
    let before = db_snapshot(&db.store);

    for (label, clause) in [
        (
            "release_all second ticket update insert",
            format!("BEFORE INSERT ON ticket_updates WHEN NEW.ticket_id = {second}"),
        ),
        (
            "release_all second ticket row update",
            format!("BEFORE UPDATE ON tickets WHEN NEW.id = {second}"),
        ),
    ] {
        assert_trigger_rollback(&db, &before, &clause, label, || {
            db.release_all(
                &ctrl,
                ReleaseAllTicketsRequest {
                    holder: "t1/f1@p1".into(),
                    reason: "session ended".into(),
                },
            )
        });
    }
}

#[test]
fn update_ticket_metadata_waits_for_rolls_back_on_waits_and_ticket_trigger_failures() {
    let db = TestDb::new("rb-meta-waits");
    let ctrl = controller_caller("t1", "ctrl-1");
    let t1 = file_basic(&db, &ctrl, PLACE_A, "one");
    let t2 = file_basic(&db, &ctrl, PLACE_A, "two");
    let t3 = file_basic(&db, &ctrl, PLACE_A, "three");
    let t4 = file_basic(&db, &ctrl, PLACE_A, "four");
    let mut seed = meta_req();
    seed.waits_for = Some(vec![t4]);
    db.meta(&ctrl, t1, seed).expect("seed wait");
    let before = db_snapshot(&db.store);

    for (label, clause) in [
        (
            "second wait insert",
            format!("BEFORE INSERT ON ticket_waits WHEN NEW.waits_for = {t3}"),
        ),
        (
            "updated_at ticket write",
            format!("BEFORE UPDATE ON tickets WHEN NEW.id = {t1}"),
        ),
    ] {
        assert_trigger_rollback(&db, &before, &clause, label, || {
            let mut req = meta_req();
            req.waits_for = Some(vec![t2, t3]);
            db.meta(&ctrl, t1, req)
        });
    }
}

#[test]
fn update_ticket_metadata_labels_rolls_back_tags_and_new_colours_on_trigger_failures() {
    let db = TestDb::new("rb-meta-labels");
    let ctrl = controller_caller("t1", "ctrl-1");
    let t1 = file_basic(&db, &ctrl, PLACE_A, "labelled");
    let mut seed = meta_req();
    seed.labels = Some(label_names(&["discuss"]));
    db.meta(&ctrl, t1, seed).expect("seed label");
    let before = db_snapshot(&db.store);

    for (label, clause) in [
        (
            "second tag insert",
            "BEFORE INSERT ON ticket_labels WHEN NEW.label = 'idea'".to_string(),
        ),
        (
            "updated_at ticket write",
            format!("BEFORE UPDATE ON tickets WHEN NEW.id = {t1}"),
        ),
    ] {
        assert_trigger_rollback(&db, &before, &clause, label, || {
            let mut req = meta_req();
            req.labels = Some(label_names(&["bug", "idea"]));
            db.meta(&ctrl, t1, req)
        });
        assert!(matches!(
            update_label_colour(&db.store, &ctrl, "bug", LabelColour::Red),
            Err(StoreError::NotFound(_))
        ));
    }
}

#[test]
fn update_ticket_metadata_parent_rolls_back_on_follow_up_write_failures() {
    let db = TestDb::new("rb-meta-parent");
    let ctrl = controller_caller("t1", "ctrl-1");
    let parent = file_basic(&db, &ctrl, PLACE_A, "parent");
    let child = file_basic(&db, &ctrl, PLACE_A, "child");
    let wait_on = file_basic(&db, &ctrl, PLACE_A, "blocker");
    let before_set = db_snapshot(&db.store);

    assert_trigger_rollback(
        &db,
        &before_set,
        "BEFORE INSERT ON ticket_labels WHEN NEW.label = 'urgent'",
        "parent+waits+labels failing on labels",
        || {
            let mut req = meta_req();
            req.parent = Some(parent);
            req.waits_for = Some(vec![wait_on]);
            req.labels = Some(label_names(&["urgent"]));
            db.meta(&ctrl, child, req)
        },
    );

    let set_clause = format!(
        "BEFORE UPDATE ON tickets WHEN NEW.id = {child} AND OLD.parent = {parent} AND NEW.parent = {parent}"
    );
    assert_trigger_rollback(
        &db,
        &before_set,
        &set_clause,
        "parent on updated_at",
        || {
            let mut req = meta_req();
            req.parent = Some(parent);
            db.meta(&ctrl, child, req)
        },
    );

    db.drop_trigger();
    let mut set_parent = meta_req();
    set_parent.parent = Some(parent);
    db.meta(&ctrl, child, set_parent).expect("set parent");
    let before_clear = db_snapshot(&db.store);

    let clear_clause = format!(
        "BEFORE UPDATE ON tickets WHEN NEW.id = {child} AND OLD.parent IS NULL AND NEW.parent IS NULL"
    );
    assert_trigger_rollback(&db, &before_clear, &clear_clause, "clear_parent", || {
        let mut req = meta_req();
        req.clear_parent = Some(true);
        db.meta(&ctrl, child, req)
    });
}

// =========================================================================
// Group 2: Seeded randomized state-machine property test
// =========================================================================

struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.wrapping_add(0x9e37_79b9_7f4a_7c15))
    }

    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn usize(&mut self, upper: usize) -> usize {
        (self.next_u64() as usize) % upper
    }

    fn ticket_id(&mut self, count: usize) -> i64 {
        (self.usize(count) + 1) as i64
    }

    fn chance(&mut self, num: usize, den: usize) -> bool {
        self.usize(den) < num
    }
}

fn pick_caller<'a>(
    rng: &mut Rng,
    preferred: &'a CallerScope,
    all: &[&'a CallerScope],
) -> &'a CallerScope {
    if rng.chance(4, 5) {
        preferred
    } else {
        all[rng.usize(all.len())]
    }
}

fn check_invariants(
    store: &Store,
    human: &CallerScope,
    expected_ticket_count: usize,
    strict_unique_ranks_place: Option<&str>,
    context: &str,
) {
    let listed = list_tickets(store, human, ListTicketsFilter::default())
        .unwrap_or_else(|e| panic!("{context}: list_tickets failed: {e:?}"));
    assert_eq!(listed.len(), expected_ticket_count, "{context}: list len");

    let mut views = BTreeMap::new();
    for id in 1..=(expected_ticket_count as i64) {
        let view = get_ticket(store, id)
            .unwrap_or_else(|e| panic!("{context}: get_ticket({id}) failed: {e:?}"));
        views.insert(id, view);
    }

    let mut ready_by_place: BTreeMap<&str, Vec<(i64, i64)>> = BTreeMap::new();
    let mut saw_non_ready = false;
    let mut prev_ready_order: Option<(i64, i64)> = None;

    for item in &listed {
        let view = &views[&item.ticket.id];
        assert_eq!(item.labels, view.labels, "{context}: labels");
        assert_eq!(item.ticket, view.ticket, "{context}: ticket");
        for u in &view.updates {
            assert_eq!(
                u.state.is_none(),
                u.kind == crate::tickets::TicketUpdateKind::Note,
                "{context}: update #{} state/kind mismatch on ticket #{}",
                u.id,
                view.ticket.id
            );
        }
        let latest_branch = view
            .links
            .iter()
            .rev()
            .find(|l| l.kind == crate::tickets::TicketLinkKind::Branch)
            .map(|l| l.value.as_str());
        let latest_pull = view
            .links
            .iter()
            .rev()
            .find(|l| l.kind == crate::tickets::TicketLinkKind::Pull)
            .map(|l| l.value.as_str());
        assert_eq!(
            view.ticket.branch.as_deref(),
            latest_branch,
            "{context}: projected branch on #{}",
            view.ticket.id
        );
        assert_eq!(
            view.ticket.pull.as_deref(),
            latest_pull,
            "{context}: projected pull on #{}",
            view.ticket.id
        );

        let t = &view.ticket;
        let held = matches!(t.state, TicketState::Claimed | TicketState::Blocked);
        assert_eq!(t.holder.is_some(), held, "{context}: holder on #{}", t.id);
        assert_eq!(
            t.claimed_at.is_some(),
            held,
            "{context}: claimed_at on #{}",
            t.id
        );
        assert_eq!(
            t.state == TicketState::Closed,
            t.closed_as.is_some(),
            "{context}: closed_as"
        );

        if t.state == TicketState::Ready {
            assert!(!saw_non_ready, "{context}: ready #{} after non-ready", t.id);
            let rank = t
                .rank
                .unwrap_or_else(|| panic!("{context}: ready #{} missing rank", t.id));
            assert!(rank >= 1, "{context}: ready #{} rank {rank} < 1", t.id);
            let key = (rank, t.id);
            if let Some(prev) = prev_ready_order {
                assert!(prev < key, "{context}: ready order {prev:?} >= {key:?}");
            }
            prev_ready_order = Some(key);
            ready_by_place
                .entry(t.place_key.as_str())
                .or_default()
                .push(key);
        } else {
            saw_non_ready = true;
        }
    }

    if let Some(place) = strict_unique_ranks_place
        && let Some(entries) = ready_by_place.get(place)
    {
        let ranks: Vec<i64> = entries.iter().map(|(r, _)| *r).collect();
        let expected: Vec<i64> = (1..=(entries.len() as i64)).collect();
        assert_eq!(ranks, expected, "{context}: 1..=N ready ranks in {place}");
    }

    let mut children_by_parent: BTreeMap<i64, Vec<i64>> = BTreeMap::new();
    for view in views.values() {
        let t = &view.ticket;
        let id = t.id;
        if let Some(pid) = t.parent {
            assert_ne!(pid, id, "{context}: self-parent #{id}");
            let p = &views[&pid].ticket;
            assert!(
                p.parent.is_none(),
                "{context}: nesting > 1 level: #{id} -> #{pid}"
            );
            assert_eq!(
                p.place_key, t.place_key,
                "{context}: cross-place parent #{pid}"
            );
            if p.state == TicketState::Closed {
                assert_eq!(
                    t.state,
                    TicketState::Closed,
                    "{context}: open #{id} under closed #{pid}"
                );
            }
            assert_eq!(view.parent_ref.as_ref().map(|r| r.id), Some(pid));
            children_by_parent.entry(pid).or_default().push(id);
        } else {
            assert!(view.parent_ref.is_none());
        }
    }

    for view in views.values() {
        let expected = children_by_parent
            .get(&view.ticket.id)
            .cloned()
            .unwrap_or_default();
        let actual: Vec<i64> = view.children.iter().map(|c| c.id).collect();
        assert_eq!(
            actual, expected,
            "{context}: children of #{}",
            view.ticket.id
        );
    }
}

fn assert_not_internal<T>(res: Result<T, StoreError>, context: &str) -> Result<T, StoreError> {
    if let Err(StoreError::Internal(msg)) = &res {
        panic!("{context}: unexpected internal error: {msg}");
    }
    res
}

fn place_str(place_key: &str) -> &'static str {
    if place_key == PLACE_A {
        PLACE_A
    } else {
        PLACE_B
    }
}

fn rand_labels(rng: &mut Rng, n: usize, pool: &[&str]) -> Vec<LabelName> {
    (0..n)
        .map(|_| LabelName(pool[rng.usize(pool.len())].into()))
        .collect()
}

#[test]
fn seeded_randomized_ticket_operations_preserve_all_invariants() {
    let human = human_caller();
    let ctrl_a = controller_caller("t1", "ctrl-1");
    let ctrl_b = controller_caller("t2", "ctrl-2");
    let pilot_a1 = pilot_caller("t1", PLACE_A, "f1", "p1");
    let pilot_a2 = pilot_caller("t1", PLACE_A, "f2", "p2");
    let pilot_b1 = pilot_caller("t2", PLACE_B, "f1", "p3");
    let pilot_b2 = pilot_caller("t2", PLACE_B, "f2", "p4");
    let all = [
        &human, &ctrl_a, &ctrl_b, &pilot_a1, &pilot_a2, &pilot_b1, &pilot_b2,
    ];
    let pilots = [&pilot_a1, &pilot_a2, &pilot_b1, &pilot_b2];
    let label_pool = ["bug", "idea", "urgent", "needs-design", "qa"];
    let reasons = [
        CloseReason::Merged,
        CloseReason::Dropped,
        CloseReason::Completed,
    ];
    let ctrl_for = |p: &str| if p == PLACE_A { &ctrl_a } else { &ctrl_b };
    let pilot_for = |p: &str| if p == PLACE_A { &pilot_a1 } else { &pilot_b1 };
    let holder_of = |h: Option<&str>| h.and_then(|a| all.iter().copied().find(|c| c.actor == a));

    let mut op_ok = [0usize; 12];

    for seed in 1_u64..=40 {
        let db = TestDb::new(&format!("model-s{seed}"));
        let mut rng = Rng::new(seed);
        let mut count: usize = 0;

        for step in 1_usize..=60 {
            let ctx = format!("seed={seed} step={step}");
            let op = if count < 3 { 0 } else { rng.usize(12) };
            let mut strict_rank_place: Option<&'static str> = None;

            if op == 0 {
                let place = if rng.chance(1, 2) { PLACE_A } else { PLACE_B };
                let pref = if rng.chance(1, 2) {
                    ctrl_for(place)
                } else {
                    pilot_for(place)
                };
                let caller = pick_caller(&mut rng, pref, &all);
                let mut req = create_req(place, &format!("t-{seed}-{step}"));
                if count > 0 && rng.chance(1, 3) {
                    req.parent = Some(rng.ticket_id(count));
                }
                if count > 0 && rng.chance(1, 3) {
                    let n = 1 + rng.usize(2);
                    req.waits_for = Some((0..n).map(|_| rng.ticket_id(count)).collect());
                }
                if rng.chance(1, 2) {
                    let n = 1 + rng.usize(3);
                    req.labels = Some(rand_labels(&mut rng, n, &label_pool));
                }
                if assert_not_internal(db.create(caller, req), &ctx).is_ok() {
                    count += 1;
                    op_ok[0] += 1;
                }
            } else if op == 7 {
                let idx = rng.usize(pilots.len());
                let caller = pick_caller(&mut rng, if idx < 2 { &ctrl_a } else { &ctrl_b }, &all);
                let req = ReleaseAllTicketsRequest {
                    holder: pilots[idx].actor.clone(),
                    reason: format!("session ended {step}"),
                };
                if let Ok(released) = assert_not_internal(db.release_all(caller, req), &ctx)
                    && !released.is_empty()
                {
                    op_ok[7] += 1;
                }
            } else {
                let id = rng.ticket_id(count);
                let view = get_ticket(&db.store, id).expect("read target");
                let place = place_str(&view.ticket.place_key);
                let holder = holder_of(view.ticket.holder.as_deref());

                if matches!(op, 1..=6 | 8) {
                    let (caller, req, reranked) = match op {
                        1 => {
                            let caller = pick_caller(&mut rng, ctrl_for(place), &all);
                            let mut req = update_req(TicketState::Ready, "");
                            if view.ticket.state == TicketState::Ready || rng.chance(1, 2) {
                                req.rank = Some((1 + rng.usize(count + 1)) as i64);
                            }
                            let rr = view.ticket.state == TicketState::New || req.rank.is_some();
                            (caller, req, rr)
                        }
                        2 => {
                            let base = if place == PLACE_A { 0 } else { 2 };
                            let pref = pilots[base + rng.usize(2)];
                            (
                                pick_caller(&mut rng, pref, &all),
                                update_req(TicketState::Claimed, ""),
                                false,
                            )
                        }
                        3 => {
                            let pref = holder.unwrap_or_else(|| ctrl_for(place));
                            let caller = pick_caller(&mut rng, pref, &all);
                            let mut req = if rng.chance(1, 2) {
                                PostTicketUpdateRequest {
                                    state: None,
                                    text: format!("note {step}"),
                                    rank: None,
                                    branch: None,
                                    pull: None,
                                    closed_as: None,
                                }
                            } else {
                                update_req(view.ticket.state, &format!("note {step}"))
                            };
                            if rng.chance(1, 3) {
                                req.branch = Some(format!("b-{step}"));
                            }
                            (caller, req, false)
                        }
                        4 => (
                            pick_caller(&mut rng, holder.unwrap_or(&pilot_a1), &all),
                            update_req(TicketState::Blocked, &format!("blocked {step}")),
                            false,
                        ),
                        5 => {
                            let caller = pick_caller(&mut rng, holder.unwrap_or(&pilot_a1), &all);
                            let mut req = update_req(TicketState::Done, &format!("done {step}"));
                            req.branch = Some(format!("done-{step}"));
                            req.pull = Some(format!("https://example.test/pull/{step}"));
                            (caller, req, false)
                        }
                        6 => {
                            let pref = holder.unwrap_or_else(|| ctrl_for(place));
                            let caller = pick_caller(&mut rng, pref, &all);
                            let mut req =
                                update_req(TicketState::Ready, &format!("release {step}"));
                            if rng.chance(1, 2) {
                                req.rank = Some((1 + rng.usize(count + 1)) as i64);
                            }
                            let rr = req.rank.is_some();
                            (caller, req, rr)
                        }
                        _ => {
                            let caller = pick_caller(&mut rng, ctrl_for(place), &all);
                            let mut req =
                                update_req(TicketState::Closed, &format!("closed {step}"));
                            req.closed_as = Some(reasons[rng.usize(reasons.len())]);
                            (caller, req, false)
                        }
                    };
                    if assert_not_internal(db.update(caller, id, req), &ctx).is_ok() {
                        op_ok[op] += 1;
                        if reranked {
                            strict_rank_place = Some(place);
                        }
                    }
                } else {
                    let pref = if op == 11 && rng.chance(1, 2) {
                        pilot_for(place)
                    } else {
                        ctrl_for(place)
                    };
                    let caller = pick_caller(&mut rng, pref, &all);
                    let mut req = meta_req();
                    let had_children = !view.children.is_empty();
                    match op {
                        9 => {
                            if rng.chance(1, 3) {
                                req.clear_parent = Some(true);
                            } else {
                                req.parent = Some(rng.ticket_id(count));
                            }
                        }
                        10 => {
                            let n = rng.usize(3);
                            req.waits_for = Some((0..n).map(|_| rng.ticket_id(count)).collect());
                        }
                        _ => {
                            let n = rng.usize(4);
                            req.labels = Some(rand_labels(&mut rng, n, &label_pool));
                        }
                    }
                    let wanted_parent = req.parent;
                    let res = assert_not_internal(db.meta(caller, id, req), &ctx);
                    if op == 9 && had_children && wanted_parent.is_some() {
                        assert!(
                            res.is_err(),
                            "{ctx}: #{id} with children must not be reparented"
                        );
                    }
                    if res.is_ok() {
                        op_ok[op] += 1;
                    }
                }
            }

            check_invariants(
                &db.store,
                &human,
                count,
                strict_rank_place,
                &format!("{ctx} op={op}"),
            );
        }
    }

    for (idx, name) in [
        "file",
        "ready/rerank",
        "claim",
        "note",
        "block",
        "done",
        "release",
        "release_all",
        "close",
        "reparent",
        "waits_for",
        "labels",
    ]
    .into_iter()
    .enumerate()
    {
        assert!(op_ok[idx] > 0, "expected {name} operations to succeed");
    }
}
