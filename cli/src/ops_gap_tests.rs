use super::*;
use crate::guards::refuse_from_flight;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::test_support::{RecordingHttp, spawn_http};
use airport_machine::env_of;
use airport_machine::run::{CommandOutput, RunOptions};
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

fn flight_named(id: &str) -> FlightRecord {
    serde_json::from_value(serde_json::json!({
        "id": id, "title": "t", "charter": "c",
        "repo": {"key": "/r", "label": "r", "main": "/r"},
        "effort": null, "terminal": format!("t-{id}"), "launched": 1000,
        "copy": {"kind": "full", "path": "/wt", "branch": "wt/1", "base": "main", "subfolder": null, "custom": null}
    }))
    .unwrap()
}

#[test]
fn flight_of_matches_exact_id_and_rejects_surrounding_blanks_and_prefixes() {
    let a_first = vec![flight_named("a"), flight_named("ab")];
    let ab_first = vec![flight_named("ab"), flight_named("a")];

    assert_eq!(flight_of(&a_first, "ab").unwrap().id, "ab");
    assert_eq!(flight_of(&ab_first, "a").unwrap().id, "a");

    for bad in [" a", "a ", "a\n", "b"] {
        let err = flight_of(&a_first, bad).unwrap_err();
        assert_eq!(err.message, format!("no flight {bad}"));
    }

    // Blank AIRPORT_FLIGHT (" ") is non-empty and still refused for mutating ops.
    let blank_flight = env_of(&[("AIRPORT_FLIGHT", " ")]);
    assert_eq!(
        refuse_from_flight("new", &blank_flight)
            .unwrap_err()
            .message,
        "flights do not change the tower"
    );
    assert!(refuse_from_flight("status", &blank_flight).is_ok());
}

