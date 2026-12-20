use super::*;
use airport_protocol::{CloseReason, ListedTicket, TicketState, TicketUpdate, TicketUpdateKind};

#[test]
fn option_and_ticket_parsing_cover_valued_options_and_bounds() {
    let v = |xs: &[&str]| xs.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
    let a = v(&["sp1", "--find", "--assignee"]);
    assert_eq!(option_of(&a, "--find", 1), Ok(Some("--assignee".into())));
    assert_eq!(option_of(&a, "--assignee", 1), Ok(None));
    let b = v(&["sp1", "--limit", "--scope", "all"]);
    assert_eq!(option_of(&b, "--scope", 1), Ok(Some("all".into())));
    let err = option_of(&v(&["sp1", "--scope"]), "--scope", 1).unwrap_err();
    assert_eq!(err.message, "--scope needs a value");
    for (raw, want) in [
        (Some("1"), Some(1)),
        (Some("#42"), Some(42)),
        (Some("9007199254740991"), Some(9_007_199_254_740_991)),
        (Some("9007199254740992"), None),
        (Some("0"), None),
        (Some("-1"), None),
        (Some("+1"), None),
        (Some("#+1"), None),
        (Some("##1"), None),
        (Some("1x"), None),
        (None, None),
    ] {
        assert_eq!(parse_ticket_id(raw), want, "raw={raw:?}");
    }
}

#[test]
fn links_names_waits_badges_and_time_format_match_contract() {
    assert_eq!(clean("x\ty\nz\x07"), "x y\nz\u{fffd}");
    for (raw, want) in [
        (
            "HTTPS://github.com/o/r/pull/40",
            Some("https://github.com/o/r/pull/40"),
        ),
        ("http://x/pull/1", None),
        ("javascript:alert(1)", None),
        ("file:///etc/passwd", None),
        ("https:", None),
        ("text", None),
    ] {
        assert_eq!(https_url(Some(raw)).as_deref(), want, "raw={raw}");
    }
    let flights = [FlightRecord {
        id: "a".into(),
        title: "Fix".into(),
        charter: String::new(),
        repo: airport_protocol::PlaceRef {
            key: "/p".into(),
            label: "p".into(),
            main: "/p".into(),
            folder: None,
        },
        effort: None,
        terminal: "t1".into(),
        launched: 0,
        copy: airport_protocol::WorkingCopyRecord {
            kind: airport_protocol::WorkingCopyKind::Full,
            path: "/wt".into(),
            branch: "b".into(),
            base: "main".into(),
            subfolder: None,
            custom: None,
        },
    }];
    assert_eq!(who("controller:sp1", Some("sp1")), "controller");
    assert_eq!(who("sp1/a@t1", Some("sp1")), "a");
    assert_eq!(who("sp10/a@t1", Some("sp1")), "sp10/a@t1");
    assert_eq!(who("sp1/a@t1", None), "sp1/a@t1");
    assert_eq!(holder_text("sp1/a@t1", Some("sp1"), &flights), "a · Fix");
    assert_eq!(holder_text("sp1/a@t2", Some("sp1"), &flights), "a");
    assert_eq!(holder_text("sp10/a@t1", Some("sp1"), &flights), "sp10/a@t1");
    assert_eq!(
        state_badge(TicketState::Closed, None),
        closed_badge(CloseReason::Dropped)
    );
    assert_eq!(
        state_badge(TicketState::Closed, Some(CloseReason::Merged)).text,
        "merged"
    );
    assert_eq!(
        chips_of(&[airport_protocol::TicketLabel {
            name: airport_protocol::LabelName("a\x07b".into()),
            colour: airport_protocol::LabelColour::Red,
        }])[0]
            .text,
        "a\u{fffd}b"
    );
}

