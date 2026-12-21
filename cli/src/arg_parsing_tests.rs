use crate::cli::{USAGE, run_cli};
use airport_machine::SystemClock;
use airport_machine::env_of;
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions};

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
    let runner = ForbidRunner;
    let clock = SystemClock;
    let env = env_of(&[]);

    for args in [
        &["airport"][..],
        &["airport", "unknown"][..],
        &["airport", "new"][..],
        &["airport", "start", "owl-1"][..],
        &["airport", "close", "owl-1"][..],
        &["airport", "park"][..],
        &["airport", "status"][..],
        &["airport", "constructor"][..],
        &["airport", "toString"][..],
        &["airport", "__proto__"][..],
    ] {
        let out = run_cli(&sv(args), &env, None, &runner, &clock);
        assert_eq!(out.code, 1, "args={args:?}");
        assert!(out.stdout.is_empty(), "args={args:?}");
        assert_eq!(out.stderr, vec![USAGE], "args={args:?}");
    }
}
