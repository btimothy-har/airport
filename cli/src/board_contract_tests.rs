use super::*;
use crate::page::format_page;
use crate::ticket_format::{ago, state_badge};
use airport_protocol::{
    CloseReason, FlightRecord, ListedTicket, PlaceRef, TicketPlace, TicketState, TicketView, Tower,
    WorkingCopyKind, WorkingCopyRecord,
};

fn mk_tower(id: &str, place_key: &str, label: &str) -> Tower {
    Tower {
        id: id.into(),
        place_key: place_key.into(),
        place_path: place_key.into(),
        repo_label: Some(label.into()),
        controller_terminal_key: None,
        taken_from: None,
        reports_enabled: false,
        created_at: 0,
        label: None,
        folder: None,
        space_folder: None,
        repo: None,
        controller: None,
    }
}

fn mk_flight(id: &str, term: &str, title: &str) -> FlightRecord {
    FlightRecord {
        id: id.into(),
        title: title.into(),
        charter: "C".into(),
        repo: PlaceRef {
            key: "/a".into(),
            label: "alpha".into(),
            main: "/a".into(),
            folder: None,
        },
        terminal: term.into(),
        launched: 1_000,
        effort: None,
        copy: WorkingCopyRecord {
            kind: WorkingCopyKind::Full,
            path: "/wt".into(),
            branch: "b".into(),
            base: "main".into(),
            subfolder: None,
            custom: None,
        },
    }
}

#[allow(clippy::too_many_arguments)]
fn mk_listed(
    id: i64,
    place: (&str, &str),
    title: &str,
    state: &str,
    holder: Option<&str>,
    parent: Option<i64>,
    closed_as: Option<&str>,
    labels: &[(&str, &str)],
    waits: &[i64],
    at: i64,
) -> ListedTicket {
    let lbls: Vec<_> = labels
        .iter()
        .map(|(n, c)| serde_json::json!({"name": n, "colour": c}))
        .collect();
    serde_json::from_value(serde_json::json!({
        "ticket": {
            "id": id,
            "place_key": place.0,
            "place_label": place.1,
            "title": title,
            "body": "",
            "state": state,
            "rank": null,
            "filed_by": "controller:sp1",
            "holder": holder,
            "assigned_to": null,
            "claimed_at": null,
            "branch": null,
            "pull": null,
            "closed_as": closed_as,
            "parent": parent,
            "created_at": at,
            "updated_at": at
        },
        "latest_update": null,
        "done_by": null,
        "under": null,
        "open_waits_for": waits,
        "labels": lbls
    }))
    .unwrap()
}

