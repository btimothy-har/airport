use super::*;
use crate::scratchpad::store::MAX_IMPORT_ID;
use crate::store::initialize_import_schema;
use crate::tickets::store::{build_ticket_view, require_ticket};

const LEGACY_DDL: &str = "
    CREATE TABLE tickets (
        id INTEGER PRIMARY KEY, repo TEXT NOT NULL, repoLabel TEXT NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'new',
        rank INTEGER, filedBy TEXT NOT NULL, holder TEXT, claimedAt INTEGER,
        branch TEXT, pull TEXT, closedAs TEXT, parent INTEGER,
        noted INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL
    );
    CREATE TABLE notes (id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE log (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE waits (ticket INTEGER NOT NULL, waitsFor INTEGER NOT NULL, PRIMARY KEY (ticket, waitsFor));
    CREATE TABLE labels (name TEXT PRIMARY KEY, colour TEXT NOT NULL);
    CREATE TABLE tagged (ticket INTEGER NOT NULL, label TEXT NOT NULL, PRIMARY KEY (ticket, label));
";

fn legacy_db() -> Connection {
    let conn = Connection::open_in_memory().expect("open legacy mem db");
    conn.execute_batch(LEGACY_DDL)
        .expect("create legacy schema");
    conn
}

fn target_db() -> Connection {
    let mut conn = Connection::open_in_memory().expect("open target mem db");
    conn.execute_batch("PRAGMA foreign_keys = ON;")
        .expect("enable fk");
    initialize_import_schema(&mut conn).expect("init target schema");
    conn
}

fn query_all<T>(
    conn: &Connection,
    sql: &str,
    f: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
) -> Vec<T> {
    conn.prepare(sql)
        .expect("prepare query")
        .query_map([], f)
        .expect("run query")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect rows")
}

fn seed_basic_ticket(src: &Connection, id: i64, place: &str, state: &str) {
    let holder = (state == "done").then_some("west/fern@seat1");
    let closed_as = (state == "closed").then_some("completed");
    src.execute(
        "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, holder, closedAs, created, updated)
         VALUES (?1, ?2, 'Place', 'Title', 'Body', ?3, 'controller:west', ?4, ?5, 100, 100)",
        params![id, place, state, holder, closed_as],
    )
    .expect("insert ticket");
    src.execute(
        "INSERT INTO log (ticket, kind, author, text, at) VALUES (?1, 'filed', 'controller:west', '', 100)",
        params![id],
    )
    .expect("insert filed log");
    match state {
        "new" => {}
        "ready" => {
            src.execute(
                "INSERT INTO log (ticket, kind, author, text, at) VALUES (?1, 'promoted', 'controller:west', '', 101)",
                params![id],
            )
            .expect("insert promoted log");
        }
        "done" => {
            src.execute(
                "INSERT INTO log (ticket, kind, author, text, at) VALUES
                    (?1, 'promoted', 'controller:west', '', 101),
                    (?1, 'claimed', 'west/fern@seat1', '', 102),
                    (?1, 'done', 'west/fern@seat1', '', 103)",
                params![id],
            )
            .expect("insert done history");
        }
        "closed" => {
            src.execute(
                "INSERT INTO log (ticket, kind, author, text, at) VALUES (?1, 'closed', 'controller:west', 'completed', 101)",
                params![id],
            )
            .expect("insert closed log");
        }
        other => panic!("unexpected basic ticket state: {other}"),
    }
}

#[test]
fn refuse_claims_lists_all_claimed_rows_in_id_order_with_terminal_escaping() {
    let src = legacy_db();
    src.execute(
        "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, holder, created, updated)
         VALUES
            (8, 'repo-west', 'West', 'A', 'Body', 'claimed', 'controller:west', 'west/fern@seat1', 100, 100),
            (3, 'folder:/sample/east', 'East', 'B', 'Body', 'claimed', 'controller:east', 'east/rail@seat2', 100, 100),
            (5, 'repo-west', 'West', 'C', 'Body', 'done', 'controller:west', 'west/pine@seat3', 100, 100)",
        [],
    )
    .expect("seed claims");

    let err = refuse_claims(&src).expect_err("must refuse claimed tickets");
    assert_eq!(
        err,
        "claimed tickets must be drained before migration:\n\
         #3 place=\"folder:/sample/east\" holder=\"east/rail@seat2\"\n\
         #8 place=\"repo-west\" holder=\"west/fern@seat1\""
    );

    let hostile = legacy_db();
    hostile
        .execute(
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, holder, created, updated)
             VALUES
                (2, 'repo-west', 'West', 'A', 'Body', 'claimed', 'controller:west', ?1, 100, 100),
                (4, ?2, 'East', 'B', 'Body', 'claimed', 'controller:east', NULL, 100, 100)",
            params!["west/fern@seat1\n\u{202e}", "folder:/a\"b\\c\r\t\x1b\u{2028}\u{2066}"],
        )
        .expect("seed hostile claims");
    assert_eq!(
        refuse_claims(&hostile).expect_err("must refuse hostile claims"),
        "claimed tickets must be drained before migration:\n\
         #2 place=\"repo-west\" holder=\"west/fern@seat1\\n\\u202e\"\n\
         #4 place=\"folder:/a\\\"b\\\\c\\r\\t\\u001b\\u2028\\u2066\" holder=null"
    );

    let clean = legacy_db();
    seed_basic_ticket(&clean, 1, "repo-west", "done");
    assert!(refuse_claims(&clean).is_ok());
}

#[test]
fn copy_merges_timeline_in_log_id_order_and_preserves_snapshot_fields() {
    let src = legacy_db();
    src.execute(
        "INSERT INTO tickets (
            id, repo, repoLabel, title, body, state, rank, filedBy, holder,
            claimedAt, branch, pull, closedAs, parent, noted, created, updated
         ) VALUES (
            9, 'repo-west', 'West', 'Ship it', 'Full body', 'done', 2, 'controller:west',
            'west/fern@seat1', 120, 'work/fern', 'https://example.test/pull/9',
            NULL, NULL, 1, 100, 135
         )",
        [],
    )
    .expect("insert ticket 9");
    src.execute_batch(
        "INSERT INTO log (id, ticket, kind, author, text, at) VALUES
            (10, 9, 'filed', 'controller:west', '', 100),
            (11, 9, 'promoted', 'controller:west', '', 130),
            (12, 9, 'claimed', 'west/fern@seat1', '', 120),
            (13, 9, 'done', 'west/fern@seat1', '', 140);
         INSERT INTO notes (id, ticket, author, body, at) VALUES
            (21, 9, 'controller:west', 'second', 130),
            (20, 9, 'controller:west', 'first', 130),
            (22, 9, 'west/fern@seat1', 'report', 140);",
    )
    .expect("insert log and notes");

    let dst = target_db();
    copy(&dst, &src, &PlaceMap::identity_for_legacy(&src)).expect("copy ticket 9");

    type TicketSnapshot = (
        String,
        Option<i64>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
        i64,
    );
    let snap: TicketSnapshot = dst
        .query_row(
            "SELECT state, rank, holder, holder_flight, assigned_to, branch, pull, created_at, updated_at
             FROM tickets WHERE id = 9",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?)),
        )
        .expect("read snapshot");
    assert_eq!(
        snap,
        (
            "done".into(),
            Some(2),
            None,
            None,
            None,
            Some("work/fern".into()),
            Some("https://example.test/pull/9".into()),
            100,
            135,
        )
    );

    let updates = query_all(
        &dst,
        "SELECT text, state, author, branch, pull, closed_as, at
         FROM ticket_updates WHERE ticket_id = 9 ORDER BY id ASC",
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, i64>(6)?,
            ))
        },
    );
    let expected = [
        ("", "new", "controller:west", 100),
        ("first", "new", "controller:west", 130),
        ("second", "new", "controller:west", 130),
        ("", "ready", "controller:west", 130),
        ("", "claimed", "west/fern@seat1", 120),
        ("report", "claimed", "west/fern@seat1", 140),
        ("", "done", "west/fern@seat1", 140),
    ];
    assert_eq!(updates.len(), expected.len());
    for (actual, (text, state, author, at)) in updates.into_iter().zip(expected) {
        assert_eq!(
            actual,
            (
                text.into(),
                state.into(),
                author.into(),
                None,
                None,
                None,
                at
            )
        );
    }
}

