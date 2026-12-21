use crate::scratchpad::{run_scratchpad, scratchpad_text};
use crate::test_support::spawn_http;
use crate::ticket_views::{listing_text, run_tickets, ticket_text};
use airport_machine::env_of;
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions};
use airport_protocol::{
    ListedTicket, ScratchpadEntry, Ticket, TicketState, TicketUpdate, TicketUpdateKind, TicketView,
};

struct FixedHcRunner {
    space: &'static str,
}

impl CommandRunner for FixedHcRunner {
    fn run(&self, program: &str, args: &[&str], _options: RunOptions<'_>) -> CommandOutput {
        assert_eq!(program, "hc");
        assert_eq!(args.first().copied(), Some("get"));
        CommandOutput {
            code: 0,
            stdout: format!(r#"{{"labels":{{"herdr.space":"{}"}}}}"#, self.space),
            stderr: String::new(),
        }
    }
}

struct ForbidRunner;

impl CommandRunner for ForbidRunner {
    fn run(&self, program: &str, args: &[&str], _options: RunOptions<'_>) -> CommandOutput {
        panic!("must not invoke external command: {program} {args:?}");
    }
}

fn sv(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_string()).collect()
}

fn sample_ticket(id: i64, state: TicketState, title: &str, body: &str) -> Ticket {
    Ticket {
        id,
        place_key: "/repos/alpha".into(),
        place_label: "alpha".into(),
        title: title.into(),
        body: body.into(),
        state,
        rank: Some(id),
        filed_by: "controller:sp1".into(),
        holder: None,
        assigned_to: None,
        claimed_at: None,
        branch: None,
        pull: None,
        closed_as: None,
        parent: None,
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_000_000,
    }
}

fn listed(ticket: Ticket) -> ListedTicket {
    ListedTicket {
        ticket,
        latest_update: None,
        done_by: None,
        under: None,
        open_waits_for: Vec::new(),
        labels: Vec::new(),
    }
}

fn has_forbidden_control_or_bidi(text: &str) -> bool {
    text.chars().any(|c| {
        let cp = c as u32;
        matches!(cp, 0x00..=0x09 | 0x0B..=0x1F | 0x7F..=0x9F | 0x202E)
    })
}

#[test]
fn scratchpad_text_scrubs_escapes_and_bidi_and_hides_struck_by_default() {
    let entries = vec![
        ScratchpadEntry {
            id: 1,
            tower_id: "sp1".into(),
            at: 1_700_000_000_000,
            text: "\x1b]0;title\x07\x1b[31mred\x1b[0m\u{202e}evil".into(),
            standing_rule: false,
            evidence: Some("\x1b[32mok\x1b[0m\u{202e}ev".into()),
            struck_at: None,
            reason: None,
        },
        ScratchpadEntry {
            id: 2,
            tower_id: "sp1".into(),
            at: 1_700_000_000_000,
            text: "bad bbbb cccc dddd eeee ffff gggg".into(),
            standing_rule: false,
            evidence: None,
            struck_at: Some(1_700_000_001_000),
            reason: Some("\u{009b}done\x01".into()),
        },
    ];

    let standing = scratchpad_text("sp1", Some("alpha"), &entries, false, None);
    assert!(!standing.contains("bad"));

    let wide = scratchpad_text("sp1", Some("alpha"), &entries, true, None);
    assert!(!has_forbidden_control_or_bidi(&wide));
    assert!(wide.contains("\u{fffd}]0;title\u{fffd}\u{fffd}[31mred\u{fffd}[0m\u{fffd}evil"));
    assert!(wide.contains("\u{fffd}[32mok\u{fffd}[0m\u{fffd}ev"));
    assert!(wide.contains("~~bad bbbb cccc dddd eeee ffff gggg~~"));
    assert!(wide.contains(", struck "));
    assert!(wide.contains("[\u{fffd}done\u{fffd}]"));

    let narrow = scratchpad_text("sp1", Some("alpha"), &entries, true, Some(20));
    assert!(!has_forbidden_control_or_bidi(&narrow));
}

#[test]
fn listing_and_ticket_text_preserve_queue_order_and_scrub_escapes() {
    let tickets = vec![
        listed(sample_ticket(
            99993,
            TicketState::Ready,
            "Third",
            "about third",
        )),
        listed(sample_ticket(
            99992,
            TicketState::Ready,
            "Second",
            "about second",
        )),
        listed(sample_ticket(
            99991,
            TicketState::Ready,
            "First",
            "about first",
        )),
        listed(sample_ticket(
            99994,
            TicketState::Ready,
            "Evil \x1b]0;x\x07\u{202e} title",
            "about evil",
        )),
    ];

    let wide = listing_text("alpha", "sp1", &tickets, &[], None);
    assert!(!has_forbidden_control_or_bidi(&wide));
    let pos_third = wide.find("#99993 Third").unwrap();
    let pos_second = wide.find("#99992 Second").unwrap();
    let pos_first = wide.find("#99991 First").unwrap();
    assert!(pos_third < pos_second && pos_second < pos_first);
    assert!(wide.contains("Evil \u{fffd}]0;x\u{fffd}\u{fffd} title"));

    let narrow = listing_text("alpha", "sp1", &tickets, &[], Some(30));
    assert!(!has_forbidden_control_or_bidi(&narrow));

    let view = TicketView {
        ticket: sample_ticket(
            99996,
            TicketState::Ready,
            "Evil \x1b]0;x\x07\u{202e} title",
            "about Make the parser accept trailing commas",
        ),
        updates: vec![TicketUpdate {
            id: 1,
            ticket_id: 99996,
            state: TicketState::Ready,
            kind: TicketUpdateKind::Note,
            author: "sp1/owl-1@t1".into(),
            text: "note \x1b[31mred\x1b[0m\u{009b}end".into(),
            branch: None,
            pull: None,
            closed_as: None,
            at: 1_700_000_000_000,
        }],
        labels: Vec::new(),
        waits_for: Vec::new(),
        parent_ref: None,
        children: Vec::new(),
    };

    let full = ticket_text(&view, Some("sp1"), None, &[]);
    assert!(!has_forbidden_control_or_bidi(&full));
    assert!(full.contains("Evil \u{fffd}]0;x\u{fffd}\u{fffd} title"));
    assert!(full.contains("note \u{fffd}[31mred\u{fffd}[0m\u{fffd}end"));

    let wrapped = ticket_text(&view, Some("sp1"), Some(20), &[]);
    assert!(!has_forbidden_control_or_bidi(&wrapped));
}

