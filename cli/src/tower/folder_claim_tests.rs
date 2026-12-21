use super::folder_claim::{
    FolderClaimErrorKind, KnownTowerEntry, claim_folder, ensure_folder_available, is_claim_stale,
    list_folder_claims, read_live_terminals, revoke_controller_token, run_tower,
};
use crate::herdr::TerminalInfo;
use crate::http::RawResponse;
use crate::places::SERVER_OLDER_MESSAGE;
use crate::test_support::FakeHttp;
use airport_machine::claims::{
    CLAIM_IN_FLIGHT_MS, folder_held_by_tower_message, folder_held_message,
};
use airport_machine::herdr_app::{AppSpace, AppTab, AppTerminal};
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions};
use airport_machine::{SystemClock, env_of};
use airport_protocol::{ControllerRecord, FolderClaim, Tower};
use std::collections::HashMap;
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

fn raw(status: u16, body: &str) -> RawResponse {
    RawResponse {
        status,
        reason: String::new(),
        body: body.into(),
    }
}

fn known_ctrl(id: &str, term: &str) -> HashMap<String, KnownTowerEntry> {
    let ctrl = ControllerRecord {
        terminal: term.into(),
        tab: "tb1".into(),
        since: 1_000,
        launched: 1_000,
    };
    let tower = Tower {
        id: id.into(),
        place_key: "/repos/alpha".into(),
        place_path: "/repos/alpha".into(),
        repo_label: Some("alpha".into()),
        controller_terminal_key: Some(format!("controller:{id}")),
        ended_at: None,
        workspace_id: Some(id.into()),
        reports_enabled: false,
        created_at: 1_000,
        label: Some("alpha".into()),
        folder: Some("/repos/alpha".into()),
        space_folder: Some("/repos/alpha".into()),
        repo: None,
        controller: Some(ctrl),
    };
    let entry = KnownTowerEntry {
        tower: Some(tower),
        error: None,
    };
    HashMap::from([(id.into(), entry)])
}

fn space(id: &str, machine: Option<&str>, terms: &[&str]) -> AppSpace {
    let terminals = terms
        .iter()
        .map(|t| AppTerminal {
            terminal: (*t).into(),
            pane: format!("p-{t}"),
        })
        .collect();
    let tab = AppTab {
        id: "tb1".into(),
        name: "tower".into(),
        terminals,
    };
    AppSpace {
        id: id.into(),
        folder: "/repos/alpha".into(),
        machine: Some(machine.map(String::from)),
        tabs: vec![tab],
        active: false,
    }
}

fn live_of(entries: &[(&str, &str)]) -> HashMap<String, TerminalInfo> {
    entries
        .iter()
        .map(|(a, s)| {
            let info = TerminalInfo {
                state: (*s).into(),
                status: None,
            };
            ((*a).into(), info)
        })
        .collect()
}

#[test]
fn is_claim_stale_fails_closed_for_live_or_listed_holders_and_in_flight_claims() {
    let c = FolderClaim {
        place_key: "/repos/alpha".into(),
        tower_id: "sp1".into(),
        token_id: "tok1".into(),
        claimed_at: 10_000,
    };
    let ctrl = known_ctrl("sp1", "t1");
    let err_entry = KnownTowerEntry {
        tower: None,
        error: Some("bad".into()),
    };
    let err_k = HashMap::from([("sp1".into(), err_entry)]);
    let empty_k = HashMap::new();
    let live_t1 = live_of(&[("t1", "live")]);
    let exited_t1 = live_of(&[("t1", "exited")]);
    let empty_l = live_of(&[]);
    let with_t1 = [space("sp1", None, &["t1"])];
    let without_t1 = [space("sp1", None, &["t2"])];
    let remote = [space("sp1", Some("m1"), &["t1"])];
    let at_30s = 10_000 + CLAIM_IN_FLIGHT_MS;

    assert!(!is_claim_stale(&c, &ctrl, &[], None, 100_000));
    assert!(!is_claim_stale(&c, &err_k, &[], Some(&empty_l), 100_000));
    assert!(!is_claim_stale(
        &c,
        &empty_k,
        &[],
        Some(&empty_l),
        at_30s - 1
    ));
    assert!(is_claim_stale(&c, &empty_k, &[], Some(&empty_l), at_30s));
    assert!(!is_claim_stale(&c, &ctrl, &[], Some(&live_t1), 100_000));
    let tw_c = FolderClaim {
        tower_id: "tw_0000000000000001".into(),
        ..c.clone()
    };
    let mut tw_ctrl = known_ctrl("tw_0000000000000001", "t1");
    tw_ctrl
        .get_mut("tw_0000000000000001")
        .unwrap()
        .tower
        .as_mut()
        .unwrap()
        .workspace_id = Some("sp1".into());
    assert!(!is_claim_stale(
        &tw_c,
        &tw_ctrl,
        &with_t1,
        Some(&exited_t1),
        100_000
    ));
    assert!(!is_claim_stale(
        &c,
        &ctrl,
        &with_t1,
        Some(&exited_t1),
        100_000
    ));
    let omitted_machine: AppSpace = serde_json::from_str(
        r#"{"id":"sp1","folder":"/repos/alpha","tabs":[{"id":"tb1","name":"tower","terminals":[{"terminal":"t1","pane":"p1"}]}]}"#,
    )
    .unwrap();
    assert!(!is_claim_stale(
        &c,
        &ctrl,
        &[omitted_machine],
        Some(&exited_t1),
        100_000
    ));
    assert!(is_claim_stale(
        &c,
        &ctrl,
        &without_t1,
        Some(&exited_t1),
        100_000
    ));
    assert!(is_claim_stale(&c, &ctrl, &[], Some(&exited_t1), 100_000));
    assert!(is_claim_stale(
        &c,
        &ctrl,
        &remote,
        Some(&exited_t1),
        100_000
    ));
    // Detached workspace with a newer claim is in-flight until CLAIM_IN_FLIGHT_MS elapses.
    let mut reattach = known_ctrl("tw_0000000000000001", "t1");
    let reattach_tower = reattach
        .get_mut("tw_0000000000000001")
        .unwrap()
        .tower
        .as_mut()
        .unwrap();
    reattach_tower.workspace_id = None;
    reattach_tower.controller.as_mut().unwrap().launched = 5_000;
    assert!(!is_claim_stale(
        &tw_c,
        &reattach,
        &[],
        Some(&exited_t1),
        at_30s - 1
    ));
    assert!(is_claim_stale(
        &tw_c,
        &reattach,
        &[],
        Some(&exited_t1),
        at_30s
    ));
    // Detached claim not newer than its last launch (including == boundary) is immediately stale.
    reattach
        .get_mut("tw_0000000000000001")
        .unwrap()
        .tower
        .as_mut()
        .unwrap()
        .controller
        .as_mut()
        .unwrap()
        .launched = 10_000;
    assert!(is_claim_stale(
        &tw_c,
        &reattach,
        &[],
        Some(&exited_t1),
        at_30s - 1
    ));
}