#[test]
fn copy_formats_handover_release_and_close_captions_and_rejects_invalid_records() {
    let src = legacy_db();
    src.execute(
        "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, closedAs, created, updated)
         VALUES (1, 'repo-west', 'West', 'A', 'Body', 'closed', 'controller:west', 'dropped', 100, 700)",
        [],
    )
    .expect("insert ticket 1");
    src.execute_batch(
        "INSERT INTO log (id, ticket, kind, author, text, at) VALUES
            (1, 1, 'filed', 'controller:west', '', 100),
            (2, 1, 'promoted', 'controller:west', '', 150),
            (3, 1, 'given', 'west/fern@seat1', 'try this', 200),
            (4, 1, 'claimed', 'west/fern@seat1', '', 250),
            (5, 1, 'sent back', 'west/tern@seat2', '', 300),
            (6, 1, 'let go', 'west/fern@seat1', 'released; branch work/fern', 400),
            (7, 1, 'claimed', 'west/tern@seat2', '', 450),
            (8, 1, 'released', 'controller:west', '', 500),
            (9, 1, 'closed', 'controller:west', 'dropped', 600);
         INSERT INTO notes (id, ticket, author, body, at) VALUES
            (9, 1, 'controller:west', 'postscript', 700);",
    )
    .expect("insert logs and trailing note");

    let dst = target_db();
    copy(&dst, &src, &PlaceMap::identity_for_legacy(&src)).expect("copy formatted history");

    let ticket = require_ticket(&dst, 1).expect("read ticket 1").ticket;
    let view = build_ticket_view(&dst, ticket).expect("build ticket view");
    let updates: Vec<(String, TicketState, String, Option<CloseReason>)> = view
        .updates
        .into_iter()
        .map(|u| (u.text, u.state, u.author, u.closed_as))
        .collect();
    assert_eq!(
        updates,
        vec![
            ("".into(), TicketState::New, "controller:west".into(), None),
            (
                "".into(),
                TicketState::Ready,
                "controller:west".into(),
                None
            ),
            (
                "given to west/fern@seat1: try this".into(),
                TicketState::Ready,
                "controller:west".into(),
                None,
            ),
            (
                "".into(),
                TicketState::Claimed,
                "west/fern@seat1".into(),
                None
            ),
            (
                "sent back to west/tern@seat2".into(),
                TicketState::Claimed,
                "controller:west".into(),
                None,
            ),
            (
                "let go: released; branch work/fern".into(),
                TicketState::Ready,
                "west/fern@seat1".into(),
                None,
            ),
            (
                "".into(),
                TicketState::Claimed,
                "west/tern@seat2".into(),
                None
            ),
            (
                "released".into(),
                TicketState::Ready,
                "controller:west".into(),
                None,
            ),
            (
                "".into(),
                TicketState::Closed,
                "controller:west".into(),
                Some(CloseReason::Dropped),
            ),
            (
                "postscript".into(),
                TicketState::Closed,
                "controller:west".into(),
                None,
            ),
        ]
    );

    let negative_cases: &[(&str, &str, &str)] = &[
        (
            "unknown log kind",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'new', 'c', 1, 1); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1), (1, 'retired', 'c', '', 2);",
            "invalid log #2 on ticket #1: unsupported kind",
        ),
        (
            "unknown close reason in log",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, closedAs, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'closed', 'c', 'dropped', 1, 2); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1), (1, 'closed', 'c', 'archived', 2);",
            "invalid log #2 on ticket #1: unsupported close reason",
        ),
        (
            "unknown close reason on snapshot",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, closedAs, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'closed', 'c', 'archived', 1, 2); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1);",
            "invalid ticket #1: unsupported close reason",
        ),
        (
            "closed snapshot missing close reason",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'closed', 'c', 1, 2); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1);",
            "invalid ticket #1: closed ticket missing close reason",
        ),
        (
            "open snapshot with close reason",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, closedAs, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'ready', 'c', 'dropped', 1, 2); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1);",
            "invalid ticket #1: open ticket has close reason",
        ),
        (
            "missing initial filed log",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'ready', 'c', 1, 2); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'promoted', 'c', '', 2);",
            "invalid ticket #1: must have one initial filed log entry",
        ),
        (
            "duplicate filed log",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'new', 'c', 1, 2); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1), (1, 'filed', 'c', '', 2);",
            "invalid ticket #1: must have one initial filed log entry",
        ),
        (
            "unsupported snapshot state blocked",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'blocked', 'c', 1, 1); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1);",
            "invalid ticket #1: unsupported state",
        ),
        (
            "invalid noted flag",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, noted, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'new', 'c', 2, 1, 1); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1);",
            "invalid ticket #1: invalid noted flag",
        ),
        (
            "empty required place field",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated) VALUES (1, ' ', 'R', 'T', 'B', 'new', 'c', 1, 1); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1);",
            "invalid ticket #1: required text field is empty",
        ),
        (
            "empty holder string",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, holder, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'done', 'c', '', 1, 1); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1);",
            "invalid ticket #1: empty holder",
        ),
        (
            "zero ticket id",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated) VALUES (0, 'r', 'R', 'T', 'B', 'new', 'c', 1, 1); INSERT INTO log (ticket, kind, author, text, at) VALUES (0, 'filed', 'c', '', 1);",
            "invalid ticket id 0: no safe id or next-id headroom",
        ),
        (
            "holder on new ticket",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, holder, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'new', 'c', 'west/fern@seat1', 1, 1); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1);",
            "invalid ticket #1: new ticket cannot have a holder",
        ),
        (
            "holder on ready ticket",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, holder, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'ready', 'c', 'west/fern@seat1', 1, 2); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1), (1, 'promoted', 'c', '', 2);",
            "invalid ticket #1: ready ticket cannot have a holder",
        ),
        (
            "replay state mismatch for ready ticket",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'ready', 'c', 1, 2); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1);",
            "invalid ticket #1: history ends new but ticket is ready",
        ),
        (
            "replay state mismatch for done ticket",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, holder, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'done', 'c', 'west/fern@seat1', 1, 3); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1), (1, 'promoted', 'c', '', 2), (1, 'claimed', 'west/fern@seat1', '', 3);",
            "invalid ticket #1: history ends claimed but ticket is done",
        ),
        (
            "replay state mismatch for closed ticket",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, closedAs, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'closed', 'c', 'dropped', 1, 2); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1);",
            "invalid ticket #1: history ends new but ticket is closed",
        ),
        (
            "replay close reason mismatch",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, closedAs, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'closed', 'c', 'dropped', 1, 2); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1), (1, 'closed', 'c', 'merged', 2);",
            "invalid ticket #1: history ends closed (merged) but ticket is closed (dropped)",
        ),
        (
            "given recipient missing space prefix",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'ready', 'c', 1, 3); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1), (1, 'promoted', 'c', '', 2), (1, 'given', 'fern@seat1', 'hi', 3);",
            "invalid log #3 on ticket #1: given recipient missing space prefix",
        ),
        (
            "sent back recipient missing space prefix",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'ready', 'c', 1, 3); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1), (1, 'promoted', 'c', '', 2), (1, 'sent back', '/tern@seat2', '', 3);",
            "invalid log #3 on ticket #1: sent back recipient missing space prefix",
        ),
        (
            "given recipient blank space prefix",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated) VALUES (1, 'r', 'R', 'T', 'B', 'ready', 'c', 1, 3); INSERT INTO log (ticket, kind, author, text, at) VALUES (1, 'filed', 'c', '', 1), (1, 'promoted', 'c', '', 2), (1, 'given', ' /fern@seat1', '', 3);",
            "invalid log #3 on ticket #1: given recipient missing space prefix",
        ),
    ];
    for (name, sql, expected) in negative_cases {
        let bad = legacy_db();
        bad.execute_batch(sql).expect(name);
        let dst = target_db();
        let err = copy(&dst, &bad, &PlaceMap::identity_for_legacy(&bad)).expect_err(name);
        assert!(
            err.contains(expected),
            "{name}: expected {expected:?}, got {err:?}"
        );
        assert!(
            !err.contains("retired")
                && !err.contains("archived")
                && !err.contains("fern@seat1")
                && !err.contains("tern@seat2"),
            "{name}: {err}"
        );
    }

    let max_id_bad = legacy_db();
    max_id_bad
        .execute(
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated) VALUES (?1, 'r', 'R', 'T', 'B', 'new', 'c', 1, 1)",
            params![MAX_IMPORT_ID],
        )
        .expect("insert max id");
    max_id_bad
        .execute(
            "INSERT INTO log (ticket, kind, author, text, at) VALUES (?1, 'filed', 'c', '', 1)",
            params![MAX_IMPORT_ID],
        )
        .expect("insert log");
    let dst = target_db();
    let err = copy(
        &dst,
        &max_id_bad,
        &PlaceMap::identity_for_legacy(&max_id_bad),
    )
    .expect_err("max import id");
    assert!(
        err.contains("no safe id or next-id headroom"),
        "max import id: {err}"
    );
}

