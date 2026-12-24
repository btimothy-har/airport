use super::*;
use airport_machine::{StatusState, TerminalStatus};
use airport_protocol::{
    AgentId, Callsign, FlightEffort, FlightId, FlightStatus, PlaceRef, Ticket, TicketState,
    WorkingCopyKind, WorkingCopyRecord,
};
use http_body_util::BodyExt;
use std::collections::BTreeMap;

fn term(
    addr: &str,
    state: TerminalState,
    status: Option<StatusState>,
    owner: Option<(&str, &str)>,
) -> Terminal {
    let mut labels = BTreeMap::new();
    if let Some((tw, fl)) = owner {
        labels.insert("airport.tower".into(), tw.into());
        labels.insert("airport.flight".into(), fl.into());
    }
    Terminal {
        address: addr.into(),
        name: None,
        state,
        labels,
        parent: None,
        foreground: None,
        status: status.map(|s| TerminalStatus {
            app: Some("omp".into()),
            state: s,
        }),
        status_present: true,
        status_ms: None,
        pid: Some(1),
        argv: vec![],
        cwd: "/w".into(),
        keep: false,
        end: None,
    }
}

fn flight(flight_id: &str, id: &str, terminal: &str, launched: i64) -> FlightRecord {
    FlightRecord {
        id: FlightId::new(flight_id),
        pilot_agent_id: AgentId::new(format!(
            "ag_{:016x}",
            flight_id.bytes().fold(1u64, |acc, byte| acc
                .wrapping_mul(31)
                .wrapping_add(u64::from(byte)))
        )),
        callsign: Callsign::new(id),
        status: FlightStatus::Open,
        closed_at: None,
        title: id.into(),
        charter: "work".into(),
        repo: PlaceRef {
            key: "/repo".into(),
            label: "repo".into(),
            main: "/repo".into(),
            folder: None,
        },
        effort: Some(FlightEffort::Med),
        terminal: terminal.into(),
        launched,
        copy: WorkingCopyRecord {
            kind: WorkingCopyKind::Full,
            path: format!("/repo/wt-{id}"),
            branch: format!("wt/{id}"),
            base: "origin/main".into(),
            subfolder: None,
        },
    }
}
fn ticket(state: TicketState, holder: Option<&str>, holding_flight_id: Option<&str>) -> Ticket {
    Ticket {
        id: 7,
        place_key: "/repo".into(),
        place_label: "repo".into(),
        title: "Work".into(),
        body: "Body".into(),
        state,
        rank: Some(0),
        filed_by: "controller".into(),
        holder: holder.map(Into::into),
        holder_kind: None,
        assigned_to: None,
        holding_flight_id: holding_flight_id.map(FlightId::new),
        holding_agent_id: None,
        assigned_flight_id: None,
        claimed_at: None,
        branch: None,
        pull: None,
        closed_as: None,
        parent: None,
        created_at: 0,
        updated_at: 0,
    }
}

fn holding(tower_id: &str, flight_id: &str, terminal: &str) -> HoldingFlight {
    HoldingFlight {
        id: FlightId::new(flight_id),
        tower_id: tower_id.into(),
        callsign: Callsign::new("gone"),
        terminal: terminal.into(),
    }
}

async fn err_msg(resp: Response) -> String {
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    v["message"].as_str().unwrap_or("").to_string()
}

