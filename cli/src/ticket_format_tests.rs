use super::*;
use airport_protocol::{
    CloseReason, LabelColour, LabelName, ListedTicket, TicketLabel, TicketState, TicketUpdate,
    TicketUpdateKind,
};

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
    for sep in [
        "\r\n", "\n", "\r", "\u{000b}", "\u{000c}", "\u{0085}", "\u{2028}", "\u{2029}",
    ] {
        assert_eq!(first_line(&format!("one{sep}two")), "one", "sep={sep:?}");
    }
    for (raw, want) in [
        (
            "HTTPS://GITHUB.COM/o/r/pull/40",
            Some("https://github.com/o/r/pull/40"),
        ),
        ("https://example.com:443", Some("https://example.com/")),
        (
            "https:example.com/pull/1",
            Some("https://example.com/pull/1"),
        ),
        ("https://ex.com/a b", Some("https://ex.com/a%20b")),
        ("https://ex.com/a\\b", Some("https://ex.com/a/b")),
        (
            "https://bücher.de/pull/1",
            Some("https://xn--bcher-kva.de/pull/1"),
        ),
        ("http://x/pull/1", None),
        ("javascript:alert(1)", None),
        ("file:///etc/passwd", None),
        ("https:", None),
        ("text", None),
    ] {
        assert_eq!(https_url(Some(raw)).as_deref(), want, "raw={raw}");
    }
    assert_eq!(pull_text("https://github.com/o/r/pull/40"), "#40");
    assert_eq!(pull_text("https:example.com/pull/1"), "#1");
    assert_eq!(
        pull_text("https://github.com/o/r/pull/40/files"),
        "pull request"
    );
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
    assert_eq!(waits_for_text(&[1, 2, 3]), "waits for #1, #2, #3");
    assert_eq!(
        waits_for_text(&[1, 2, 3, 4]),
        "waits for #1, #2, #3 +1 more"
    );
    assert_eq!(ago(1_000, 30_000), "now");
    assert_eq!(ago(0, 60_000), "1m");
    assert_eq!(ago(0, 3_600_000), "1h");
    assert_eq!(ago(0, 86_400_000), "1d");
    assert_eq!(ago(0, 30 * 86_400_000), "30d");

    let mut tw = airport_protocol::Tower {
        id: "sp1".into(),
        place_key: "/a/b".into(),
        place_path: "/a/b".into(),
        repo_label: Some("repo".into()),
        controller_terminal_key: None,
        taken_from: None,
        reports_enabled: false,
        created_at: 0,
        label: Some("explicit".into()),
        folder: None,
        space_folder: None,
        repo: None,
        controller: None,
    };
    assert_eq!(crate::flight_state::tower_label(&tw), Some("explicit"));
    tw.label = None;
    assert_eq!(crate::flight_state::tower_label(&tw), Some("repo"));
    tw.repo_label = None;
    assert_eq!(crate::flight_state::tower_label(&tw), Some("b"));
    tw.place_path = "/".into();
    assert_eq!(crate::flight_state::tower_label(&tw), None);
    assert_eq!(
        state_badge(TicketState::Closed, None),
        closed_badge(CloseReason::Dropped)
    );
    assert_eq!(
        state_badge(TicketState::Closed, Some(CloseReason::Merged)).text,
        "merged"
    );
    assert_eq!(
        chips_of(&[TicketLabel {
            name: LabelName("a\x07b".into()),
            colour: LabelColour::Cyan,
        }]),
        vec![Chip {
            text: "a\u{fffd}b".into(),
            tone: "ansi6",
        }]
    );
}

#[test]
fn stamp_and_ago_respect_non_utc_tz() {
    if std::env::var_os("AIRPORT_TEST_TZ_CHILD").is_some() {
        let cross_day_ms = 1_730_673_000_000_i64; // 2024-11-03 22:30 UTC -> 2024-11-04 04:00 IST-5:30
        assert_eq!(stamp(cross_day_ms), "2024-11-04 04:00");
        assert_eq!(ago(cross_day_ms, cross_day_ms + 31 * 86_400_000), "Nov 4");
        return;
    }
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "ticket_format::tests::stamp_and_ago_respect_non_utc_tz",
            "--nocapture",
        ])
        .env("TZ", "IST-5:30")
        .env("AIRPORT_TEST_TZ_CHILD", "1")
        .status()
        .unwrap();
    assert!(status.success(), "TZ child test failed");
}

