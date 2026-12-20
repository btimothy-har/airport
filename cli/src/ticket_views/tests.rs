use super::*;
use airport_protocol::{
    LabelColour, LabelName, Ticket, TicketUnderCount, TicketUpdate, TicketUpdateKind,
};

#[rustfmt::skip]
fn ticket(id: i64, state: TicketState, title: &str) -> Ticket {
    Ticket {
        id, place_key: "/repos/alpha".into(), place_label: "alpha".into(), title: title.into(),
        body: "body".into(), state, rank: None, filed_by: "controller:sp1".into(), holder: None,
        assigned_to: None, claimed_at: None, branch: None, pull: None, closed_as: None,
        parent: None, created_at: 1000, updated_at: 1000,
    }
}

#[rustfmt::skip]
fn update(id: i64, state: TicketState, kind: TicketUpdateKind, author: &str, text: &str, at: i64) -> TicketUpdate {
    TicketUpdate {
        id, ticket_id: 1, state, kind, author: author.into(), text: text.into(),
        branch: None, pull: None, closed_as: None, at,
    }
}

fn listed(
    t: Ticket,
    labels: &[&str],
    waits: Vec<i64>,
    under: Option<TicketUnderCount>,
) -> ListedTicket {
    let labels = labels
        .iter()
        .map(|&n| TicketLabel {
            name: LabelName(n.into()),
            colour: LabelColour::Blue,
        })
        .collect();
    ListedTicket {
        ticket: t,
        latest_update: None,
        done_by: None,
        under,
        open_waits_for: waits,
        labels,
    }
}

#[test]
fn fits_and_wraps_ascii_wide_chars_and_indent_shrink() {
    assert_eq!(fit("abcdefghij", 6), "abcde…");
    assert_eq!(fit("short", 6), "short");
    assert_eq!(fit("漢字漢字", 2), "…");
    assert_eq!(fit("漢字漢字", 3), "漢…");
    assert_eq!(fit("✅ ok", 4), "✅ …");
    assert_eq!(
        wrap("aaaa bbbb cccc dddd", 10),
        vec!["aaaa bbbb", "cccc dddd"]
    );
    assert_eq!(wrap("superlongword", 5), vec!["super", "longw", "ord"]);
    assert_eq!(wrap("漢字", 1), vec!["漢", "字"]);
    assert_eq!(
        lines_of("a\r\nb\nc\u{2028}d\u{2029}e"),
        vec!["a", "b", "c", "d", "e"]
    );

    let mut out = Vec::new();
    push_wrapped(&mut out, "abcd", 6, Some(4));
    assert_eq!(out, vec!["   a", "   b", "   c", "   d"]);
}

#[test]
fn builds_timeline_placing_notes_before_same_timestamp_logs() {
    let updates = vec![
        update(
            1,
            TicketState::New,
            TicketUpdateKind::Filed,
            "controller:sp1",
            "filed",
            1000,
        ),
        update(
            2,
            TicketState::Claimed,
            TicketUpdateKind::Claim,
            "sp1/a@t1",
            "starting",
            2000,
        ),
        update(
            3,
            TicketState::Done,
            TicketUpdateKind::Done,
            "sp1/a@t1",
            "finished",
            3000,
        ),
    ];
    let items = build_timeline(&updates, None);
    assert_eq!(items.len(), 5);
    assert!(matches!(&items[0], TimelineItem::Log(l) if l.kind.as_str() == "filed"));
    assert!(matches!(&items[1], TimelineItem::Note(n) if n.body == "starting"));
    assert!(matches!(&items[2], TimelineItem::Log(l) if l.kind.as_str() == "claimed"));
    assert!(matches!(&items[3], TimelineItem::Note(n) if n.body == "finished"));
    assert!(matches!(&items[4], TimelineItem::Log(l) if l.kind.as_str() == "done"));
}

#[test]
fn listing_text_renders_facts_more_counts_flight_titles_and_nested_new_children() {
    let mut claimed = ticket(1, TicketState::Claimed, "Build feature");
    claimed.holder = Some("sp1/owl-1@t1".into());
    claimed.branch = Some("feat/x".into());
    claimed.pull = Some("https://example.com/pull/4".into());
    claimed.parent = Some(10);

    let parent_new = ticket(2, TicketState::New, "Parent epic");
    let mut child_new = ticket(3, TicketState::New, "Child item");
    child_new.parent = Some(2);

    let tickets = vec![
        listed(claimed, &["a", "b", "c", "d"], vec![4, 5, 6, 7], None),
        listed(
            parent_new,
            &[],
            vec![],
            Some(TicketUnderCount { all: 2, closed: 1 }),
        ),
        listed(child_new, &[], vec![], None),
    ];
    let flights = vec![FlightRecord {
        id: "owl-1".into(),
        title: "Mend roof".into(),
        charter: String::new(),
        repo: airport_protocol::PlaceRef {
            key: "/repos/alpha".into(),
            label: "alpha".into(),
            main: "/repos/alpha".into(),
            folder: None,
        },
        effort: None,
        terminal: "t1".into(),
        launched: 0,
        copy: airport_protocol::WorkingCopyRecord {
            kind: airport_protocol::WorkingCopyKind::Full,
            path: "/wt".into(),
            branch: "b".into(),
            base: "main".into(),
            subfolder: None,
            custom: None,
        },
    }];
    assert_eq!(
        listing_text("alpha", "sp1", &tickets, &flights, None),
        [
            "Tickets of alpha",
            "",
            "alpha",
            "  claimed and done:",
            "    #1 claimed Build feature · under #10 · labels a, b, c +1 more · waits for #4, #5, #6 +1 more · held by owl-1 · Mend roof · branch feat/x · https://example.com/pull/4",
            "  new:",
            "    #2 Parent epic (1 of 2 under it closed)",
            "      #3 Child item",
        ]
        .join("\n")
    );
}