#[test]
fn board_queues_contract_names_in_columns_empty_about_and_per_place_ready_numbering() {
    let t0 = 1_700_000_000_000i64;
    let tower = mk_tower("sp1", "/a", "alpha");
    let places = [
        TicketPlace {
            key: "/a".into(),
            label: "alpha".into(),
        },
        TicketPlace {
            key: "/b".into(),
            label: "beta".into(),
        },
    ];
    let resolved = resolve_scope(
        &places[..1],
        &places,
        &BoardQuery {
            scope: Some("all".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let listed = vec![
        mk_listed(
            10,
            ("/a", "alpha"),
            "New first",
            "new",
            None,
            None,
            None,
            &[],
            &[],
            t0,
        ),
        mk_listed(
            11,
            ("/a", "alpha"),
            "New second",
            "new",
            None,
            None,
            None,
            &[],
            &[],
            t0,
        ),
        mk_listed(
            20,
            ("/a", "alpha"),
            "Ready A1",
            "ready",
            None,
            None,
            None,
            &[],
            &[],
            t0,
        ),
        mk_listed(
            21,
            ("/b", "beta"),
            "Ready B1",
            "ready",
            None,
            None,
            None,
            &[],
            &[],
            t0,
        ),
        mk_listed(
            22,
            ("/a", "alpha"),
            "Ready A2",
            "ready",
            None,
            None,
            None,
            &[],
            &[],
            t0,
        ),
        mk_listed(
            30,
            ("/a", "alpha"),
            "Claimed",
            "claimed",
            Some("sp1/owl-10@t1"),
            None,
            None,
            &[],
            &[],
            t0,
        ),
        mk_listed(
            40,
            ("/a", "alpha"),
            "Done",
            "done",
            None,
            None,
            None,
            &[],
            &[],
            t0,
        ),
        mk_listed(
            50,
            ("/a", "alpha"),
            "Closed",
            "closed",
            None,
            None,
            Some("merged"),
            &[],
            &[],
            t0,
        ),
    ];
    let board = format_board(
        &tower,
        &[],
        &resolved,
        listed,
        t0 + 60_000,
        &BoardQuery::default(),
    );

    let ids: Vec<&str> = board.queues.iter().map(|q| q.id).collect();
    let names: Vec<&str> = board.queues.iter().map(|q| q.name).collect();
    let in_cols: Vec<bool> = board.queues.iter().map(|q| q.in_columns).collect();
    let empties: Vec<&str> = board.queues.iter().map(|q| q.empty).collect();
    assert_eq!(ids, vec!["new", "ready", "progress", "done", "closed"]);
    assert_eq!(names, vec!["New", "Ready", "In progress", "Done", "Closed"]);
    assert_eq!(in_cols, vec![false, true, true, true, false]);
    assert_eq!(
        empties,
        vec![
            "No new tickets.",
            "No ready tickets.",
            "Nothing in progress.",
            "No done tickets.",
            "Nothing closed.",
        ]
    );
    assert!(board.queues.iter().all(|q| !q.about.is_empty()));

    // New queue preserves server order; only ready queue has positionText (numbered per place).
    let q_new = &board.queues[0];
    assert_eq!(
        q_new.rows.iter().map(|r| r.id).collect::<Vec<_>>(),
        vec![10, 11]
    );
    let q_ready = &board.queues[1];
    let pos: Vec<(i64, Option<&str>)> = q_ready
        .rows
        .iter()
        .map(|r| (r.id, r.position_text.as_deref()))
        .collect();
    assert_eq!(
        pos,
        vec![
            (20, Some("#1 in queue")),
            (21, Some("#1 in queue")),
            (22, Some("#2 in queue")),
        ]
    );
    for q in [
        &board.queues[0],
        &board.queues[2],
        &board.queues[3],
        &board.queues[4],
    ] {
        assert!(q.rows.iter().all(|r| r.position_text.is_none()));
    }

    // Every state badge has a non-empty about text.
    for (st, closed) in [
        (TicketState::New, None),
        (TicketState::Ready, None),
        (TicketState::Claimed, None),
        (TicketState::Blocked, None),
        (TicketState::Done, None),
        (TicketState::Closed, Some(CloseReason::Merged)),
        (TicketState::Closed, Some(CloseReason::Dropped)),
        (TicketState::Closed, Some(CloseReason::Completed)),
    ] {
        assert!(!state_badge(st, closed).about.is_empty());
    }
}

#[test]
fn board_nesting_hidden_parent_and_scrubbed_flight_title_and_choices_and_filters() {
    let t0 = 1_700_000_000_000i64;
    let tower = mk_tower("sp1", "/a", "alpha");
    let places = [TicketPlace {
        key: "/a".into(),
        label: "alpha".into(),
    }];
    let resolved = resolve_scope(&places, &places, &BoardQuery::default()).unwrap();
    let flights = vec![mk_flight("owl-10", "t1", "Work\u{202e}title")];
    let listed = vec![
        // Parent in ready, child in new -> parent is hidden from new queue so child stays depth 0 with parent named.
        mk_listed(
            90100,
            ("/a", "alpha"),
            "Parent\u{202e}ready",
            "ready",
            None,
            None,
            None,
            &[("bug", "red")],
            &[],
            t0,
        ),
        mk_listed(
            90101,
            ("/a", "alpha"),
            "Child in new",
            "new",
            None,
            Some(90100),
            None,
            &[("idea", "cyan")],
            &[90100],
            t0,
        ),
        // Nesting inside progress and closed queues sets depth 1 under visible parent.
        mk_listed(
            200,
            ("/a", "alpha"),
            "Prog parent",
            "claimed",
            Some("sp1/owl-10@t1"),
            None,
            None,
            &[("server", "yellow")],
            &[],
            t0,
        ),
        mk_listed(
            201,
            ("/a", "alpha"),
            "Prog child",
            "blocked",
            Some("sp1/owl-10@t1"),
            Some(200),
            None,
            &[],
            &[],
            t0,
        ),
        mk_listed(
            300,
            ("/a", "alpha"),
            "Closed parent",
            "closed",
            None,
            None,
            Some("merged"),
            &[],
            &[],
            t0 + 2_000,
        ),
        mk_listed(
            301,
            ("/a", "alpha"),
            "Closed child",
            "closed",
            None,
            Some(300),
            Some("completed"),
            &[],
            &[],
            t0 + 1_000,
        ),
    ];

    let board = format_board(
        &tower,
        &flights,
        &resolved,
        listed.clone(),
        t0 + 60_000,
        &BoardQuery::default(),
    );
    let child_new = &board.queues[0].rows[0];
    assert_eq!(child_new.id, 90101);
    assert_eq!(child_new.depth, 0);
    assert_eq!(
        child_new.parent_text.as_deref(),
        Some("under #90100 Parent\u{fffd}ready")
    );

    // Progress queue nesting + scrubbed flight title.
    let prog = &board.queues[2].rows;
    assert_eq!(
        prog.iter().map(|r| (r.id, r.depth)).collect::<Vec<_>>(),
        vec![(200, 0), (201, 1)]
    );
    assert_eq!(
        prog[0].assignee.as_deref(),
        Some("owl-10 · Work\u{fffd}title")
    );

    // Closed queue nesting.
    let closed = &board.queues[4].rows;
    assert_eq!(
        closed.iter().map(|r| (r.id, r.depth)).collect::<Vec<_>>(),
        vec![(300, 0), (301, 1)]
    );

    let filter_choices = |id: &str| -> Vec<&str> {
        board
            .filters
            .iter()
            .find(|f| f.id == id)
            .unwrap()
            .choices
            .iter()
            .map(|c| c.id.as_str())
            .collect()
    };
    assert_eq!(filter_choices("label"), vec!["", "bug", "idea", "server"]);
    assert_eq!(filter_choices("assignee"), vec!["", "-", "owl-10"]);
    // --assignee does NOT match a prefix ("owl" != "owl-10").
    let prefix = format_board(
        &tower,
        &flights,
        &resolved,
        listed.clone(),
        t0 + 60_000,
        &BoardQuery {
            assignee: Some("owl".into()),
            ..Default::default()
        },
    );
    assert!(prefix.queues.iter().all(|q| q.rows.is_empty()));

    // Blank / whitespace-only --find is no filter.
    let blank_find = format_board(
        &tower,
        &flights,
        &resolved,
        listed,
        t0 + 60_000,
        &BoardQuery {
            find: Some("   ".into()),
            ..Default::default()
        },
    );
    let total_rows: usize = blank_find.queues.iter().map(|q| q.rows.len()).sum();
    assert_eq!(total_rows, 6);
}

#[test]
fn page_facts_order_minimal_facts_scrubbed_waits_and_future_clock_reads_now() {
    let t0 = 1_700_000_000_000i64;
    // Future timestamp ahead of clock reads "now".
    assert_eq!(ago(t0 + 60_000, t0), "now");

    // 1. Minimal freshly-filed ticket has only Filed by, Filed, Last entry.
    let minimal: TicketView = serde_json::from_value(serde_json::json!({
        "ticket": {
            "id": 99999, "place_key": "/a", "place_label": "alpha",
            "title": "Bare ticket", "body": "", "state": "new",
            "rank": null, "filed_by": "controller:sp1", "holder": null,
            "assigned_to": null, "claimed_at": null, "branch": null,
            "pull": null, "closed_as": null, "parent": null,
            "created_at": t0, "updated_at": t0
        },
        "updates": [],
        "notes": [],
        "labels": [],
        "waits_for": [],
        "children": [],
        "parent_ref": null
    }))
    .unwrap();
    let min_page = format_page(&minimal, &[], Some("sp1"), t0 + 10_000, &[]);
    let min_labels: Vec<&str> = min_page.facts.iter().map(|f| f.label).collect();
    assert_eq!(min_labels, vec!["Filed by", "Filed", "Last entry"]);

    // 2. Full ticket asserts exact fact order and scrubbed waited-ticket title.
    let full: TicketView = serde_json::from_value(serde_json::json!({
        "ticket": {
            "id": 99998, "place_key": "/a", "place_label": "alpha",
            "title": "Full ticket", "body": "Details", "state": "closed",
            "rank": null, "filed_by": "controller:sp1", "holder": "sp1/owl-10@t1",
            "assigned_to": null, "claimed_at": t0, "branch": "feat/x",
            "pull": "https://github.com/org/repo/pull/42", "closed_as": "merged", "parent": 99997,
            "created_at": t0, "updated_at": t0 + 10_000
        },
        "updates": [],
        "notes": [],
        "labels": [{"name": "bug", "colour": "red"}],
        "waits_for": [{"id": 99996, "title": "Wait\u{202e}title", "state": "closed", "closed_as": "merged"}],
        "children": [],
        "parent_ref": {"id": 99997, "title": "Parent", "state": "ready", "closed_as": null}
    }))
    .unwrap();
    let full_page = format_page(&full, &[], Some("sp1"), t0 + 20_000, &[]);
    let full_labels: Vec<&str> = full_page.facts.iter().map(|f| f.label).collect();
    assert_eq!(
        full_labels,
        vec![
            "Held by",
            "Branch",
            "Pull request",
            "Under",
            "Waits for",
            "Filed by",
            "Filed",
            "Last entry",
            "Closed as",
        ]
    );
    let wait_fact = full_page
        .facts
        .iter()
        .find(|f| f.label == "Waits for")
        .unwrap();
    assert_eq!(wait_fact.value, "#99996 Wait\u{fffd}title (merged)");
    assert!(!full_page.badge.about.is_empty());
}