#[tokio::test]
async fn check_ticket_holder_and_rival_warning_cover_all_cli_cases() {
    let now = 1_000_000;
    let flights = vec![
        flight("fl_0000000000000001", "owl-1", "t1", now),
        flight("fl_0000000000000002", "wren-2", "t2", now),
        flight("fl_0000000000000003", "lark-3", "t3", now - 200_000),
        flight("fl_0000000000000004", "hawk-4", "t4", now - 50_000),
        flight("fl_0000000000000005", "finch-5", "t-foreign-owner", now),
    ];
    let owl = &flights[0];
    let live: HashMap<String, Terminal> = [
        (
            "t1".into(),
            term(
                "t1",
                TerminalState::Live,
                Some(StatusState::Idle),
                Some(("tw_1", "fl_0000000000000001")),
            ),
        ),
        (
            "t2".into(),
            term(
                "t2",
                TerminalState::Live,
                Some(StatusState::Working),
                Some(("tw_1", "fl_0000000000000002")),
            ),
        ),
        (
            "t3".into(),
            term(
                "t3",
                TerminalState::Finished,
                None,
                Some(("tw_1", "fl_0000000000000003")),
            ),
        ),
        (
            "t4".into(),
            term(
                "t4",
                TerminalState::Live,
                None,
                Some(("tw_1", "fl_0000000000000004")),
            ),
        ),
        (
            "t9".into(),
            term(
                "t9",
                TerminalState::Live,
                Some(StatusState::Idle),
                Some(("tw_1", "fl_0000000000000009")),
            ),
        ),
        (
            "t10".into(),
            term(
                "t10",
                TerminalState::Live,
                Some(StatusState::Idle),
                Some(("tw_2", "fl_0000000000000010")),
            ),
        ),
        (
            "t-closed-done".into(),
            term("t-closed-done", TerminalState::Finished, None, None),
        ),
        (
            "t-other-done".into(),
            term("t-other-done", TerminalState::Finished, None, None),
        ),
        (
            "t-foreign-unlisted".into(),
            term(
                "t-foreign-unlisted",
                TerminalState::Live,
                Some(StatusState::Idle),
                Some(("tw_2", "fl_0000000000000099")),
            ),
        ),
        (
            "t-foreign-owner".into(),
            term(
                "t-foreign-owner",
                TerminalState::Live,
                Some(StatusState::Idle),
                Some(("tw_2", "fl_0000000000000099")),
            ),
        ),
    ]
    .into_iter()
    .collect();

    for (label, tk, holder_info) in [
        ("unheld", ticket(TicketState::Ready, None, None), None),
        (
            "done live",
            ticket(TicketState::Done, None, Some("fl_0000000000000002")),
            None,
        ),
        (
            "done ended",
            ticket(TicketState::Done, None, Some("fl_0000000000000003")),
            None,
        ),
        (
            "done closed live",
            ticket(TicketState::Done, None, Some("fl_0000000000000009")),
            Some(holding("tw_1", "fl_0000000000000009", "t9")),
        ),
        (
            "own flight",
            ticket(TicketState::Claimed, None, Some("fl_0000000000000001")),
            None,
        ),
        (
            "ended claimed",
            ticket(TicketState::Claimed, None, Some("fl_0000000000000003")),
            None,
        ),
        (
            "ended blocked",
            ticket(TicketState::Blocked, None, Some("fl_0000000000000003")),
            None,
        ),
        (
            "unlisted finished",
            ticket(TicketState::Claimed, None, Some("fl_0000000000000008")),
            Some(holding("tw_1", "fl_0000000000000008", "t-closed-done")),
        ),
        (
            "unlisted gone",
            ticket(TicketState::Claimed, None, Some("fl_0000000000000008")),
            Some(holding("tw_1", "fl_0000000000000008", "t-missing")),
        ),
        (
            "other tower finished",
            ticket(TicketState::Claimed, None, Some("fl_0000000000000010")),
            Some(holding("tw_2", "fl_0000000000000010", "t-other-done")),
        ),
        (
            "other tower gone",
            ticket(TicketState::Claimed, None, Some("fl_0000000000000010")),
            Some(holding("tw_2", "fl_0000000000000010", "t-missing")),
        ),
        (
            "unlisted foreign labels",
            ticket(TicketState::Claimed, None, Some("fl_0000000000000008")),
            Some(holding("tw_1", "fl_0000000000000008", "t-foreign-unlisted")),
        ),
        (
            "non-flight human holder",
            ticket(TicketState::Claimed, Some("human"), None),
            None,
        ),
        (
            "non-flight controller holder",
            ticket(TicketState::Claimed, Some("controller:tw_1"), None),
            None,
        ),
        (
            "closed flight reusing live callsign",
            ticket(TicketState::Claimed, None, Some("fl_0000000000000011")),
            Some(holding("tw_1", "fl_0000000000000011", "t-closed-done")),
        ),
    ] {
        assert!(
            check_ticket_holder("tw_1", &flights, owl, &tk, holder_info.as_ref(), &live, now)
                .is_ok(),
            "{label}"
        );
    }

    for (label, tk, holder_info, needle) in [
        (
            "live holder",
            ticket(TicketState::Claimed, None, Some("fl_0000000000000002")),
            None,
            "is held by wren-2 (fl_0000000000000002) via t2: ask its pilot to let it go",
        ),
        (
            "claimed starting",
            ticket(TicketState::Claimed, None, Some("fl_0000000000000004")),
            None,
            "ask its pilot to let it go",
        ),
        (
            "ready foreign owner labels",
            ticket(TicketState::Ready, None, Some("fl_0000000000000005")),
            None,
            "the session of flight finch-5 (fl_0000000000000005) has ended: close that flight, or start it again on the user's yes",
        ),
        (
            "blocked live",
            ticket(TicketState::Blocked, None, Some("fl_0000000000000002")),
            None,
            "ask its pilot to let it go",
        ),
        (
            "blocked starting",
            ticket(TicketState::Blocked, None, Some("fl_0000000000000004")),
            None,
            "ask its pilot to let it go",
        ),
        (
            "ready ended listed",
            ticket(TicketState::Ready, None, Some("fl_0000000000000003")),
            None,
            "the session of flight lark-3 (fl_0000000000000003) has ended: close that flight, or start it again on the user's yes",
        ),
        (
            "unlisted live terminal",
            ticket(TicketState::Claimed, None, Some("fl_0000000000000009")),
            Some(holding("tw_1", "fl_0000000000000009", "t9")),
            "may still run: end it in Herdr",
        ),
        (
            "foreign tower live",
            ticket(TicketState::Claimed, None, Some("fl_0000000000000010")),
            Some(holding("tw_2", "fl_0000000000000010", "t10")),
            "a flight of another tower",
        ),
    ] {
        let msg = err_msg(
            check_ticket_holder("tw_1", &flights, owl, &tk, holder_info.as_ref(), &live, now)
                .unwrap_err(),
        )
        .await;
        assert!(msg.contains(needle), "{label}: {msg}");
    }
    assert_eq!(
        rival_warning_suffix("tw_1", &flights, owl, None, &live, now),
        ""
    );
    assert_eq!(
        rival_warning_suffix("tw_1", &flights, owl, Some(&flights[0].id), &live, now),
        ""
    );
    assert_eq!(
        rival_warning_suffix(
            "tw_1",
            &flights,
            owl,
            Some(&airport_protocol::FlightId::new("fl_0000000000000010")),
            &live,
            now,
        ),
        ""
    );
    assert!(
        rival_warning_suffix("tw_1", &flights, owl, Some(&flights[1].id), &live, now)
            .contains("it was assigned to wren-2 (fl_0000000000000002) too")
    );
    assert!(
        rival_warning_suffix("tw_1", &flights, owl, Some(&flights[3].id), &live, now)
            .contains("it was assigned to hawk-4 (fl_0000000000000004) too")
    );
    assert_eq!(
        rival_warning_suffix("tw_1", &flights, owl, Some(&flights[2].id), &live, now),
        ""
    );
    assert_eq!(
        rival_warning_suffix(
            "tw_1",
            &flights,
            owl,
            Some(&airport_protocol::FlightId::new("fl_0000000000000009")),
            &live,
            now,
        ),
        ""
    );
    assert_eq!(
        rival_warning_suffix(
            "tw_1",
            &flights,
            owl,
            Some(&airport_protocol::FlightId::new("fl_0000000000000099")),
            &live,
            now,
        ),
        ""
    );
}