#[test]
fn ensure_folder_available_uses_cas_on_stale_and_refuses_live_holder() {
    let body = r#"{"claims":[{"place_key":"/repos/alpha","tower_id":"sp1","token_id":"tok/1","claimed_at":1000}]}"#;
    let empty = HashMap::new();
    let del = (
        "DELETE".into(),
        "/api/v1/towers/sp1/claim?expected_token_id=tok%2F1".into(),
    );

    // Stale claim releases via expected_token_id CAS.
    let stale = FakeHttp::new(&[raw(200, body), raw(204, "")]);
    let at_30s = 1_000 + CLAIM_IN_FLIGHT_MS;
    let res = ensure_folder_available(
        &stale.client(),
        "/repos/alpha",
        Some("sp2"),
        &[],
        &empty,
        || Some(live_of(&[])),
        at_30s,
    );
    assert!(res.is_ok());
    assert_eq!(stale.call_pairs()[1], del);

    // Live/unverifiable holder refuses with folder_claimed and exact message.
    let held = FakeHttp::new(&[raw(200, body)]);
    let err = ensure_folder_available(
        &held.client(),
        "/repos/alpha",
        Some("sp2"),
        &[],
        &empty,
        || None,
        100_000,
    )
    .unwrap_err();
    assert_eq!(err.kind, FolderClaimErrorKind::FolderClaimed);
    assert_eq!(
        err.message,
        folder_held_by_tower_message("sp1", "/repos/alpha")
    );

    // Own tower claim (held under a tw_ id attached to this workspace) succeeds with no release.
    let tw_body = r#"{"claims":[{"place_key":"/repos/alpha","tower_id":"tw_0000000000000001","token_id":"tok1","claimed_at":10000}]}"#;
    let mut tw_known = known_ctrl("tw_0000000000000001", "t1");
    tw_known
        .get_mut("tw_0000000000000001")
        .unwrap()
        .tower
        .as_mut()
        .unwrap()
        .workspace_id = Some("sp1".into());
    let own = FakeHttp::new(&[raw(200, tw_body)]);
    let res = ensure_folder_available(
        &own.client(),
        "/repos/alpha",
        Some("sp1"),
        &[],
        &tw_known,
        || panic!("unexpected live read"),
        100_000,
    );
    // A claim whose tower_id equals space_id is NOT treated as own when attached to another workspace.
    let mut other_ws = known_ctrl("sp1", "t1");
    other_ws
        .get_mut("sp1")
        .unwrap()
        .tower
        .as_mut()
        .unwrap()
        .workspace_id = Some("sp9".into());
    let mismatch = FakeHttp::new(&[raw(200, body)]);
    let err_m = ensure_folder_available(
        &mismatch.client(),
        "/repos/alpha",
        Some("sp1"),
        &[],
        &other_ws,
        || Some(live_of(&[("t1", "live")])),
        100_000,
    )
    .unwrap_err();
    assert_eq!(err_m.kind, FolderClaimErrorKind::FolderClaimed);
    assert_eq!(err_m.message, folder_held_message("sp9", "/repos/alpha"));
    assert_eq!(mismatch.calls().len(), 1);
    assert_eq!(res.unwrap(), Some("tok1".to_string()));
    assert_eq!(own.calls().len(), 1);
}