#[test]
fn map_ticket_update_and_latest_of_read_server_kind() {
    use CloseReason::{Completed, Dropped, Merged};
    use TicketState::*;
    use TicketUpdateKind as K;
    let render = |item: &LatestItem| match item {
        LatestItem::Note { author, .. } => format!("note by {}", who(author, Some("sp1"))),
        LatestItem::Log(l) => log_line(l.kind, &l.author, &l.text, Some("sp1")),
    };
    let (a, c) = ("sp1/a@t1", "controller:sp1");
    let check = |kind, state, author: &str, text: &str, ca, fb, wn, wl: Option<&str>, wlat| {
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
            m.note.as_ref().map(|x| x.body.as_str()),
            wn,
            "{kind:?}/{state:?}"
        );
        assert_eq!(
            m.log
                .as_ref()
                .map(|x| log_line(x.kind, &x.author, &x.text, Some("sp1")))
                .as_deref(),
            wl
        );
        assert_eq!(render(&m.latest), wl.unwrap_or(wlat));
        assert_eq!(m.latest.at(), 100);
        if kind == K::Close && !trim_js(text).is_empty() {
            assert!(m.log.as_ref().unwrap().text.ends_with(&format!("\n{text}")));
        }
    };
    let pr = "promoted into the queue by controller";
    let (fl, dn, cl) = ("filed by controller", "reported done by a", "claimed by a");
    let (rl, bl) = ("released by a: hi", "blocked by a: wait");
    let (cm, cc, cd) = (
        "closed as merged by controller",
        "closed as completed by controller",
        "closed as dropped by controller",
    );
    let ok = Some("hi");
    check(K::Filed, New, c, "hi", None, None, None, Some(fl), "");
    check(K::Note, Claimed, a, "hi", None, None, ok, None, "note by a");
    check(K::Note, Claimed, a, "\u{feff}", None, None, None, None, cl);
    check(
        K::Note,
        Claimed,
        a,
        "\u{0085}",
        None,
        None,
        Some("\u{0085}"),
        None,
        "note by a",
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
        "blocked by a",
    );
    check(K::Note, Ready, c, "", None, None, None, None, pr);
    check(K::Note, New, c, "", None, None, None, None, fl);
    check(K::Note, Done, a, "", None, None, None, None, dn);
    check(K::Promote, Ready, c, "hi", None, None, ok, Some(pr), "");
    check(K::Rerank, Ready, c, "", None, None, None, None, pr);
    check(
        K::Rerank,
        Ready,
        c,
        "hi",
        None,
        None,
        ok,
        None,
        "note by controller",
    );
    check(K::Claim, Claimed, a, "", None, None, None, Some(cl), "");
    check(K::Takeover, Claimed, a, "hi", None, None, ok, Some(cl), "");
    check(K::Block, Blocked, a, "wait", None, None, None, Some(bl), "");
    check(K::Done, Done, a, "hi", None, None, ok, Some(dn), "");
    check(K::Release, Ready, a, "hi", None, None, None, Some(rl), "");
    check(
        K::ReleaseSessionEnd,
        Ready,
        a,
        "hi",
        None,
        None,
        None,
        Some(rl),
        "",
    );
    check(
        K::ReleaseWorkspaceGone,
        Ready,
        a,
        "hi",
        None,
        None,
        None,
        Some(rl),
        "",
    );
    check(
        K::Return,
        Ready,
        a,
        "",
        None,
        None,
        None,
        Some("released by a"),
        "",
    );
    check(
        K::Close,
        Closed,
        c,
        "ok",
        Some(Merged),
        None,
        None,
        Some(cm),
        "",
    );
    check(
        K::Close,
        Closed,
        c,
        "",
        Some(Dropped),
        Some(Merged),
        None,
        Some(cd),
        "",
    );
    check(
        K::Close,
        Closed,
        c,
        "",
        None,
        Some(Completed),
        None,
        Some(cc),
        "",
    );
    check(K::Close, Closed, c, "", None, None, None, Some(cd), "");

    let mut item: ListedTicket = serde_json::from_str(
        r#"{"ticket":{"id":1,"place_key":"/p","place_label":"p","title":"t","body":"b","state":"closed","rank":null,"filed_by":"controller:sp1","holder":null,"assigned_to":null,"claimed_at":null,"branch":null,"pull":null,"closed_as":"merged","parent":null,"created_at":100,"updated_at":200},"latest_update":{"id":2,"ticket_id":1,"state":"closed","kind":"close","author":"controller:sp1","text":"","branch":null,"pull":null,"closed_as":null,"at":200},"done_by":null,"under":null,"open_waits_for":[],"labels":[]}"#,
    )
    .unwrap();
    let got = latest_of(&item);
    assert_eq!((render(&got), got.at()), (cm.into(), 200));
    item.latest_update = None;
    let fallback = latest_of(&item);
    assert_eq!((render(&fallback), fallback.at()), (fl.into(), 100));
}