#[test]
fn run_tickets_and_scratchpad_enforce_workspace_tower_and_flag_spelling_without_extra_requests() {
    let server_home =
        std::env::temp_dir().join(format!("airport-views-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&server_home);
    std::fs::create_dir_all(&server_home).unwrap();
    let token_path = server_home.join("host.token");
    std::fs::write(&token_path, "test-host-token\n").unwrap();
    let home_str = server_home.to_string_lossy().into_owned();
    let token_str = token_path.to_string_lossy().into_owned();

    // Outside a Herdr terminal: zero hc calls and zero HTTP requests.
    let (url0, bg0) = spawn_http(0, |_, _| (500, String::new()));
    let env_outside = env_of(&[
        ("AIRPORT_SERVER_URL", &url0),
        ("AIRPORT_SERVER_HOME", &home_str),
        ("AIRPORT_TOKEN_FILE", &token_str),
    ]);
    let err = run_tickets(&[], &env_outside, &ForbidRunner, None).unwrap_err();
    assert_eq!(
        err.message,
        "no tower here: run this in a terminal of a Herdr workspace"
    );
    assert!(bg0.join().unwrap().is_empty());

    // Workspace with no tower yet: empty workspace query + 404 fallback, no writes.
    let (url404, bg404) = spawn_http(2, |method, path| {
        assert_eq!(method, "GET");
        match path {
            "/api/v1/towers?workspace_id=sp1" => (200, r#"{"towers":[]}"#.to_string()),
            "/api/v1/towers/sp1" => (404, r#"{"code":"not_found","message":"no tower"}"#.into()),
            other => panic!("unexpected path {other}"),
        }
    });
    let env_sp1 = env_of(&[
        ("AIRPORT_SERVER_URL", &url404),
        ("AIRPORT_SERVER_HOME", &home_str),
        ("AIRPORT_TOKEN_FILE", &token_str),
        ("HC_TERMINAL_ID", "t5"),
    ]);
    let err404 = run_tickets(&[], &env_sp1, &FixedHcRunner { space: "sp1" }, None).unwrap_err();
    assert_eq!(err404.message, "this workspace has no tower yet");
    let calls404: Vec<String> = bg404.join().unwrap().into_iter().map(|(_, p)| p).collect();
    assert_eq!(
        calls404,
        ["/api/v1/towers?workspace_id=sp1", "/api/v1/towers/sp1"]
    );

    // --Closed (wrong case) is NOT treated as --closed and keeps open-state filters.
    let tower_json = r#"{"towers":[{"id":"tw_abc","place_key":"/repos/alpha","place_path":"/repos/alpha","repo_label":"alpha","label":null,"reports_enabled":true,"created_at":1,"updated_at":1,"workspace_id":"sp1"}]}"#;
    let (url_case, bg_case) = spawn_http(3, move |method, path| {
        assert_eq!(method, "GET");
        if path == "/api/v1/towers?workspace_id=sp1" {
            (200, tower_json.to_string())
        } else if path == "/api/v1/towers/tw_abc/flights" {
            (200, r#"{"flights":[]}"#.to_string())
        } else {
            (200, r#"{"tickets":[]}"#.to_string())
        }
    });
    let env_case = env_of(&[
        ("AIRPORT_SERVER_URL", &url_case),
        ("AIRPORT_SERVER_HOME", &home_str),
        ("AIRPORT_TOKEN_FILE", &token_str),
        ("HC_TERMINAL_ID", "t5"),
    ]);
    run_tickets(
        &sv(&["--Closed"]),
        &env_case,
        &FixedHcRunner { space: "sp1" },
        None,
    )
    .unwrap();
    let calls = bg_case.join().unwrap();
    assert!(
        calls.iter().any(|(_, path)| path.contains("&state=ready")),
        "expected open-state query for --Closed, got {calls:?}"
    );

    // scratchpad --space with no value fails before any runner or HTTP call.
    let (url_sp, bg_sp) = spawn_http(0, |_, _| (500, String::new()));
    let env_sp = env_of(&[
        ("AIRPORT_SERVER_URL", &url_sp),
        ("AIRPORT_SERVER_HOME", &home_str),
        ("AIRPORT_TOKEN_FILE", &token_str),
    ]);
    let err_sp = run_scratchpad(&sv(&["--space"]), &env_sp, &ForbidRunner, None).unwrap_err();
    assert_eq!(err_sp.message, "--space needs a value");
    assert!(bg_sp.join().unwrap().is_empty());

    let _ = std::fs::remove_dir_all(&server_home);
}
