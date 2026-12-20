use crate::SystemClock;
use crate::auth::user_shell;
use crate::cli::{USAGE, run_cli};
use crate::messages::{parse_assign_args, parse_send_args};
use crate::new_flight::{NEW_USAGE, parse_new_flight};
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::status::parse_status_args;
use crate::test_env::env_of;

struct ForbidRunner;

impl CommandRunner for ForbidRunner {
    fn run(&self, program: &str, args: &[&str], _options: RunOptions<'_>) -> CommandOutput {
        panic!("argument parsing error must not run external command: {program} {args:?}");
    }
}

fn sv(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_string()).collect()
}

#[test]
fn usage_text_and_unknown_or_prototype_commands_print_exact_usage_without_running() {
    let expected_usage = "usage: airport new | start <flight> | assign <flight> <ticket> [text...] | send <flight> [text...] | close <flight> | status [--json [--with-text]] | sessions [<flight>] [--limit <n>] | flightplan show <flight> | flightplan continue <flight> <holds> <words...> | flightplan approve <flight> <holds> [words...] | flightplan refuse <flight> <holds> <reason...> | tickets [--closed] | ticket <n> [--json [--space <id>]] | scratchpad [--space <id>] [--struck] | board <space id> [--scope tower|all|<place key>] [--assignee <name>|-] [--label <name>] [--find <text>] | open <yazi|lazygit|tickets|tickets-tab|tower> | tower release [<folder>] | place set|list|show|remove ... | install <herdr home> [--server <path> | --local] | server-agent <on|off|restart|status> | upgrade [<version>] [--force] | park | version";
    assert_eq!(USAGE, expected_usage);

    let runner = ForbidRunner;
    let clock = SystemClock;
    let env = env_of(&[]);

    for args in [
        &["airport"][..],
        &["airport", "unknown"][..],
        &["airport", "tick"][..],
        &["airport", "starting"][..],
        &["airport", "new-flight"][..],
        &["airport", "constructor"][..],
        &["airport", "toString"][..],
        &["airport", "__proto__"][..],
    ] {
        let out = run_cli(&sv(args), &env, None, &runner, &clock);
        assert_eq!(out.code, 1, "args={args:?}");
        assert!(out.stdout.is_empty(), "args={args:?}");
        assert_eq!(out.stderr, vec![expected_usage], "args={args:?}");
    }
}

#[test]
fn parse_new_flight_rejects_all_invalid_json_shapes_and_accepts_empty_strings_and_user_shell() {
    let bad_shapes = [
        "",
        "not json",
        "[]",
        "null",
        r#"{"id":"a","title":"Checkout flow"}"#,
        r#"{"id":"a","charter":"Build it"}"#,
        r#"{"id":null,"title":"Checkout flow","charter":"Build it"}"#,
        r#"{"id":"a","title":"Checkout flow","charter":"Build it","repo":3}"#,
        r#"{"id":7,"title":"Checkout flow","charter":"Build it"}"#,
        r#"{"id":"a","title":"Checkout flow","charter":["Build it"]}"#,
        r#"{"id":"a","title":5,"charter":"Build it"}"#,
        r#"{"id":"a","title":["Checkout flow"],"charter":"Build it"}"#,
        r#"{"id":"a","title":null,"charter":"Build it"}"#,
        r#"{"id":["a"],"title":"Checkout flow","charter":"Build it"}"#,
        r#"{"id":"a","title":"Checkout flow","charter":null}"#,
        r#"{"id":"a","title":"Checkout flow","charter":"Build it","repo":null}"#,
        r#"{"id":"a","title":"Checkout flow","charter":"Build it","repo":["x"]}"#,
        r#"{"id":"a","title":"Checkout flow","charter":"Build it","effort":3}"#,
        r#"{"id":"a","title":"Checkout flow","charter":"Build it","effort":null}"#,
        r#"{"id":"a","title":"Checkout flow","charter":"Build it","effort":["hi"]}"#,
        r#""a""#,
        "7",
    ];
    for raw in bad_shapes {
        assert_eq!(
            parse_new_flight(raw).unwrap_err().message,
            NEW_USAGE,
            "raw={raw:?}"
        );
    }

    // Valid shapes with empty strings pass JSON parsing (validated by the operation).
    for raw in [
        r#"{"id":"","title":"Checkout flow","charter":"Build it"}"#,
        r#"{"id":"a","title":"","charter":"Build it"}"#,
        r#"{"id":"a","title":"Checkout flow","charter":""}"#,
        r#"{"id":"a","title":"Checkout flow","charter":"Build it","repo":""}"#,
    ] {
        assert!(parse_new_flight(raw).is_ok(), "raw={raw:?}");
    }

    // SHELL resolution matches TypeScript: unset or empty -> /bin/zsh, otherwise verbatim (including " ").
    assert_eq!(user_shell(&env_of(&[])), "/bin/zsh");
    assert_eq!(user_shell(&env_of(&[("SHELL", "")])), "/bin/zsh");
    assert_eq!(
        user_shell(&env_of(&[("SHELL", "/usr/bin/fish")])),
        "/usr/bin/fish"
    );
    assert_eq!(user_shell(&env_of(&[("SHELL", " ")])), " ");
}

