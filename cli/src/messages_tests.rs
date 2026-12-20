use super::*;
use crate::text::check_text;

fn sv(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_string()).collect()
}

#[test]
fn parses_send_args_and_validates_text_and_sender_ids() {
    assert_eq!(
        parse_send_args(&sv(&["owl-1", "hi", "there"]), None).unwrap(),
        ("owl-1".into(), "hi there".into())
    );
    assert_eq!(
        parse_send_args(&sv(&["owl-1"]), Some("  from stdin \n")).unwrap(),
        ("owl-1".into(), "from stdin".into())
    );
    for (args, stdin) in [
        (&[][..], Some("hi")),
        (&["owl-1"][..], Some("   \n")),
        (&["owl-1", ""][..], None),
    ] {
        assert_eq!(
            parse_send_args(&sv(args), stdin).unwrap_err().message,
            "send needs flight, text"
        );
    }
    assert!(check_text("send", &"a".repeat(2001), false, false).is_ok());
    assert_eq!(
        check_text("send", "   ", true, true).unwrap_err().message,
        "send needs a text of 1 to 2000 characters, not all blank, with no control character or line separator but newline and tab"
    );
    assert_eq!(
        check_text("send", "a\x1bb", false, false)
            .unwrap_err()
            .message,
        "send needs a text with no control character or line separator but newline and tab"
    );
    for tagged in [
        "<hc>",
        "</SYSTEM-reminder>",
        "<\u{200B}hc>",
        "\u{FF1C}system-note>",
    ] {
        assert_eq!(
            check_text("send", tagged, false, false)
                .unwrap_err()
                .message,
            "send needs a text with no <hc> or <system-…> tag"
        );
    }
    assert!(!unfit_sender("controller"));
    assert!(!unfit_sender("owl-1"));
    for bad in ["", "Owl-1", "1owl", "owl_1", "a".repeat(25).as_str()] {
        assert!(unfit_sender(bad), "expected unfit_sender({bad:?})");
    }
}

#[test]
fn parses_assign_args_validates_2000_char_limit_and_checks_may_take() {
    assert_eq!(
        parse_assign_args(&sv(&["owl-1", "#99999", "go", "now"])).unwrap(),
        ("owl-1".into(), 99999, "go now".into())
    );
    assert_eq!(
        parse_assign_args(&sv(&["owl-1", "42"])).unwrap(),
        ("owl-1".into(), 42, String::new())
    );
    for bad in [
        &[][..],
        &["owl-1"][..],
        &["owl-1", "0"][..],
        &["owl-1", "x"][..],
    ] {
        assert_eq!(
            parse_assign_args(&sv(bad)).unwrap_err().message,
            "assign needs flight, ticket"
        );
    }
    assert!(check_text("assign", &"a".repeat(2000), false, true).is_ok());
    assert_eq!(
        check_text("assign", &"a".repeat(2001), false, true)
            .unwrap_err()
            .message,
        "assign needs a text of at most 2000 characters, with no control character or line separator but newline and tab"
    );
    assert!(may_take("sp1/a@t2", "sp1/a@t1", &["a", "b"]));
    assert!(may_take("sp1/a@t2", "sp1/closed@t9", &["a", "b"]));
    assert!(!may_take("sp1/a@t2", "sp1/b@t9", &["a", "b"]));
    assert!(!may_take("sp1/a@t2", "sp2/c@t9", &["a", "b"]));
}

#[test]
fn finish_wait_routes_non_delivered_response_after_stop_through_stopped_handler() {
    use airport_protocol::WaitOutcome;

    let stopped = AtomicBool::new(true);
    let err = finish_wait(
        WaitCall::Finished(Ok(Some(WaitOutcome::Withdrawn))),
        &stopped,
        |o| !is_delivered(*o),
        || AirportError::new("stopped-handler"),
        |o| {
            throw_for_wait_outcome(o, "a", false)?;
            Ok("sent to a".into())
        },
    )
    .unwrap_err();
    assert_eq!(err.message, "stopped-handler");

    let in_flight_err = finish_wait(
        WaitCall::<Option<WaitOutcome>>::StoppedInFlight,
        &stopped,
        |_| false,
        || AirportError::new("stopped-handler"),
        |_| Ok("sent to a".into()),
    )
    .unwrap_err();
    assert_eq!(in_flight_err.message, "stopped-handler");
    // Delivered outcome still succeeds even if stop arrived right after.
    let ok = finish_wait(
        WaitCall::Finished(Ok(Some(WaitOutcome::IdleStarted))),
        &stopped,
        |o| !is_delivered(*o),
        || AirportError::new(STOPPED_SEND),
        |_| Ok("sent to a".into()),
    )
    .unwrap();
    assert_eq!(ok, "sent to a");

    // Without stop, non-delivered outcome uses the normal wait-outcome refusal.
    let not_stopped = AtomicBool::new(false);
    let timeout_err = finish_wait(
        WaitCall::Finished(Ok(Some(WaitOutcome::Withdrawn))),
        &not_stopped,
        |o| !is_delivered(*o),
        || AirportError::new(STOPPED_SEND),
        |o| {
            throw_for_wait_outcome(o, "a", false)?;
            Ok("sent to a".into())
        },
    )
    .unwrap_err();
    assert!(
        timeout_err
            .message
            .contains("did not take the message within 5 s")
    );
}