#[test]
fn copy_preserves_nonempty_legacy_payloads_and_clears_closed_holder() {
    let src = legacy_db();
    src.execute(
        "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, holder, claimedAt, closedAs, created, updated)
         VALUES (1, 'repo-west', 'West', 'A', 'Body', 'closed', 'controller:west', 'west/fern@seat1', 300, 'merged', 100, 500)",
        [],
    )
    .expect("insert closed ticket with holder");
    src.execute_batch(
        "INSERT INTO log (id, ticket, kind, author, text, at) VALUES
            (1, 1, 'filed', 'controller:west', 'filed payload', 100),
            (2, 1, 'promoted', 'controller:west', 'promoted payload', 200),
            (3, 1, 'claimed', 'west/fern@seat1', 'claimed payload', 300),
            (4, 1, 'done', 'west/fern@seat1', 'done payload', 400),
            (5, 1, 'closed', 'controller:west', 'merged', 500);",
    )
    .expect("insert logs with nonempty payloads");

    let dst = target_db();
    copy(&dst, &src, &PlaceMap::identity_for_legacy(&src))
        .expect("copy closed ticket with payloads");

    let ticket = require_ticket(&dst, 1).expect("read ticket 1").ticket;
    assert_eq!(ticket.holder, None);
    assert_eq!(ticket.claimed_at, None);
    let view = build_ticket_view(&dst, ticket).expect("build ticket view");
    let updates: Vec<(String, TicketState, String, Option<CloseReason>)> = view
        .updates
        .into_iter()
        .map(|u| (u.text, u.state, u.author, u.closed_as))
        .collect();
    assert_eq!(
        updates,
        vec![
            (
                "filed payload".into(),
                TicketState::New,
                "controller:west".into(),
                None,
            ),
            (
                "promoted payload".into(),
                TicketState::Ready,
                "controller:west".into(),
                None,
            ),
            (
                "claimed payload".into(),
                TicketState::Claimed,
                "west/fern@seat1".into(),
                None,
            ),
            (
                "done payload".into(),
                TicketState::Done,
                "west/fern@seat1".into(),
                None,
            ),
            (
                "".into(),
                TicketState::Closed,
                "controller:west".into(),
                Some(CloseReason::Merged),
            ),
        ]
    );
}