#[test]
fn parse_status_assign_start_close_and_send_edge_cases() {
    // status --json in any position.
    for args in [
        &["x", "--json"][..],
        &["--json", "x"][..],
        &["x", "--json", "y"][..],
    ] {
        assert!(parse_status_args(&sv(args)).json, "args={args:?}");
    }

    // status --json must be spelled exactly.
    for arg in [
        "--JSON", "--Json", "--jsonx", "--json=1", "-json", "json", "-j", " --json",
    ] {
        assert!(!parse_status_args(&sv(&[arg])).json, "arg={arg:?}");
    }

    // All 13 invalid assign argument combinations.
    for bad in [
        &[][..],
        &["a"][..],
        &["a", "x"][..],
        &["a", "0"][..],
        &["a", "#0"][..],
        &["a", "1.5"][..],
        &["a", "-1"][..],
        &["a", "3x"][..],
        &["a", "#"][..],
        &["a", "##3"][..],
        &["a", ""][..],
        &["3", "a"][..],
        &["", "3"][..],
    ] {
        assert_eq!(
            parse_assign_args(&sv(bad)).unwrap_err().message,
            "assign needs flight, ticket",
            "bad={bad:?}"
        );
    }

    // start and close with only -- flags or empty first arg fail before running anything.
    let runner = ForbidRunner;
    let clock = SystemClock;
    let env = env_of(&[]);
    for (args, expected) in [
        (&["airport", "start"][..], "start needs flight"),
        (&["airport", "start", "--abandon"][..], "start needs flight"),
        (&["airport", "start", "", "owl-1"][..], "start needs flight"),
        (&["airport", "close"][..], "close needs flight"),
        (&["airport", "close", "--abandon"][..], "close needs flight"),
        (&["airport", "close", "", "owl-1"][..], "close needs flight"),
    ] {
        let out = run_cli(&sv(args), &env, None, &runner, &clock);
        assert_eq!(out.code, 1, "args={args:?}");
        assert!(out.stdout.is_empty(), "args={args:?}");
        assert_eq!(out.stderr, vec![expected], "args={args:?}");
    }

    // send with an empty argument after the flight id fails without reading stdin.
    assert_eq!(
        parse_send_args(&sv(&["owl-1", ""]), Some("from stdin"))
            .unwrap_err()
            .message,
        "send needs flight, text"
    );
    assert_eq!(
        parse_send_args(&sv(&["owl-1", "hi"]), Some("ignored stdin")).unwrap(),
        ("owl-1".to_string(), "hi".to_string())
    );
}
