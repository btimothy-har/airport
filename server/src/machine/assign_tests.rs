use super::*;
use airport_machine::{StatusState, TerminalStatus};
use airport_protocol::{
    FlightEffort, PlaceRef, Ticket, TicketState, WorkingCopyKind, WorkingCopyRecord,
};
use http_body_util::BodyExt;
use std::collections::BTreeMap;

fn term(addr: &str, state: TerminalState, status: Option<StatusState>) -> Terminal {
    Terminal {
        address: addr.into(),
        name: None,
        state,
        labels: BTreeMap::new(),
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

fn flight(id: &str, terminal: &str, launched: i64) -> FlightRecord {
    FlightRecord {
        id: id.into(),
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
            custom: None,
            subfolder: None,
        },
    }
}

fn ticket(state: TicketState, holder: Option<&str>) -> Ticket {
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
        assigned_to: None,
        claimed_at: None,
        branch: None,
        pull: None,
        closed_as: None,
        parent: None,
        created_at: 0,
        updated_at: 0,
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
        flight("owl-1", "t1", now),
        flight("wren-2", "t2", now),
        flight("lark-3", "t3", now - 200_000),
    ];
    let owl = &flights[0];
    let live: HashMap<String, Terminal> = [
        (
            "t1".into(),
            term("t1", TerminalState::Live, Some(StatusState::Idle)),
        ),
        (
            "t2".into(),
            term("t2", TerminalState::Live, Some(StatusState::Working)),
        ),
        ("t3".into(), term("t3", TerminalState::Finished, None)),
        (
            "t9".into(),
            term("t9", TerminalState::Live, Some(StatusState::Idle)),
        ),
    ]
    .into_iter()
    .collect();

    for (label, tk) in [
        ("unheld", ticket(TicketState::Ready, None)),
        (
            "own flight",
            ticket(TicketState::Claimed, Some("tw_1/owl-1@t1")),
        ),
        (
            "ended claimed",
            ticket(TicketState::Claimed, Some("tw_1/lark-3@t3")),
        ),
        (
            "ended blocked",
            ticket(TicketState::Blocked, Some("tw_1/lark-3@t3")),
        ),
        (
            "unlisted finished",
            ticket(TicketState::Claimed, Some("tw_1/gone-8@t8")),
        ),
    ] {
        assert!(
            check_ticket_holder("tw_1", &flights, owl, &tk, &live, now).is_ok(),
            "{label}"
        );
    }

    for (label, tk, needle) in [
        (
            "live holder",
            ticket(TicketState::Claimed, Some("tw_1/wren-2@t2")),
            "ask its pilot to let it go",
        ),
        (
            "unlisted live terminal",
            ticket(TicketState::Claimed, Some("tw_1/gone-9@t9")),
            "may still run: end it in Herdr",
        ),
        (
            "foreign tower live",
            ticket(TicketState::Claimed, Some("tw_2/crow-5@t9")),
            "a flight of another tower",
        ),
    ] {
        let msg =
            err_msg(check_ticket_holder("tw_1", &flights, owl, &tk, &live, now).unwrap_err()).await;
        assert!(msg.contains(needle), "{label}: {msg}");
    }

    assert!(
        rival_warning_suffix("tw_1", &flights, owl, Some("tw_1/wren-2@t2"), &live, now)
            .contains("it was assigned to wren-2 too")
    );
    assert_eq!(
        rival_warning_suffix("tw_1", &flights, owl, Some("tw_1/lark-3@t3"), &live, now),
        ""
    );
    assert_eq!(
        rival_warning_suffix("tw_1", &flights, owl, Some("tw_1/owl-1@t1"), &live, now),
        ""
    );
}
