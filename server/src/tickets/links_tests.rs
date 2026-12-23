use crate::tickets::contract::{ListedTicket, TicketLinkKind, TicketUpdateKind, TicketView};
use crate::tickets::links::{link_kind_to_str, str_to_link_kind};

pub(crate) fn assert_listed_and_link_invariants(
    item: &ListedTicket,
    view: &TicketView,
    context: &str,
) {
    assert_eq!(item.labels, view.labels, "{context}: labels");
    assert_eq!(item.ticket, view.ticket, "{context}: ticket");
    for u in &view.updates {
        assert_eq!(
            u.state.is_none(),
            u.kind == TicketUpdateKind::Note,
            "{context}: update #{} state/kind mismatch on ticket #{}",
            u.id,
            view.ticket.id
        );
    }
    let latest_branch = view
        .links
        .iter()
        .rev()
        .find(|l| l.kind == TicketLinkKind::Branch)
        .map(|l| l.value.as_str());
    let latest_pull = view
        .links
        .iter()
        .rev()
        .find(|l| l.kind == TicketLinkKind::Pull)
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
}

#[test]
fn link_kind_round_trips_and_rejects_unknown() {
    for kind in [TicketLinkKind::Branch, TicketLinkKind::Pull] {
        assert_eq!(str_to_link_kind(link_kind_to_str(kind)).unwrap(), kind);
    }
    assert!(str_to_link_kind("tag").is_err());
}