#[test]
fn claim_folder_and_list_folder_claims_map_conflict_and_older_server_404() {
    let with_ws = r#"{"error":"folder_claimed","message":"held","claim":{"place_key":"/repos/alpha","tower_id":"tw_0000000000000001","workspace_id":"ws-live"}}"#;
    let no_ws = r#"{"error":"folder_claimed","message":"held","claim":{"place_key":"/repos/alpha","tower_id":"tw_0000000000000001","workspace_id":null}}"#;
    let http = FakeHttp::new(&[
        raw(409, with_ws),
        raw(409, no_ws),
        raw(404, "not found"),
        raw(404, r#"{"error":"not_found","message":"no tower"}"#),
        raw(404, "not found"),
    ]);
    let c = http.client();

    let e1 = claim_folder(&c, "sp2").unwrap_err();
    assert_eq!(e1.kind, FolderClaimErrorKind::FolderClaimed);
    assert_eq!(e1.message, folder_held_message("ws-live", "/repos/alpha"));
    assert!(!e1.message.contains("tw_0000000000000001"));

    let e1_no_ws = claim_folder(&c, "sp2").unwrap_err();
    assert_eq!(e1_no_ws.kind, FolderClaimErrorKind::FolderClaimed);
    assert_eq!(
        e1_no_ws.message,
        folder_held_by_tower_message("tw_0000000000000001", "/repos/alpha")
    );
    assert!(!e1_no_ws.message.contains("workspace tw_"));

    let e2 = claim_folder(&c, "sp2").unwrap_err();
    assert_eq!(e2.kind, FolderClaimErrorKind::ServerOlder);
    assert_eq!(e2.message, SERVER_OLDER_MESSAGE);

    let e3 = claim_folder(&c, "sp2").unwrap_err();
    assert_eq!(e3.kind, FolderClaimErrorKind::Other);
    assert_eq!(e3.message, "no tower");

    let e4 = list_folder_claims(&c, Some("/repos/alpha")).unwrap_err();
    assert_eq!(e4.kind, FolderClaimErrorKind::ServerOlder);
    assert_eq!(e4.message, SERVER_OLDER_MESSAGE);
}

#[test]
fn revoke_controller_token_falls_back_to_cas_on_404_and_removes_token_link() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let home = std::env::temp_dir().join(format!("airport-fc-{}-{nanos}", std::process::id()));
    let link = home.join("spaces/sp1/controller.token");
    fs::create_dir_all(link.parent().unwrap()).unwrap();
    fs::write(&link, "tok").unwrap();

    let http = FakeHttp::new(&[
        raw(404, r#"{"error":"not_found","message":"gone"}"#),
        raw(204, ""),
    ]);
    revoke_controller_token(&http.client(), &home, "sp1", "tok1").unwrap();
    let expected = vec![
        ("DELETE".into(), "/api/v1/tokens/tok1".into()),
        (
            "DELETE".into(),
            "/api/v1/towers/sp1/claim?expected_token_id=tok1".into(),
        ),
    ];
    assert_eq!(http.call_pairs(), expected);
    assert!(!link.exists());

    for bad_id in ["remote/sp1", "/tmp/evil"] {
        let bad_http = FakeHttp::new(&[raw(204, "")]);
        let err = revoke_controller_token(&bad_http.client(), &home, bad_id, "tok2").unwrap_err();
        assert_eq!(err.message, format!("not a local workspace id: {bad_id}"));
    }
    let _ = fs::remove_dir_all(&home);
}

#[test]
fn read_live_terminals_fails_closed_and_run_tower_enforces_guards() {
    struct ScriptedRunner(i32, &'static str);
    impl CommandRunner for ScriptedRunner {
        fn run(&self, _: &str, _: &[&str], _: RunOptions<'_>) -> CommandOutput {
            CommandOutput {
                code: self.0,
                stdout: self.1.into(),
                stderr: String::new(),
            }
        }
    }
    assert!(read_live_terminals(&ScriptedRunner(1, "")).is_none());
    assert!(read_live_terminals(&ScriptedRunner(0, "{}")).is_none());

    type Case<'a> = (&'a [&'a str], &'a [(&'a str, &'a str)], &'a str);
    let plain =
        "airport tower release runs in a plain terminal, not in a controller's or flight's session";
    let cases: &[Case<'_>] = &[
        (&["release"], &[("AIRPORT_ROLE", "controller")], plain),
        (&["release"], &[("OMPCODE", "1")], plain),
        (
            &["release"],
            &[],
            "folder claims need an airport server: set AIRPORT_SERVER_URL or AIRPORT_SERVER_URL_FILE",
        ),
    ];
    for (args, pairs, exp) in cases {
        let owned: Vec<String> = args.iter().map(|s| (*s).into()).collect();
        let err = run_tower(&owned, &env_of(pairs), None, &SystemClock).unwrap_err();
        assert_eq!(err.message, *exp);
    }
}
