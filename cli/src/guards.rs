//! Session and agent-shell accident guards.
//!
//! These are guards against mistakes, not security barriers: they rest on `AIRPORT_ROLE` and
//! `OMPCODE`, which a session can set or unset.

use crate::AirportError;
use airport_machine::Env;

pub const CONTROLLER_ROLE: &str = "controller";

fn non_empty(env: &dyn Env, key: &str) -> bool {
    env.get(key).is_some_and(|v| !v.is_empty())
}

/// Person-only commands refused in an airport session or an omp agent's shell.
pub fn refuse_as_agent(env: &dyn Env, refusal: &str) -> Result<(), AirportError> {
    if non_empty(env, "AIRPORT_ROLE") || non_empty(env, "OMPCODE") {
        return Err(AirportError::new(refusal));
    }
    Ok(())
}

pub fn refuse_server_agent_in_session(action: &str, env: &dyn Env) -> Result<(), AirportError> {
    if matches!(action, "on" | "off" | "restart") && non_empty(env, "AIRPORT_ROLE") {
        return Err(AirportError::new(
            "airport server-agent on|off|restart runs in a terminal of yours, not in a controller's or flight's session",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use airport_machine::env_of;
    #[test]
    fn agent_shell_and_role_guards_refuse_expected_environments() {
        let omp = env_of(&[("OMPCODE", "1")]);
        let flight_role = env_of(&[("AIRPORT_ROLE", "flight")]);
        assert!(refuse_server_agent_in_session("status", &flight_role).is_ok());
        for action in ["on", "off", "restart"] {
            assert_eq!(
                refuse_server_agent_in_session(action, &flight_role)
                    .unwrap_err()
                    .message,
                "airport server-agent on|off|restart runs in a terminal of yours, not in a controller's or flight's session"
            );
        }

        for env in [env_of(&[("AIRPORT_ROLE", "controller")]), flight_role, omp] {
            assert_eq!(
                refuse_as_agent(&env, "person only").unwrap_err().message,
                "person only"
            );
        }
        let blank = env_of(&[("AIRPORT_ROLE", ""), ("OMPCODE", "")]);
        assert!(refuse_as_agent(&blank, "person only").is_ok());
    }
}
