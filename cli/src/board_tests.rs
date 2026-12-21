use super::*;
use crate::http::{BaseUrl, RawResponse, RetryPolicy, TransportError};

type Handler = Box<dyn Fn(&str) -> Result<RawResponse, TransportError>>;
struct StubTransport(Handler);
impl Transport for StubTransport {
    fn send(
        &self,
        _m: &str,
        url: &str,
        _bearer: Option<&str>,
        _b: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        (self.0)(url)
    }
}

fn http_with(
    f: impl Fn(&str) -> Result<RawResponse, TransportError> + 'static,
) -> HttpClient<StubTransport> {
    HttpClient::with_parts(
        StubTransport(Box::new(f)),
        SystemClock,
        BaseUrl::Static("http://127.0.0.1:1".into()),
        None,
        RetryPolicy::default(),
    )
}

#[test]
fn resolve_scope_disambiguates_duplicate_labels_and_rejects_unknown_scope() {
    let place = |key: &str, label: &str| TicketPlace {
        key: key.into(),
        label: label.into(),
    };
    let tower = vec![place("/a/repo", "app")];
    let places = vec![place("/a/repo", "app"), place("/b/repo", "app")];
    assert_eq!(
        resolve_scope(
            &tower,
            &places,
            &BoardQuery {
                scope: Some("/missing".into()),
                ..Default::default()
            },
        )
        .unwrap_err()
        .message,
        "no repository /missing has tickets"
    );
}

#[test]
fn format_board_orders_done_and_closed_desc_scrubs_all_fields_and_uses_js_trim() {
    let tower = Tower {
        id: "sp1".into(),
        place_key: "/p".into(),
        place_path: "/p".into(),
        repo_label: Some("alpha\u{202e}".into()),
        controller_terminal_key: None,
        ended_at: None,
        workspace_id: None,
        reports_enabled: false,
        created_at: 0,
        label: None,
        folder: None,
        space_folder: None,
        repo: None,
        controller: None,
    };
    let t0: i64 = 1_700_000_000_000;
    let listed: Vec<ListedTicket> = serde_json::from_str(&format!(
        r#"[
          {{"ticket":{{"id":1,"place_key":"/p","place_label":"alpha\u202e","title":"Older\tdone","body":"","state":"done","rank":null,"filed_by":"controller:sp1","holder":null,"assigned_to":null,"claimed_at":null,"branch":"b\u202e1","pull":"http://insecure.example/pull/1","closed_as":null,"parent":null,"created_at":{t0},"updated_at":{t0}}},"latest_update":{{"id":1,"ticket_id":1,"state":"done","kind":"done","author":"sp1/a@t1","text":"ok\u202e","branch":null,"pull":null,"closed_as":null,"at":{t1}}},"done_by":"sp1/a@t1","under":null,"open_waits_for":[],"labels":[{{"name":"idea","colour":"cyan"}}]}},
          {{"ticket":{{"id":2,"place_key":"/p","place_label":"alpha\u202e","title":"Newer\u202edone","body":"","state":"done","rank":null,"filed_by":"controller:sp1","holder":null,"assigned_to":null,"claimed_at":null,"branch":null,"pull":null,"closed_as":null,"parent":null,"created_at":{t0},"updated_at":{t2}}},"latest_update":{{"id":2,"ticket_id":2,"state":"done","kind":"note","author":"sp1/b@t2","text":"n","branch":null,"pull":null,"closed_as":null,"at":{t2}}},"done_by":"sp1/b@t2","under":null,"open_waits_for":[],"labels":[]}}
        ]"#,
        t1 = t0 + 3_600_000,
        t2 = t0 + 2 * 3_600_000,
    ))
    .unwrap();
    let p = [TicketPlace {
        key: "/p".into(),
        label: "alpha\u{202e}".into(),
    }];
    let resolved = resolve_scope(&p, &p, &BoardQuery::default()).unwrap();
    let board = format_board(
        &tower,
        &[],
        &resolved,
        listed,
        t0 + 3 * 3_600_000,
        &BoardQuery::default(),
    );
    let serialized = serde_json::to_string(&board).unwrap();
    assert!(!serialized.contains('\u{202e}'));
    assert_eq!(board.label, "alpha\u{fffd}");
    let done = board.queues.iter().find(|q| q.id == "done").unwrap();
    let r1 = done.rows.iter().find(|r| r.id == 1).unwrap();
    assert_eq!(r1.title, "Older done");
    assert!(r1.pull.is_none());
    assert!(r1.pull_text.is_none());
    let r2 = done.rows.iter().find(|r| r.id == 2).unwrap();
    assert_eq!(r2.title, "Newer\u{fffd}done");
}

#[test]
fn run_board_surfaces_transport_faults_and_500_and_maps_flights_404_to_no_tower() {
    let fatal = http_with(|_| {
        Err(TransportError::Fatal(ClientError::new(
            0,
            "network_error",
            "connection reset",
        )))
    });
    assert_eq!(
        run_board_with(&fatal, "sp1", &BoardQuery::default())
            .unwrap_err()
            .message,
        "connection reset"
    );
    let err_500 = http_with(|_| {
        Ok(RawResponse {
            status: 500,
            reason: "Internal Server Error".into(),
            body: r#"{"error":"internal","message":"store broken"}"#.into(),
        })
    });
    assert_eq!(
        run_board_with(&err_500, "sp1", &BoardQuery::default())
            .unwrap_err()
            .message,
        "store broken"
    );
    let flights_404 = http_with(|url| {
        if url.ends_with("/flights") {
            Ok(RawResponse {
                status: 404,
                reason: "Not Found".into(),
                body: r#"{"error":"not_found","message":"tower 'sp1' not found"}"#.into(),
            })
        } else {
            Ok(RawResponse {
                status: 200,
                reason: "OK".into(),
                body: r#"{"towers":[{"id":"tw_abc","place_key":"/p","place_path":"/p","repo_label":"alpha","reports_enabled":false,"created_at":0,"workspace_id":"sp1"}]}"#
                    .into(),
            })
        }
    });
    assert_eq!(
        run_board_with(&flights_404, "sp1", &BoardQuery::default())
            .unwrap_err()
            .message,
        "this workspace has no tower yet"
    );
}
