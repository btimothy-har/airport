pub mod flights;
pub mod sessions;
pub mod towers;

use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use axum::{http::StatusCode, response::Response};

pub const AGENTS_DDL: &str = "
CREATE TABLE IF NOT EXISTS flights (
    id TEXT PRIMARY KEY,
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE RESTRICT,
    callsign TEXT NOT NULL,
    title TEXT NOT NULL,
    charter TEXT NOT NULL,
    repo_json TEXT NOT NULL,
    effort TEXT CHECK (effort IS NULL OR effort IN ('lo', 'med', 'hi')),
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_flights_tower_callsign ON flights (tower_id, callsign);
CREATE TABLE IF NOT EXISTS flight_state (
    flight_id TEXT PRIMARY KEY REFERENCES flights(id) ON DELETE RESTRICT,
    status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
    copy_json TEXT NOT NULL,
    terminal TEXT NOT NULL,
    launched INTEGER NOT NULL,
    closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_flight_state_terminal_status ON flight_state (terminal, status);
CREATE TABLE IF NOT EXISTS sessions (
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    terminal TEXT NOT NULL,
    worktree TEXT,
    omp_session_id TEXT,
    run_id TEXT NOT NULL DEFAULT '',
    presence TEXT NOT NULL DEFAULT 'live' CHECK (presence IN ('live', 'ended')),
    presence_changed_at INTEGER,
    ended_reason TEXT CHECK (ended_reason IS NULL OR ended_reason IN ('process_gone')),
    PRIMARY KEY (tower_id, key)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_omp_session_id
    ON sessions (omp_session_id)
    WHERE omp_session_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS controller_state (
    tower_id TEXT PRIMARY KEY REFERENCES towers(id) ON DELETE CASCADE,
    watch_seconds INTEGER,
    log_cursor INTEGER,
    message_cursor INTEGER
);
CREATE TABLE IF NOT EXISTS flight_conditions (
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE,
    flight_terminal TEXT NOT NULL,
    condition TEXT NOT NULL CHECK (condition IN (
        'ended', 'blocked', 'error', 'unplaced', 'shared', 'unregistered', 'held', 'idle'
    )),
    hold_number INTEGER,
    PRIMARY KEY (tower_id, flight_terminal, condition)
);
CREATE TABLE IF NOT EXISTS folder_claims (
    place_key TEXT PRIMARY KEY,
    tower_id TEXT NOT NULL UNIQUE REFERENCES towers(id) ON DELETE CASCADE,
    token_id TEXT NOT NULL REFERENCES tokens(token_id) ON DELETE CASCADE,
    claimed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_folder_claims_token_id ON folder_claims (token_id);
";

pub(crate) fn require_tower_access(
    auth: &AuthUser,
    tower_id: &str,
    allow_pilot: bool,
) -> Result<(), Response> {
    if auth.identity.role == TokenRole::Human {
        return Ok(());
    }
    if auth.identity.role == TokenRole::Pilot && !allow_pilot {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots cannot perform this action",
        ));
    }
    if auth.identity.tower_id.as_deref() != Some(tower_id) {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "cannot access another tower",
        ));
    }
    Ok(())
}

pub(crate) fn pilot_session_key_matches(
    tower_id: &str,
    flight_id: Option<&str>,
    terminal: &str,
    key: &str,
) -> bool {
    match flight_id {
        Some(flight_id) => key == format!("{tower_id}/{flight_id}@{terminal}"),
        None => key.starts_with(&format!("{tower_id}/")) && key.ends_with(&format!("@{terminal}")),
    }
}

pub(crate) fn require_pilot_session(
    auth: &AuthUser,
    tower_id: &str,
    key: &str,
    terminal: &str,
) -> Result<(), Response> {
    if auth.identity.role != TokenRole::Pilot {
        return Ok(());
    }
    let Some(own_term) = auth.identity.terminal_key.as_deref() else {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilot token missing terminal_key",
        ));
    };
    if terminal != own_term {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots can only update their own terminal session",
        ));
    }
    if !pilot_session_key_matches(tower_id, auth.identity.flight_id.as_deref(), own_term, key) {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots can only update their own session key",
        ));
    }
    Ok(())
}
