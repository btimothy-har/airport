use super::folder_claim::{
    FolderClaimErrorKind, end_tower_with_client, list_folder_claims, revoke_controller_token,
    run_tower,
};
use crate::http::{
    BaseUrl, ClientError, HttpClient, RawResponse, RetryPolicy, Transport, TransportError,
};
use crate::places::SERVER_OLDER_MESSAGE;
use crate::test_support::FakeHttp;
use airport_machine::{SystemClock, env_of};
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

fn raw(status: u16, body: &str) -> RawResponse {
    RawResponse {
        status,
        reason: String::new(),
        body: body.into(),
    }
}

#[test]
fn list_folder_claims_maps_missing_route_404() {
    let http = FakeHttp::new(&[raw(404, "not found")]);
    let err = list_folder_claims(&http.client(), Some("/repos/alpha")).unwrap_err();
    assert_eq!(err.kind, FolderClaimErrorKind::ServerOlder);
    assert_eq!(err.message, SERVER_OLDER_MESSAGE);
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
fn run_tower_enforces_plain_terminal_and_server_url_guards() {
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

#[test]
fn end_tower_prints_checkout_outcome_and_warns_on_timeout() {
    let tower_json = r#"{"id":"tw_0000000000000001","place_key":"/work/app","label":"app","created_at":1,"ended_at":null,"workspace_id":null,"space_folder":null,"repo":null,"reports_enabled":false,"controller_checkout_path":null,"controller":null}"#;
    let list_body = format!(r#"{{"towers":[{tower_json}]}}"#);
    let end_body = format!(
        r#"{{"tower":{tower_json},"ended":true,"released_tickets":[],"checkout_line":"Its working copy /wt/app/controller-tw_0000000000000001 was removed; what was not committed is in /wt/app/controller-tw_0000000000000001.patch, kept for 30 days"}}"#
    );
    let home = std::env::temp_dir().join(format!("airport-end-cli-{}", std::process::id()));
    let http = FakeHttp::new(&[raw(200, &list_body), raw(200, &end_body)]);
    let out = end_tower_with_client(&http.client(), &home, "/work/app").unwrap();
    assert!(
        out.contains("Ended tower tw_0000000000000001 for /work/app.")
            && out.contains("kept for 30 days"),
        "unexpected output: {out}"
    );

    struct TimeoutPost(String);
    impl Transport for TimeoutPost {
        fn send(
            &self,
            method: &str,
            _: &str,
            _: Option<&str>,
            _: Option<&str>,
        ) -> Result<RawResponse, TransportError> {
            if method == "GET" {
                Ok(raw(200, &self.0))
            } else {
                Err(TransportError::Fatal(ClientError::new(
                    0,
                    "timeout",
                    "timeout waiting for response",
                )))
            }
        }
    }
    let timeout_client = HttpClient::with_parts(
        TimeoutPost(list_body),
        SystemClock,
        BaseUrl::Static("http://127.0.0.1:1".into()),
        None,
        RetryPolicy::default(),
    );
    let err = end_tower_with_client(&timeout_client, &home, "/work/app").unwrap_err();
    assert!(
        err.message.contains("the tower may have ended")
            && err.message.contains("checkout may still be being saved"),
        "unexpected timeout error: {}",
        err.message
    );
}