#[test]
fn run_flight_op_preserves_capitalised_workspace_and_maps_404_to_no_tower() {
    struct SpaceRunner;
    impl CommandRunner for SpaceRunner {
        fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
            assert_eq!(prog, "hc");
            assert_eq!(args, &["get", "t-ctrl", "--json"]);
            CommandOutput {
                code: 0,
                stdout: r#"{"labels":{"herdr.space":"Sp2"}}"#.into(),
                stderr: String::new(),
            }
        }
    }

    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!("airport-ops-gap-{}-{n}", std::process::id()));
    fs::create_dir_all(&base).unwrap();
    let tok = base.join("tok");
    fs::write(&tok, "admin").unwrap();

    // 1. Empty workspace query + 404 fallback -> "this workspace has no tower yet".
    let rec404 = RecordingHttp::with_responses(vec![
        (200, r#"{"towers":[]}"#.into()),
        (404, r#"{"error":"not found"}"#.into()),
    ]);
    let env404 = env_of(&[
        ("HC_TERMINAL_ID", "t-ctrl"),
        (SERVER_URL_ENV, &rec404.url),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let err = run_flight_op(&SpaceRunner, &env404, |_, _| Ok("ok".into())).unwrap_err();
    assert_eq!(err.message, "this workspace has no tower yet");
    let calls404: Vec<(String, String)> = rec404
        .finish()
        .into_iter()
        .map(|(m, p, _)| (m, p))
        .collect();
    assert_eq!(
        calls404,
        vec![
            ("GET".into(), "/api/v1/towers?workspace_id=Sp2".into()),
            ("GET".into(), "/api/v1/towers/Sp2".into()),
        ]
    );

    // 2. Capitalised workspace Sp2 resolves to permanent tower in tower and flights requests.
    let tower_json =
        serde_json::json!({"towers": [mk_tower("tw_abc", Some("Sp2"), None)]}).to_string();
    let (u_ok, h_ok) = spawn_http(2, move |m, p| match (m, p) {
        ("GET", "/api/v1/towers?workspace_id=Sp2") => (200, tower_json.clone()),
        ("GET", "/api/v1/towers/tw_abc/flights") => (200, r#"{"flights":[]}"#.into()),
        other => panic!("unexpected HTTP {other:?}"),
    });
    let env_ok = env_of(&[
        ("HC_TERMINAL_ID", "t-ctrl"),
        (SERVER_URL_ENV, &u_ok),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let res = run_flight_op(&SpaceRunner, &env_ok, |_, ctx| Ok(ctx.space.clone())).unwrap();
    assert_eq!(res, "tw_abc");
    assert_eq!(h_ok.join().unwrap().len(), 2);
    let _ = fs::remove_dir_all(&base);
}

fn mk_tower(id: &str, ws: Option<&str>, ended: Option<i64>) -> serde_json::Value {
    serde_json::json!({
        "id": id, "place_key": "/r", "place_path": "/r", "repo_label": "r",
        "ended_at": ended, "reports_enabled": false, "created_at": 0, "workspace_id": ws
    })
}

fn with_ok<R>(bodies: &[&str], f: impl FnOnce(&HttpClient) -> R) -> (R, Vec<String>) {
    let rec = RecordingHttp::with_responses(bodies.iter().map(|b| (200, (*b).into())).collect());
    let out = f(&HttpClient::new(
        crate::http::BaseUrl::Static(rec.url.clone()),
        None,
    ));
    (out, rec.finish().into_iter().map(|(_, p, _)| p).collect())
}

#[test]
fn session_tower_id_workspace_of_and_resolution_rules() {
    for (r, f, s, want) in [
        ("controller", "", "tw_1", Some("tw_1")),
        ("flight", "", "tw_2", Some("tw_2")),
        ("", "owl-1", "tw_3", Some("tw_3")),
        ("", "", "tw_1", None),
        ("Controller", "", "tw_1", None),
        ("controller", "", "", None),
    ] {
        let env = env_of(&[
            ("AIRPORT_ROLE", r),
            ("AIRPORT_FLIGHT", f),
            ("AIRPORT_SPACE", s),
        ]);
        assert_eq!(session_tower_id(&env).as_deref(), want);
    }
    for (id, ws, want) in [
        ("tw_1", Some("ws-1"), Some("ws-1")),
        ("tw_1", None, None),
        ("sp1", Some("ws-1"), Some("ws-1")),
        ("sp1", None, Some("sp1")),
    ] {
        let t: Tower = serde_json::from_value(mk_tower(id, ws, None)).unwrap();
        assert_eq!(workspace_of(&t), want);
    }
    let tw = mk_tower("tw_abc", Some("ws-1"), None).to_string();
    let tw_list = format!(r#"{{"towers":[{tw}]}}"#);
    let empty = r#"{"towers":[]}"#;

    let (t, p) = with_ok(&[&tw_list], |c| resolve_tower_by_ref(c, "ws-1").unwrap().id);
    assert_eq!(
        (t.as_str(), p),
        ("tw_abc", vec!["/api/v1/towers?workspace_id=ws-1".into()])
    );
    let (t, p) = with_ok(&[empty, &tw], |c| {
        resolve_tower_by_ref(c, "tw_abc").unwrap().id
    });
    assert_eq!(t, "tw_abc");
    assert_eq!(
        p,
        [
            "/api/v1/towers?workspace_id=tw_abc",
            "/api/v1/towers/tw_abc"
        ]
    );

    let sp_none = mk_tower("sp1", None, None).to_string();
    let (t, _) = with_ok(&[empty, &sp_none], |c| {
        resolve_tower_for_workspace(c, "sp1").unwrap()
    });
    assert_eq!(t.unwrap().id, "sp1");
    let (t, _) = with_ok(&[&tw_list, &sp_none], |c| {
        resolve_tower_for_workspace(c, "sp1").unwrap()
    });
    assert_eq!(t.unwrap().id, "sp1");
    for b in [
        mk_tower("sp1", Some("ws-other"), None),
        mk_tower("sp1", None, Some(1000)),
    ] {
        let (t, _) = with_ok(&[empty, &b.to_string()], |c| {
            resolve_tower_for_workspace(c, "sp1").unwrap()
        });
        assert!(t.is_none());
    }
    let (t, p) = with_ok(&[empty], |c| {
        resolve_tower_for_workspace(c, "tw_abc").unwrap()
    });
    assert!(t.is_none());
    assert_eq!(p, ["/api/v1/towers?workspace_id=tw_abc"]);
}
