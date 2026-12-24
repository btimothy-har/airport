use super::*;
use std::fs;

use airport_machine::launch::{flight_token_id_path, flight_token_path};
use airport_protocol::Callsign;
use serde_json::json;

use crate::machine::test_support::{LaunchHarness, spawn_herdr, wire_terminal};

#[tokio::test]
async fn early_exit_runs_end_terminal_revokes_token_and_releases_only_failed_session_ticket() {
    let h = LaunchHarness::new("exit-log", true);
    let fid = h.seed_flight("tw_1", "falcon-10", "t_bad");
    let flight = h.flight("falcon-10", None).to_upsert();
    let fid_prev = h.seed_closed_flight("tw_1", "falcon-10", "t_prev");
    h.seed_claimed_ticket(1, &fid);
    h.seed_claimed_ticket(2, &fid_prev);

    let (client, log) = spawn_herdr(&h.dir, |m, _| match m {
        "terminal.run" => json!({ "result": wire_terminal("t_bad") }),
        "terminal.wait" => {
            json!({ "result": { "terminal": "t_bad", "ended": true, "reason": "exit", "exit_code": 1, "turn": 1 } })
        }
        "terminal.read" => {
            json!({ "result": { "text": "line1\nboom", "complete": true, "how": "tail" } })
        }
        "terminal.kill" => json!({ "result": wire_terminal("t_bad") }),
        "terminal.rm" => json!({ "result": { "removed": "t_bad" } }),
        _ => json!({ "result": {} }),
    })
    .await;

    let fid_cb = fid.clone();
    let err = launch_flight(
        &h.state,
        &client,
        &h.tower,
        &fid,
        &flight,
        h.spec(),
        move |_| Ok(fid_cb),
    )
    .await
    .unwrap_err();
    assert!(!err.still_running);
    assert_eq!(
        err.message,
        format!("flight falcon-10 ({fid}) did not start (exit 1)")
    );

    let methods: Vec<String> = log.lock().unwrap().iter().map(|(m, _)| m.clone()).collect();
    assert_eq!(
        methods,
        vec![
            "terminal.run",
            "terminal.wait",
            "terminal.kill",
            "terminal.wait",
            "terminal.rm",
        ],
        "early-exit rollback must not read terminal output and must still call end_terminal (kill, wait, rm)"
    );
    let cs = Callsign::new("falcon-10");
    assert!(
        fs::symlink_metadata(flight_token_path(
            &h.state.machine.airport_home,
            "tw_1",
            &cs
        ))
        .is_err()
    );
    assert!(!flight_token_id_path(&h.state.machine.airport_home, "tw_1", &cs).exists());

    // Failed session ticket released; earlier session of the same flight stays claimed.
    assert_eq!(h.ticket_state_and_holder(1), ("ready".into(), None));
    assert_eq!(
        h.ticket_state_and_holder(2),
        ("claimed".into(), Some("tw_1/falcon-10@t_prev".into()))
    );
}

#[tokio::test]
async fn exit_and_not_started_with_failing_kill_are_not_still_running_and_release_ticket() {
    for (idx, reason) in ["exit", "not_started"].into_iter().enumerate() {
        let h = LaunchHarness::new(&format!("exited-kill-{idx}"), true);
        let fid = h.seed_flight("tw_1", "falcon-10", "t_dead");
        let flight = h.flight("falcon-10", None).to_upsert();
        let fid_earlier = h.seed_closed_flight("tw_1", "falcon-10", "t_earlier");
        h.seed_claimed_ticket(10, &fid);
        h.seed_claimed_ticket(11, &fid_earlier);
        let reason_s = reason.to_string();
        let (client, _) = spawn_herdr(&h.dir, move |m, _| match m {
            "terminal.run" => json!({ "result": wire_terminal("t_dead") }),
            "terminal.wait" => {
                let exit_code = if reason_s == "not_started" { json!(null) } else { json!(1) };
                json!({ "result": { "terminal": "t_dead", "ended": false, "reason": reason_s, "exit_code": exit_code, "turn": 1 } })
            }
            "terminal.read" => json!({ "result": { "text": "dead", "complete": true, "how": "tail" } }),
            "terminal.kill" => json!({ "error": { "code": -32000, "message": "already gone" } }),
            _ => json!({ "result": {} }),
        })
        .await;

        let fid_cb = fid.clone();
        let err = launch_flight(
            &h.state,
            &client,
            &h.tower,
            &fid,
            &flight,
            h.spec(),
            move |_| Ok(fid_cb),
        )
        .await
        .unwrap_err();
        assert!(
            !err.still_running,
            "reason={reason} with failing kill must not set still_running"
        );
        let expected_code = if reason == "not_started" { "null" } else { "1" };
        assert_eq!(
            err.message,
            format!("flight falcon-10 ({fid}) did not start (exit {expected_code})")
        );
        assert_eq!(h.ticket_state_and_holder(10), ("ready".into(), None));
        assert_eq!(
            h.ticket_state_and_holder(11),
            ("claimed".into(), Some("tw_1/falcon-10@t_earlier".into()))
        );
    }
}

