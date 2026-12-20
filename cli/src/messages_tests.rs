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
