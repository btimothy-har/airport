pub mod flights;
pub mod identities;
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
    launched INTEGER NOT NULL,
    closed_at INTEGER
);
CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE RESTRICT,
    flight_id TEXT REFERENCES flights(id) ON DELETE RESTRICT,
    kind TEXT NOT NULL CHECK (kind IN ('controller', 'pilot', 'checker')),
    created_at INTEGER NOT NULL,
    CHECK (
        (kind = 'controller' AND flight_id IS NULL)
        OR (kind IN ('pilot', 'checker') AND flight_id IS NOT NULL)
    )
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_tower_controller ON agents (tower_id) WHERE kind = 'controller';
CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_flight_pilot ON agents (flight_id) WHERE kind = 'pilot';
CREATE INDEX IF NOT EXISTS idx_agents_flight_kind ON agents (flight_id, kind) WHERE flight_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
    run_id TEXT NOT NULL,
    terminal TEXT,
    worktree TEXT,
    omp_session_id TEXT,
    transcript_path TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    ended_reason TEXT CHECK (ended_reason IS NULL OR ended_reason IN ('process_gone', 'replaced', 'closed', 'tower_ended'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_agent_started ON sessions (agent_id, started_at, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_live_agent ON sessions (agent_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_live_omp_id
    ON sessions (omp_session_id) WHERE omp_session_id IS NOT NULL AND ended_at IS NULL;
CREATE TABLE IF NOT EXISTS agent_state (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE RESTRICT,
    present INTEGER NOT NULL DEFAULT 0 CHECK (present IN (0, 1)),
    since INTEGER NOT NULL,
    current_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    terminal TEXT,
    tab TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_state_terminal ON agent_state (terminal) WHERE terminal IS NOT NULL;
CREATE TABLE IF NOT EXISTS controller_inbox (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE RESTRICT,
    watch_seconds INTEGER,
    ticket_update_cursor INTEGER NOT NULL DEFAULT 0,
    message_cursor INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS controller_condition_acks (
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
    flight_id TEXT NOT NULL REFERENCES flights(id) ON DELETE RESTRICT,
    condition TEXT NOT NULL CHECK (condition IN (
        'ended', 'blocked', 'error', 'unregistered', 'held', 'idle'
    )),
    hold_number INTEGER,
    PRIMARY KEY (agent_id, flight_id, condition)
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
    if !pilot_session_key_matches(
        tower_id,
        auth.identity
            .flight_callsign
            .as_ref()
            .map(airport_protocol::Callsign::as_str),
        own_term,
        key,
    ) {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots can only update their own session key",
        ));
    }
    Ok(())
}
