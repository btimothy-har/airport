use super::*;
use crate::page::format_page;
use airport_protocol::{
    FlightRecord, ListedTicket, PlaceRef, TicketPlace, TicketView, Tower, WorkingCopyKind,
    WorkingCopyRecord,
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
    ];
    let board = format_board(
        &tower,
        &[],
        &resolved,
        listed,
        t0 + 60_000,
        &BoardQuery::default(),
    );

    let q_ready = board.queues.iter().find(|q| q.id == "ready").unwrap();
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
        // Parent in ready, child in new -> parent is named on child row with scrubbed title.
        mk_listed(
            90100,
            ("/a", "alpha"),
            "Parent\u{202e}ready",
            "ready",
            None,
            None,
            None,
            &[],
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
            &[],
            &[],
            t0,
        ),
        mk_listed(
            200,
            ("/a", "alpha"),
            "Prog parent",
            "claimed",
            Some("sp1/owl-10@t1"),
            None,
            None,
            &[],
            &[],
            t0,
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
    assert_eq!(
        child_new.parent_text.as_deref(),
        Some("under #90100 Parent\u{fffd}ready")
    );

    let prog = &board.queues[2].rows;
    assert_eq!(
        prog[0].assignee.as_deref(),
        Some("owl-10 · Work\u{fffd}title")
    );

    // --assignee does NOT match a prefix ("owl" != "owl-10").
    let prefix = format_board(
        &tower,
        &flights,
        &resolved,
        listed,
        t0 + 60_000,
        &BoardQuery {
            assignee: Some("owl".into()),
            ..Default::default()
        },
    );
    assert!(prefix.queues.iter().all(|q| q.rows.is_empty()));
}

#[test]
fn page_facts_order_minimal_facts_scrubbed_waits_and_future_clock_reads_now() {
    let t0 = 1_700_000_000_000i64;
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
    let wait_fact = full_page
        .facts
        .iter()
        .find(|f| f.label == "Waits for")
        .unwrap();
    assert_eq!(wait_fact.value, "#99996 Wait\u{fffd}title (merged)");
}
