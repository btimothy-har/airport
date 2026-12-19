//! Session and agent-shell accident guards, matching `program/flights/guards.ts` and
//! `program/cli/cli.ts`.
//!
//! These are guards against mistakes, not security barriers: they rest on `AIRPORT_ROLE`,
//! `AIRPORT_FLIGHT`, and `OMPCODE`, which a session can set or unset. Keep their refusal wording
//! in sync with `program/flights/guards.ts`.

use crate::{AirportError, Env};

pub const CONTROLLER_ROLE: &str = "controller";

fn non_empty(env: &dyn Env, key: &str) -> bool {
    env.get(key).is_some_and(|v| !v.is_empty())
}

/// A flight runs `status` and `send` and nothing else; `sessions` is the controller's alone,
/// as it lists what sessions wrote. Checked first, before reading arguments or stdin.
pub fn refuse_from_flight(op: &str, env: &dyn Env) -> Result<(), AirportError> {
    if !non_empty(env, "AIRPORT_FLIGHT") || op == "status" || op == "send" {
        return Ok(());
    }
    let msg = if op == "sessions" {
        "only the controller lists earlier sessions"
    } else {
        "flights do not change the tower"
    };
    Err(AirportError::new(msg))
}

/// `send` runs in a controller's or flight's session; `assign` and `flightplan` in a controller's.
/// Asked after `refuse_from_flight` (so a flight's `assign` keeps the flight refusal), before
/// arguments or stdin are read.
pub fn refuse_outside_session(op: &str, env: &dyn Env) -> Result<(), AirportError> {
    if env.get("AIRPORT_ROLE").as_deref() == Some(CONTROLLER_ROLE) {
        return Ok(());
    }
    if op == "send" && !non_empty(env, "AIRPORT_FLIGHT") {
        return Err(AirportError::new(
            "send runs in a controller's or a flight's session: use the flight tool",
        ));
    }
    if op == "assign" {
        return Err(AirportError::new(
            "assign runs in a controller's session: use the flight tool",
        ));
    }
    if op == "flightplan" {
        return Err(AirportError::new(
            "flightplan runs in a controller's session: use the flightplan tool",
        ));
    }
    Ok(())
}

/// `new`, `start`, `assign`, `send`, `close`, and `sessions` are the `flight` tool's in an
/// agent's shell, `flightplan` the `flightplan` tool's. The extension runs without `OMPCODE`.
pub fn refuse_change_in_agent_shell(op: &str, env: &dyn Env) -> Result<(), AirportError> {
    if non_empty(env, "OMPCODE") && op != "status" {
        let tool = if op == "flightplan" {
            "flightplan"
        } else {
            "flight"
        };
        return Err(AirportError::new(format!(
            "{op} is refused in an agent's shell: use the {tool} tool"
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

pub fn refuse_upgrade_in_session(env: &dyn Env) -> Result<(), AirportError> {
    if non_empty(env, "AIRPORT_ROLE") {
        return Err(AirportError::new(
            "airport upgrade runs in a terminal of yours, not in a controller's or flight's session",
        ));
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
    use crate::test_env::env_of;

    #[test]
    fn flight_guard_allows_status_and_send_and_refuses_others() {
        let flight = env_of(&[("AIRPORT_FLIGHT", "owl-1")]);
        assert!(refuse_from_flight("status", &flight).is_ok());
        assert!(refuse_from_flight("send", &flight).is_ok());
        assert_eq!(
            refuse_from_flight("sessions", &flight).unwrap_err().message,
            "only the controller lists earlier sessions"
        );
        assert_eq!(
            refuse_from_flight("new", &flight).unwrap_err().message,
            "flights do not change the tower"
        );
        assert!(refuse_from_flight("new", &env_of(&[("AIRPORT_FLIGHT", "")])).is_ok());
    }

    #[test]
    fn outside_session_guard_allows_controller_and_refuses_terminal() {
        let empty = env_of(&[]);
        assert_eq!(
            refuse_outside_session("send", &empty).unwrap_err().message,
            "send runs in a controller's or a flight's session: use the flight tool"
        );
        assert_eq!(
            refuse_outside_session("assign", &empty)
                .unwrap_err()
                .message,
            "assign runs in a controller's session: use the flight tool"
        );
        assert_eq!(
            refuse_outside_session("flightplan", &empty)
                .unwrap_err()
                .message,
            "flightplan runs in a controller's session: use the flightplan tool"
        );
        assert!(refuse_outside_session("status", &empty).is_ok());
        assert!(refuse_outside_session("send", &env_of(&[("AIRPORT_FLIGHT", "owl-1")])).is_ok());
        let controller = env_of(&[("AIRPORT_ROLE", "controller")]);
        for op in ["send", "assign", "flightplan"] {
            assert!(refuse_outside_session(op, &controller).is_ok());
        }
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
        assert_eq!(
            refuse_change_in_agent_shell("flightplan", &omp)
                .unwrap_err()
                .message,
            "flightplan is refused in an agent's shell: use the flightplan tool"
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
        assert!(refuse_upgrade_in_session(&blank).is_ok());
    }
}
