use super::*;
use crate::scratchpad::store::MAX_IMPORT_ID;
use crate::store::initialize_import_schema;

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
    let closed_as = (state == "closed").then_some("completed");
    src.execute(
        "INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, closedAs, created, updated)
         VALUES (?1, ?2, 'Place', 'Title', 'Body', ?3, 'controller:west', ?4, 100, 100)",
        params![id, place, state, closed_as],
    )
    .expect("insert ticket");
    src.execute(
        "INSERT INTO log (ticket, kind, author, text, at) VALUES (?1, 'filed', 'controller:west', '', 100)",
        params![id],
    )
    .expect("insert filed log");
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
    copy(&dst, &src).expect("copy ticket 9");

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
            Some("west/fern@seat1".into()),
            Some(ARCHIVED_HOLDER_FLIGHT.into()),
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
        ("filed", "new", "controller:west", 100),
        ("first", "new", "controller:west", 130),
        ("second", "new", "controller:west", 130),
        ("promoted", "ready", "controller:west", 130),
        ("claimed", "claimed", "west/fern@seat1", 120),
        ("report", "claimed", "west/fern@seat1", 140),
        ("done", "done", "west/fern@seat1", 140),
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
            (2, 1, 'given', 'west/fern@seat1', 'try this', 200),
            (3, 1, 'sent back', 'west/tern@seat2', '', 300),
            (4, 1, 'let go', 'west/fern@seat1', 'released; branch work/fern', 400),
            (5, 1, 'released', 'controller:west', '', 500),
            (6, 1, 'closed', 'controller:west', 'dropped', 600);
         INSERT INTO notes (id, ticket, author, body, at) VALUES
            (9, 1, 'controller:west', 'postscript', 700);",
    )
    .expect("insert logs and trailing note");

    let dst = target_db();
    copy(&dst, &src).expect("copy formatted history");

    let updates = query_all(
        &dst,
        "SELECT text, state, author, closed_as FROM ticket_updates WHERE ticket_id = 1 ORDER BY id ASC",
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        },
    );
    assert_eq!(
        updates,
        vec![
            ("filed".into(), "new".into(), "controller:west".into(), None),
            (
                "given to west/fern@seat1: try this".into(),
                "new".into(),
                "west/fern@seat1".into(),
                None
            ),
            (
                "sent back to west/tern@seat2".into(),
                "new".into(),
                "west/tern@seat2".into(),
                None
            ),
            (
                "let go: released; branch work/fern".into(),
                "ready".into(),
                "west/fern@seat1".into(),
                None
            ),
            (
                "released".into(),
                "ready".into(),
                "controller:west".into(),
                None
            ),
            (
                "closed: dropped".into(),
                "closed".into(),
                "controller:west".into(),
                Some("dropped".into())
            ),
            (
                "postscript".into(),
                "closed".into(),
                "controller:west".into(),
                None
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
    ];
    for (name, sql, expected) in negative_cases {
        let bad = legacy_db();
        bad.execute_batch(sql).expect(name);
        let dst = target_db();
        let err = copy(&dst, &bad).expect_err(name);
        assert!(
            err.contains(expected),
            "{name}: expected {expected:?}, got {err:?}"
        );
        assert!(
            !err.contains("retired") && !err.contains("archived"),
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
    let err = copy(&dst, &max_id_bad).expect_err("max import id");
    assert!(
        err.contains("no safe id or next-id headroom"),
        "max import id: {err}"
    );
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
    copy(&dst, &src).expect("copy valid relations");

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
            "UPDATE tickets SET state = 'closed', closedAs = 'completed' WHERE id = 4; UPDATE tickets SET parent = 4 WHERE id = 9;",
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
            "invalid log #4: references missing ticket #99",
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
        let err = copy(&dst, &bad).expect_err(name);
        assert!(
            err.contains(expected),
            "{name}: expected {expected:?}, got {err:?}"
        );
    }
}