#[test]
fn map_ticket_update_and_latest_of_read_server_kind() {
    use CloseReason::{Completed, Dropped, Merged};
    use LogKind as L;
    use TicketState::*;
    use TicketUpdateKind as K;
    let (a, c) = ("sp1/a@t1", "controller:sp1");
    let check = |kind,
                 state,
                 author: &str,
                 text: &str,
                 ca,
                 fb,
                 wn: Option<&str>,
                 wl: Option<(LogKind, &str)>,
                 wlat: Option<(LogKind, &str)>| {
        let u = TicketUpdate {
            id: 1,
            ticket_id: 1,
            state,
            kind,
            author: author.into(),
            text: text.into(),
            branch: None,
            pull: None,
            closed_as: ca,
            at: 100,
        };
        let m = map_ticket_update(&u, fb);
        assert_eq!(
            m.note
                .as_ref()
                .map(|x| (x.author.as_str(), x.body.as_str(), x.at)),
            wn.map(|b| (author, b, 100)),
            "{kind:?}/{state:?}"
        );
        assert_eq!(
            m.log
                .as_ref()
                .map(|x| (x.kind, x.author.as_str(), x.text.as_str(), x.at)),
            wl.map(|(k, t)| (k, author, t, 100)),
            "{kind:?}/{state:?}"
        );
        match wlat {
            Some((k, t)) => assert_eq!(
                m.latest,
                LatestItem::Log(LogItem {
                    kind: k,
                    author: author.into(),
                    text: t.into(),
                    at: 100,
                }),
                "{kind:?}/{state:?}"
            ),
            None => assert_eq!(
                m.latest,
                LatestItem::Note {
                    author: author.into(),
                    at: 100,
                },
                "{kind:?}/{state:?}"
            ),
        }
        assert_eq!(m.latest.at(), 100);
    };
    let ok = Some("hi");
    check(
        K::Filed,
        New,
        c,
        "hi",
        None,
        None,
        None,
        Some((L::Filed, "hi")),
        Some((L::Filed, "")),
    );
    check(K::Note, Claimed, a, "hi", None, None, ok, None, None);
    check(
        K::Note,
        Claimed,
        a,
        "\u{feff}",
        None,
        None,
        None,
        None,
        Some((L::Claimed, "")),
    );
    check(
        K::Note,
        Claimed,
        a,
        "\u{0085}",
        None,
        None,
        Some("\u{0085}"),
        None,
        None,
    );
    check(
        K::Note,
        Blocked,
        a,
        "  ",
        None,
        None,
        None,
        None,
        Some((L::Blocked, "")),
    );
    check(
        K::Note,
        Ready,
        c,
        "",
        None,
        None,
        None,
        None,
        Some((L::Promoted, "")),
    );
    check(
        K::Note,
        New,
        c,
        "",
        None,
        None,
        None,
        None,
        Some((L::Filed, "")),
    );
    check(
        K::Note,
        Done,
        a,
        "",
        None,
        None,
        None,
        None,
        Some((L::Done, "")),
    );
    check(
        K::Promote,
        Ready,
        c,
        "hi",
        None,
        None,
        ok,
        Some((L::Promoted, "hi")),
        Some((L::Promoted, "hi")),
    );
    check(
        K::Rerank,
        Ready,
        c,
        "",
        None,
        None,
        None,
        None,
        Some((L::Promoted, "")),
    );
    check(K::Rerank, Ready, c, "hi", None, None, ok, None, None);
    check(
        K::Claim,
        Claimed,
        a,
        "",
        None,
        None,
        None,
        Some((L::Claimed, "")),
        Some((L::Claimed, "")),
    );
    check(
        K::Takeover,
        Claimed,
        a,
        "hi",
        None,
        None,
        ok,
        Some((L::Claimed, "hi")),
        Some((L::Claimed, "")),
    );
    check(
        K::Block,
        Blocked,
        a,
        "wait",
        None,
        None,
        None,
        Some((L::Blocked, "wait")),
        Some((L::Blocked, "wait")),
    );
    check(
        K::Done,
        Done,
        a,
        "hi",
        None,
        None,
        ok,
        Some((L::Done, "")),
        Some((L::Done, "")),
    );
    check(
        K::Release,
        Ready,
        a,
        "hi",
        None,
        None,
        None,
        Some((L::Released, "hi")),
        Some((L::Released, "hi")),
    );
    check(
        K::ReleaseSessionEnd,
        Ready,
        a,
        "hi",
        None,
        None,
        None,
        Some((L::Released, "hi")),
        Some((L::Released, "hi")),
    );
    check(
        K::ReleaseWorkspaceGone,
        Ready,
        a,
        "hi",
        None,
        None,
        None,
        Some((L::Released, "hi")),
        Some((L::Released, "hi")),
    );
    check(
        K::Return,
        Ready,
        a,
        "",
        None,
        None,
        None,
        Some((L::Released, "")),
        Some((L::Released, "")),
    );
    check(
        K::Close,
        Closed,
        c,
        "ok",
        Some(Merged),
        None,
        None,
        Some((L::Closed, "merged\nok")),
        Some((L::Closed, "merged")),
    );
    check(
        K::Close,
        Closed,
        c,
        "",
        Some(Dropped),
        Some(Merged),
        None,
        Some((L::Closed, "dropped")),
        Some((L::Closed, "dropped")),
    );
    check(
        K::Close,
        Closed,
        c,
        "",
        None,
        Some(Completed),
        None,
        Some((L::Closed, "completed")),
        Some((L::Closed, "completed")),
    );
    check(
        K::Close,
        Closed,
        c,
        "",
        None,
        None,
        None,
        Some((L::Closed, "dropped")),
        Some((L::Closed, "dropped")),
    );
    let mut item: ListedTicket = serde_json::from_str(
        r#"{"ticket":{"id":1,"place_key":"/p","place_label":"p","title":"t","body":"b","state":"closed","rank":null,"filed_by":"controller:sp1","holder":null,"assigned_to":null,"claimed_at":null,"branch":null,"pull":null,"closed_as":"merged","parent":null,"created_at":100,"updated_at":200},"latest_update":{"id":2,"ticket_id":1,"state":"closed","kind":"close","author":"controller:sp1","text":"","branch":null,"pull":null,"closed_as":null,"at":200},"done_by":null,"under":null,"open_waits_for":[],"labels":[]}"#,
    )
    .unwrap();
    assert_eq!(
        latest_of(&item),
        LatestItem::Log(LogItem {
            kind: L::Closed,
            author: c.into(),
            text: "merged".into(),
            at: 200,
        })
    );
    item.latest_update = None;
    assert_eq!(
        latest_of(&item),
        LatestItem::Log(LogItem {
            kind: L::Filed,
            author: c.into(),
            text: String::new(),
            at: 100,
        })
    );
}

#[test]
fn extracts_terminal_after_last_at_sign() {
    assert_eq!(terminal_of_session("sp1/owl-1@t9"), Some("t9"));
    assert_eq!(terminal_of_session("sp1/a@b@t9"), Some("t9"));
    assert_eq!(terminal_of_session("controller:sp1"), None);
}
