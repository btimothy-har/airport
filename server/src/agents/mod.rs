pub mod flights;
pub mod sessions;
pub mod towers;

use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use axum::{http::StatusCode, response::Response};

pub const AGENTS_DDL: &str = "
ALTER TABLE towers ADD COLUMN label TEXT;
ALTER TABLE towers ADD COLUMN folder TEXT;
ALTER TABLE towers ADD COLUMN space_folder TEXT;
ALTER TABLE towers ADD COLUMN repo_json TEXT;
ALTER TABLE towers ADD COLUMN controller_json TEXT;
CREATE TABLE IF NOT EXISTS flights (
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    charter TEXT NOT NULL,
    repo_json TEXT NOT NULL,
    effort TEXT CHECK (effort IS NULL OR effort IN ('lo', 'med', 'hi')),
    terminal TEXT NOT NULL,
    launched INTEGER NOT NULL,
    copy_json TEXT NOT NULL,
    PRIMARY KEY (tower_id, id)
);
CREATE TABLE IF NOT EXISTS sessions (
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    terminal TEXT NOT NULL,
    worktree TEXT,
    omp_session_id TEXT,
    PRIMARY KEY (tower_id, key)
);
CREATE TABLE IF NOT EXISTS controller_state (
    tower_id TEXT PRIMARY KEY REFERENCES towers(id) ON DELETE CASCADE,
    watch_seconds INTEGER,
    log_cursor INTEGER
);
CREATE TABLE IF NOT EXISTS flight_conditions (
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE,
    flight_terminal TEXT NOT NULL,
    condition TEXT NOT NULL CHECK (condition IN ('ended', 'blocked', 'error', 'unplaced', 'shared', 'unregistered', 'held', 'idle')),
    PRIMARY KEY (tower_id, flight_terminal)
);
";

pub const CONTROLLER_SESSION_NEEDS_DDL: &str = "
ALTER TABLE controller_state ADD COLUMN post_cursor INTEGER;
ALTER TABLE flight_conditions ADD COLUMN hold_number INTEGER;
";

pub const FOLDER_CLAIMS_DDL: &str = "
CREATE TABLE IF NOT EXISTS folder_claims (
    place_key TEXT PRIMARY KEY,
    tower_id TEXT NOT NULL UNIQUE REFERENCES towers(id) ON DELETE CASCADE,
    token_id TEXT NOT NULL REFERENCES tokens(token_id) ON DELETE CASCADE,
    claimed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_folder_claims_token_id ON folder_claims (token_id);
";

pub const SESSIONS_UNIQUE_OMP_ID_DDL: &str = "
UPDATE sessions
SET omp_session_id = NULL
WHERE omp_session_id IS NOT NULL
  AND rowid NOT IN (
      SELECT MAX(rowid)
      FROM sessions
      WHERE omp_session_id IS NOT NULL
      GROUP BY omp_session_id
  );
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_omp_session_id
    ON sessions (omp_session_id)
    WHERE omp_session_id IS NOT NULL;
";

pub const SESSIONS_PRESENCE_DDL: &str = "
ALTER TABLE sessions ADD COLUMN run_id TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN presence TEXT NOT NULL DEFAULT 'out_of_contact' CHECK (presence IN ('live', 'out_of_contact', 'ended'));
ALTER TABLE sessions ADD COLUMN presence_changed_at INTEGER;
ALTER TABLE sessions ADD COLUMN grace_until INTEGER;
ALTER TABLE sessions ADD COLUMN ended_reason TEXT CHECK (ended_reason IS NULL OR ended_reason IN ('goodbye', 'process_gone'));
UPDATE sessions SET run_id = 'migrated-' || rowid WHERE run_id = '';
";

pub const SESSION_ACTIVITY_AND_CONDITIONS_DDL: &str = "
ALTER TABLE towers ADD COLUMN created_log_cursor INTEGER;
ALTER TABLE sessions ADD COLUMN connected_once INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN activity TEXT CHECK (activity IS NULL OR activity IN ('working', 'idle', 'blocked', 'error'));
ALTER TABLE sessions ADD COLUMN activity_changed_at INTEGER;
UPDATE sessions SET connected_once = 1 WHERE presence = 'live';
CREATE TABLE flight_conditions_v15 (
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE,
    flight_terminal TEXT NOT NULL,
    condition TEXT NOT NULL CHECK (condition IN (
        'ended', 'out_of_contact', 'blocked', 'error', 'unplaced', 'shared', 'unregistered', 'held', 'idle'
    )),
    hold_number INTEGER,
    PRIMARY KEY (tower_id, flight_terminal)
);
INSERT INTO flight_conditions_v15 (tower_id, flight_terminal, condition, hold_number)
    SELECT tower_id, flight_terminal, condition, hold_number FROM flight_conditions;
DROP TABLE flight_conditions;
ALTER TABLE flight_conditions_v15 RENAME TO flight_conditions;
CREATE INDEX IF NOT EXISTS idx_tickets_assigned_to
    ON tickets (assigned_to) WHERE assigned_to IS NOT NULL;
";

pub const FLIGHT_CONDITIONS_PER_CONDITION_KEY_DDL: &str = "
CREATE TABLE flight_conditions_v16 (
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE,
    flight_terminal TEXT NOT NULL,
    condition TEXT NOT NULL CHECK (condition IN (
        'ended', 'out_of_contact', 'blocked', 'error', 'unplaced', 'shared', 'unregistered', 'held', 'idle'
    )),
    hold_number INTEGER,
    PRIMARY KEY (tower_id, flight_terminal, condition)
);
INSERT INTO flight_conditions_v16 (tower_id, flight_terminal, condition, hold_number)
    SELECT tower_id, flight_terminal, condition, hold_number FROM flight_conditions;
DROP TABLE flight_conditions;
ALTER TABLE flight_conditions_v16 RENAME TO flight_conditions;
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
