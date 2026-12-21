//! Session and agent-shell accident guards.
//!
//! These are guards against mistakes, not security barriers: they rest on `AIRPORT_ROLE`,
//! `AIRPORT_FLIGHT`, and `OMPCODE`, which a session can set or unset.

use crate::AirportError;
use airport_machine::Env;

pub const CONTROLLER_ROLE: &str = "controller";

fn non_empty(env: &dyn Env, key: &str) -> bool {
    env.get(key).is_some_and(|v| !v.is_empty())
}

/// A flight runs `status` and nothing else. Checked first, before reading arguments or stdin.
pub fn refuse_from_flight(op: &str, env: &dyn Env) -> Result<(), AirportError> {
    if !non_empty(env, "AIRPORT_FLIGHT") || op == "status" {
        return Ok(());
    }
    Err(AirportError::new("flights do not change the tower"))
}

/// `new`, `start`, and `close` are the `flight` tool's in an agent's shell.
/// The extension runs without `OMPCODE`.
pub fn refuse_change_in_agent_shell(op: &str, env: &dyn Env) -> Result<(), AirportError> {
    if non_empty(env, "OMPCODE") && op != "status" {
        return Err(AirportError::new(format!(
            "{op} is refused in an agent's shell: use the flight tool"
        )));
    }
    Ok(())
}

/// A session must get agents' text only through the `ticket` tool, which marks it as theirs.
pub fn refuse_in_session(env: &dyn Env) -> Result<(), AirportError> {
    if non_empty(env, "AIRPORT_ROLE") {
        return Err(AirportError::new(
            "airport sessions read tickets with the ticket tool",
        ));
    }
    Ok(())
}

/// The board's JSON commands print agents' text with no marking line, so they are refused in a
/// shell an omp agent started.
pub fn refuse_in_agent_shell(env: &dyn Env) -> Result<(), AirportError> {
    if non_empty(env, "OMPCODE") {
        return Err(AirportError::new(
            "the ticket board's data is for the board: in an agent's shell use airport tickets and airport ticket <n>, which mark agents' text",
        ));
    }
    Ok(())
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
    fn flight_guard_allows_status_and_refuses_others() {
        let flight = env_of(&[("AIRPORT_FLIGHT", "owl-1")]);
        assert!(refuse_from_flight("status", &flight).is_ok());
        assert_eq!(
            refuse_from_flight("new", &flight).unwrap_err().message,
            "flights do not change the tower"
        );
        assert!(refuse_from_flight("new", &env_of(&[("AIRPORT_FLIGHT", "")])).is_ok());
    }

    #[test]
    fn agent_shell_and_role_guards_refuse_expected_environments() {
        let omp = env_of(&[("OMPCODE", "1")]);
        assert!(refuse_change_in_agent_shell("status", &omp).is_ok());
        assert_eq!(
            refuse_change_in_agent_shell("new", &omp)
                .unwrap_err()
                .message,
            "new is refused in an agent's shell: use the flight tool"
        );
        assert!(refuse_in_agent_shell(&omp).is_err());
        let flight_role = env_of(&[("AIRPORT_ROLE", "flight")]);
        assert_eq!(
            refuse_in_session(&flight_role).unwrap_err().message,
            "airport sessions read tickets with the ticket tool"
        );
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
        assert!(refuse_in_session(&blank).is_ok());
    }
}
