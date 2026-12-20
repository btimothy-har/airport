//! `airport upgrade` — releases are paused; instructs updating from the repository.

use crate::AirportError;

pub const PAUSED_MESSAGE: &str =
    "releases are paused: update by pulling the repository and running make airport";

pub fn run_upgrade() -> Result<u8, AirportError> {
    Err(AirportError::new(PAUSED_MESSAGE))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SystemClock;
    use crate::cli::run_cli;
    use crate::run::SystemRunner;
    use std::collections::HashMap;

    fn args(xs: &[&str]) -> Vec<String> {
        xs.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn upgrade_prints_paused_message_and_exits_one_while_keeping_role_guard() {
        let env: HashMap<String, String> = HashMap::new();
        let out = run_cli(
            &args(&["airport", "upgrade"]),
            &env,
            None,
            &SystemRunner,
            &SystemClock,
        );
        assert_eq!(out.code, 1);
        assert!(out.stdout.is_empty());
        assert_eq!(out.stderr, vec![PAUSED_MESSAGE]);

        let with_args = run_cli(
            &args(&["airport", "upgrade", "0.2.0", "--force"]),
            &env,
            None,
            &SystemRunner,
            &SystemClock,
        );
        assert_eq!(with_args.code, 1);
        assert!(with_args.stdout.is_empty());
        assert_eq!(with_args.stderr, vec![PAUSED_MESSAGE]);

        for role in ["controller", "flight"] {
            let mut role_env = HashMap::new();
            role_env.insert("AIRPORT_ROLE".into(), role.into());
            let refused = run_cli(
                &args(&["airport", "upgrade"]),
                &role_env,
                None,
                &SystemRunner,
                &SystemClock,
            );
            assert_eq!(refused.code, 1);
            assert!(refused.stdout.is_empty());
            assert_eq!(
                refused.stderr,
                vec![
                    "airport upgrade runs in a terminal of yours, not in a controller's or flight's session"
                ]
            );
        }
    }
}
