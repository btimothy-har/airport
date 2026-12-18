pub mod flights;
pub mod sessions;
pub mod towers;

use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::store::StoreError;
use axum::{http::StatusCode, response::Response};
use rusqlite::{OptionalExtension, params};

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

pub(crate) fn require_tower_access(
    auth: &AuthUser,
    tower_id: &str,
    allow_pilot: bool,
) -> Result<(), Response> {
    match auth.identity.role {
        TokenRole::Human => Ok(()),
        TokenRole::Controller => {
            if auth.identity.tower_id.as_deref() == Some(tower_id) {
                Ok(())
            } else {
                Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot access another tower",
                ))
            }
        }
        TokenRole::Pilot => {
            if !allow_pilot {
                return Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "pilots cannot perform this action",
                ));
            }
            if auth.identity.tower_id.as_deref() == Some(tower_id) {
                Ok(())
            } else {
                Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot access another tower",
                ))
            }
        }
    }
}

pub(crate) fn require_pilot_terminal(auth: &AuthUser, terminal: &str) -> Result<(), Response> {
    if auth.identity.role == TokenRole::Pilot
        && auth.identity.terminal_key.as_deref() != Some(terminal)
    {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots can only update their own terminal session",
        ));
    }
    Ok(())
}

pub(crate) fn tower_exists(
    conn: &rusqlite::Connection,
    tower_id: &str,
) -> Result<bool, StoreError> {
    conn.query_row(
        "SELECT 1 FROM towers WHERE id = ?1",
        params![tower_id],
        |r| r.get::<_, i64>(0),
    )
    .optional()
    .map(|v| v.is_some())
    .map_err(|e| StoreError::Internal(e.to_string()))
}