#[test]
fn copy_allows_done_ticket_without_holder() {
    let src = legacy_db();
    src.execute(
        "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated)
         VALUES (1, 'repo-west', 'West', 'Done unheld', 'Body', 'done', 'controller:west', 100, 400)",
        [],
    )
    .expect("insert done ticket without holder");
    src.execute_batch(
        "INSERT INTO log (id, ticket, kind, author, text, at) VALUES
            (1, 1, 'filed', 'controller:west', '', 100),
            (2, 1, 'promoted', 'controller:west', '', 200),
            (3, 1, 'claimed', 'west/fern@seat1', '', 300),
            (4, 1, 'done', 'west/fern@seat1', '', 400);",
    )
    .expect("insert logs");

    let dst = target_db();
    copy(&dst, &src, &PlaceMap::identity_for_legacy(&src))
        .expect("copy done ticket without holder");

    let ticket = require_ticket(&dst, 1).expect("read ticket 1").ticket;
    assert_eq!(ticket.state, TicketState::Done);
}

#[test]
fn copy_preserves_valid_relations_and_rejects_invalid_relations() {
    let src = legacy_db();
    seed_basic_ticket(&src, 2, "repo-west", "ready");
    seed_basic_ticket(&src, 4, "repo-west", "ready");
    seed_basic_ticket(&src, 9, "repo-west", "ready");
    seed_basic_ticket(&src, 10, "folder:/sample/east", "new");
    src.execute("UPDATE tickets SET parent = 4 WHERE id IN (2, 9)", [])
        .expect("set parents");
    src.execute_batch(
        "INSERT INTO labels (name, colour) VALUES ('bug', 'red'), ('spare', 'cyan');
         INSERT INTO tagged (ticket, label) VALUES (9, 'bug');
         INSERT INTO waits (ticket, waitsFor) VALUES (9, 10), (10, 9);",
    )
    .expect("seed relations");

    let dst = target_db();
    copy(&dst, &src, &PlaceMap::identity_for_legacy(&src)).expect("copy valid relations");

    assert_eq!(
        query_all(
            &dst,
            "SELECT id, parent FROM tickets WHERE id IN (2, 9) ORDER BY id ASC",
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?))
        ),
        vec![(2, Some(4)), (9, Some(4))]
    );
    assert_eq!(
        query_all(
            &dst,
            "SELECT name, colour FROM labels ORDER BY name ASC",
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        ),
        vec![
            ("bug".into(), "red".into()),
            ("spare".into(), "cyan".into())
        ]
    );
    assert_eq!(
        query_all(
            &dst,
            "SELECT ticket_id, label FROM ticket_labels ORDER BY ticket_id, label",
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        ),
        vec![(9, "bug".into())]
    );
    assert_eq!(
        query_all(
            &dst,
            "SELECT ticket_id, waits_for FROM ticket_waits ORDER BY ticket_id, waits_for",
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
        ),
        vec![(9, 10), (10, 9)]
    );

    let invalid_cases: &[(&str, &str, &str)] = &[
        (
            "missing parent",
            "UPDATE tickets SET parent = 99 WHERE id = 9;",
            "invalid ticket #9: missing parent #99",
        ),
        (
            "self parent",
            "UPDATE tickets SET parent = 9 WHERE id = 9;",
            "invalid ticket #9: cannot be its own parent",
        ),
        (
            "parent in another place",
            "UPDATE tickets SET parent = 10 WHERE id = 9;",
            "invalid ticket #9: parent #10 is in another place",
        ),
        (
            "parent chain",
            "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, parent, created, updated) VALUES (12, 'repo-west', 'West', 'C', 'B', 'new', 'c', 9, 1, 1); INSERT INTO log (ticket, kind, author, text, at) VALUES (12, 'filed', 'c', '', 1); UPDATE tickets SET parent = 4 WHERE id = 9;",
            "invalid ticket #12: parent #9 is itself under a parent",
        ),
        (
            "open child of closed parent",
            "UPDATE tickets SET state = 'closed', closedAs = 'completed' WHERE id = 4; INSERT INTO log (ticket, kind, author, text, at) VALUES (4, 'closed', 'controller:west', 'completed', 102); UPDATE tickets SET parent = 4 WHERE id = 9;",
            "invalid ticket #9: open child of closed parent #4",
        ),
        (
            "missing palette name",
            "INSERT INTO tagged (ticket, label) VALUES (9, 'ghost');",
            "invalid ticket label on ticket #9: label missing from palette",
        ),
        (
            "missing ticket in tagged",
            "INSERT INTO labels (name, colour) VALUES ('bug', 'red'); INSERT INTO tagged (ticket, label) VALUES (99, 'bug');",
            "invalid ticket label: references missing ticket #99",
        ),
        (
            "invalid label name",
            "INSERT INTO labels (name, colour) VALUES ('bad label', 'red');",
            "invalid label row #1: unsupported label name",
        ),
        (
            "unsupported label colour",
            "INSERT INTO labels (name, colour) VALUES ('bug', 'orange');",
            "invalid label row #1: unsupported colour",
        ),
        (
            "self wait",
            "INSERT INTO waits (ticket, waitsFor) VALUES (9, 9);",
            "invalid wait: ticket #9 waits for itself",
        ),
        (
            "missing wait target",
            "INSERT INTO waits (ticket, waitsFor) VALUES (9, 99);",
            "invalid wait on ticket #9: references missing ticket #99",
        ),
        (
            "missing wait source",
            "INSERT INTO waits (ticket, waitsFor) VALUES (99, 9);",
            "invalid wait: references missing ticket #99",
        ),
        (
            "orphaned log",
            "INSERT INTO log (ticket, kind, author, text, at) VALUES (99, 'filed', 'c', '', 1);",
            "invalid log #6: references missing ticket #99",
        ),
        (
            "orphaned note",
            "INSERT INTO notes (ticket, author, body, at) VALUES (99, 'c', 'hi', 1);",
            "invalid note #1: references missing ticket #99",
        ),
    ];
    for (name, sql, expected) in invalid_cases {
        let bad = legacy_db();
        seed_basic_ticket(&bad, 4, "repo-west", "ready");
        seed_basic_ticket(&bad, 9, "repo-west", "ready");
        seed_basic_ticket(&bad, 10, "folder:/sample/east", "new");
        bad.execute_batch(sql).expect(name);
        let dst = target_db();
        let err = copy(&dst, &bad, &PlaceMap::identity_for_legacy(&bad)).expect_err(name);
        assert!(
            err.contains(expected),
            "{name}: expected {expected:?}, got {err:?}"
        );
    }
}

