use super::*;
use airport_protocol::{TicketUpdate, TicketUpdateKind};

#[rustfmt::skip]
fn update(id: i64, state: TicketState, kind: TicketUpdateKind, author: &str, text: &str, at: i64) -> TicketUpdate {
    TicketUpdate {
        id, ticket_id: 1, state, kind, author: author.into(), text: text.into(),
        branch: None, pull: None, closed_as: None, at,
    }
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