#[tokio::test]
async fn format_assign_response_reports_unrecorded_closed_and_claimed_races() {
    let held = ticket(TicketState::Claimed, None, Some("fl_0000000000000002"));
    let wren = Callsign::new("wren-2");
    for (label, tk, callsign, expected) in [
        (
            "closed meanwhile",
            ticket(TicketState::Closed, None, None),
            None,
            "#99999 was not assigned to owl-1 (fl_0000000000000001) and nothing was sent: it was closed meanwhile",
        ),
        (
            "claimed by another flight",
            held,
            Some(&wren),
            "#99999 was not assigned to owl-1 (fl_0000000000000001) and nothing was sent: wren-2 (fl_0000000000000002) holds it now",
        ),
        (
            "claimed by human",
            ticket(TicketState::Claimed, Some("human"), None),
            None,
            "#99999 was not assigned to owl-1 (fl_0000000000000001) and nothing was sent: human holds it now",
        ),
    ] {
        let res = AssignTicketResponse {
            recorded: false,
            sent_back: false,
            ticket: tk,
            delivery_id: None,
            delivery_outcome: None,
        };
        let msg = err_msg(
            format_assign_response(&res, "owl-1 (fl_0000000000000001)", 99999, "", callsign)
                .unwrap_err(),
        )
        .await;
        assert_eq!(msg, expected, "{label}");
    }
}