#[test]
fn copy_records_exact_update_kinds_and_keeps_filed_before_same_ms_notes() {
    let src = legacy_db();
    src.execute_batch(
        "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, closedAs, created, updated)
         VALUES (7, 'repo-west', 'West', 'Kinds', 'Body', 'closed', 'controller:west', 'completed', 100, 210);
         INSERT INTO log (id, ticket, kind, author, text, at) VALUES
           (1,  7, 'filed',     'controller:west', '', 100),
           (2,  7, 'promoted',  'controller:west', '', 110),
           (3,  7, 'given',     'west/f1@t1', 'start', 115),
           (4,  7, 'claimed',   'west/f1@t1', '', 120),
           (5,  7, 'claimed',   'west/f2@t2', '', 130),
           (6,  7, 'let go',    'west/f2@t2', 'handoff', 140),
           (7,  7, 'claimed',   'west/f1@t1', '', 150),
           (8,  7, 'released',  'controller:west', 'session ended', 160),
           (9,  7, 'claimed',   'west/f1@t1', '', 170),
           (10, 7, 'released',  'controller:west', 'its tower''s workspace is gone: flight f1 was closed', 180),
           (11, 7, 'claimed',   'west/f1@t1', '', 185),
           (12, 7, 'done',      'west/f1@t1', '', 190),
           (13, 7, 'sent back', 'west/f1@t1', 'rework', 195),
           (14, 7, 'released',  'controller:west', 'reopen', 200),
           (15, 7, 'closed',    'controller:west', 'completed', 210);
         INSERT INTO notes (id, ticket, author, body, at) VALUES
           (1, 7, 'controller:west', 'same-ms note', 100);",
    )
    .expect("seed legacy history");

    let dst = target_db();
    copy(&dst, &src, &PlaceMap::identity_for_legacy(&src)).expect("copy");

    let rows = query_all(
        &dst,
        "SELECT kind, text FROM ticket_updates WHERE ticket_id = 7 ORDER BY id ASC",
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
    );
    assert_eq!(
        rows,
        vec![
            ("filed".into(), "".into()),
            ("note".into(), "same-ms note".into()),
            ("promote".into(), "".into()),
            ("note".into(), "given to west/f1@t1: start".into()),
            ("claim".into(), "".into()),
            ("takeover".into(), "".into()),
            ("release".into(), "let go: handoff".into()),
            ("claim".into(), "".into()),
            (
                "release_session_end".into(),
                "released: session ended".into()
            ),
            ("claim".into(), "".into()),
            (
                "release_workspace_gone".into(),
                "released: its tower's workspace is gone: flight f1 was closed".into(),
            ),
            ("claim".into(), "".into()),
            ("done".into(), "".into()),
            ("note".into(), "sent back to west/f1@t1: rework".into()),
            ("return".into(), "released: reopen".into()),
            ("close".into(), "".into()),
        ]
    );
}