#[tokio::test]
async fn record_failure_sets_still_running_when_kill_fails_and_missing_template_skips_herdr() {
    let h = LaunchHarness::new("rec-fail", true);
    let fid_live = h.seed_closed_flight("tw_1", "falcon-10", "t_live");
    h.seed_claimed_ticket(10, &fid_live);
    let flight = h.flight("falcon-10", None).to_upsert();
    let (client, _) = spawn_herdr(&h.dir, |m, _| match m {
        "terminal.run" => json!({ "result": wire_terminal("t_live") }),
        "terminal.wait" => {
            json!({ "result": { "terminal": "t_live", "ended": false, "reason": "timeout", "turn": 1 } })
        }
        "terminal.kill" => json!({ "error": { "code": -32000, "message": "kill refused" } }),
        _ => json!({ "result": {} }),
    })
    .await;

    let err = launch_flight(
        &h.state,
        &client,
        &h.tower,
        &airport_protocol::FlightId::new("fl_0000000000000001"),
        &flight,
        h.spec(),
        |_| Err("flight falcon-10 exists already".into()),
    )
    .await
    .unwrap_err();
    assert!(err.still_running);
    assert!(err.message.contains("flight falcon-10 exists already"));
    assert!(err.message.contains("terminal t_live may still run"));
    assert_eq!(
        h.ticket_state_and_holder(10),
        ("claimed".into(), Some("tw_1/falcon-10@t_live".into()))
    );
    // Missing template fails before any Herdr call.
    let h_no_tpl = LaunchHarness::new("no-tpl", false);
    let (client_no_tpl, log_no_tpl) =
        spawn_herdr(&h_no_tpl.dir, |_, _| json!({ "result": {} })).await;
    let err = launch_flight(
        &h_no_tpl.state,
        &client_no_tpl,
        &h_no_tpl.tower,
        &airport_protocol::FlightId::new("fl_0000000000000001"),
        &h_no_tpl.flight("falcon-10", None).to_upsert(),
        h_no_tpl.spec(),
        |_| Ok(airport_protocol::FlightId::new("fl_0000000000000001")),
    )
    .await
    .unwrap_err();
    assert!(!err.still_running);
    assert!(err.message.contains("FLIGHT_TEMPLATE.md"));
    assert!(log_no_tpl.lock().unwrap().is_empty());
}

#[tokio::test]
async fn terminal_run_transport_drop_sets_still_running_true() {
    let h = LaunchHarness::new("run-drop", true);
    let flight = h.flight("falcon-10", None).to_upsert();
    let sock = h.dir.join("drop.sock");
    let listener = tokio::net::UnixListener::bind(&sock).unwrap();
    tokio::spawn(async move {
        let Ok((stream, _)) = listener.accept().await else {
            return;
        };
        let (reader, mut writer) = stream.into_split();
        let mut lines = tokio::io::AsyncBufReadExt::lines(tokio::io::BufReader::new(reader));
        while let Ok(Some(line)) = lines.next_line().await {
            let req: serde_json::Value = serde_json::from_str(&line).unwrap();
            if req["method"].as_str() == Some("hello") {
                let reply = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": req["id"],
                    "result": { "generation": 1, "core": { "id": "c1", "name": "test" } }
                });
                let mut bytes = serde_json::to_vec(&reply).unwrap();
                bytes.push(b'\n');
                let _ = tokio::io::AsyncWriteExt::write_all(&mut writer, &bytes).await;
            } else {
                // Drop the connection on terminal.run without replying.
                break;
            }
        }
    });
    let client = HerdrClient::new(airport_machine::HerdrEndpoint::from_socket(sock));
    let err = launch_flight(
        &h.state,
        &client,
        &h.tower,
        &airport_protocol::FlightId::new("fl_0000000000000001"),
        &flight,
        h.spec(),
        |_| Ok(airport_protocol::FlightId::new("fl_0000000000000001")),
    )
    .await
    .unwrap_err();
    assert!(
        err.still_running,
        "transport error on terminal.run must set still_running = true"
    );
    assert!(err.message.contains("may still run") && err.message.contains("check Herdr"));
}
