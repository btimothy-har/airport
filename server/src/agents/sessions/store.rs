use crate::agents::sessions::contract::{
    RegisterSessionRequest, SessionRecord, UpdateSessionRequest,
};
use crate::agents::towers::store::require_tower;
use crate::store::{Store, StoreError, internal};
use rusqlite::{ErrorCode, OptionalExtension, params};

const SESSION_COLS: &str = "key, terminal, worktree, omp_session_id";

fn row_to_session(r: &rusqlite::Row<'_>) -> rusqlite::Result<SessionRecord> {
    Ok(SessionRecord {
        key: r.get(0)?,
        terminal: r.get(1)?,
        worktree: r.get(2)?,
        omp_session_id: r.get(3)?,
    })
}

pub fn list_sessions(
    store: &Store,
    tower_id: &str,
    prefix: Option<&str>,
) -> Result<Vec<SessionRecord>, StoreError> {
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {SESSION_COLS}
                 FROM sessions WHERE tower_id = ?1 AND instr(key, ?2) = 1
                 ORDER BY rowid DESC"
            ))
            .map_err(internal)?;
        stmt.query_map(params![tower_id, prefix.unwrap_or("")], row_to_session)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)
    })
}

pub fn register_session(
    store: &Store,
    tower_id: &str,
    req: RegisterSessionRequest,
) -> Result<SessionRecord, StoreError> {
    if req.key.trim().is_empty() || req.terminal.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "session key and terminal must be non-empty".into(),
        ));
    }
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        conn.query_row(
            &format!(
                "INSERT INTO sessions (tower_id, key, terminal, worktree, omp_session_id)
                 VALUES (?1, ?2, ?3, NULL, NULL)
                 ON CONFLICT (tower_id, key) DO UPDATE SET terminal = excluded.terminal
                 RETURNING {SESSION_COLS}"
            ),
            params![tower_id, req.key, req.terminal],
            row_to_session,
        )
        .map_err(internal)
    })
}

pub fn forget_sessions(store: &Store, tower_id: &str, prefix: &str) -> Result<(), StoreError> {
    if prefix.is_empty() {
        return Err(StoreError::BadRequest("prefix must be non-empty".into()));
    }
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        conn.execute(
            "DELETE FROM sessions WHERE tower_id = ?1 AND instr(key, ?2) = 1",
            params![tower_id, prefix],
        )
        .map_err(internal)?;
        Ok(())
    })
}

pub fn update_session(
    store: &Store,
    tower_id: &str,
    session_key: &str,
    req: UpdateSessionRequest,
) -> Result<SessionRecord, StoreError> {
    if req.terminal.trim().is_empty() {
        return Err(StoreError::BadRequest("terminal must be non-empty".into()));
    }
    if req.worktree.as_deref().is_some_and(|w| w.trim().is_empty()) {
        return Err(StoreError::BadRequest("worktree must be non-empty".into()));
    }
    if req
        .omp_session_id
        .as_deref()
        .is_some_and(|o| o.trim().is_empty())
    {
        return Err(StoreError::BadRequest(
            "omp_session_id must be non-empty".into(),
        ));
    }
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let exists: bool = tx
            .query_row(
                "SELECT 1 FROM sessions WHERE tower_id = ?1 AND key = ?2 AND terminal = ?3",
                params![tower_id, session_key, req.terminal],
                |_| Ok(()),
            )
            .optional()
            .map_err(internal)?
            .is_some();
        if !exists {
            return Err(StoreError::NotFound(format!(
                "session '{session_key}' for terminal not found in tower '{tower_id}'"
            )));
        }
        // A flight restarted with `--continue` gets a new terminal (`tower/flight@new`) while keeping its omp_session_id;
        // transfer the claim off earlier terminal rows of the same flight before updating.
        if let (Some(omp_id), Some(at)) = (req.omp_session_id.as_deref(), session_key.rfind('@')) {
            let flight_prefix = &session_key[..=at];
            tx.execute(
                "UPDATE sessions
                 SET omp_session_id = NULL
                 WHERE tower_id = ?1 AND omp_session_id = ?2 AND key <> ?3 AND instr(key, ?4) = 1",
                params![tower_id, omp_id, session_key, flight_prefix],
            )
            .map_err(internal)?;
        }
        match tx.execute(
            "UPDATE sessions
             SET worktree = COALESCE(?4, worktree),
                 omp_session_id = COALESCE(?5, omp_session_id)
             WHERE tower_id = ?1 AND key = ?2 AND terminal = ?3",
            params![
                tower_id,
                session_key,
                req.terminal,
                req.worktree,
                req.omp_session_id,
            ],
        ) {
            Ok(_) => {}
            Err(rusqlite::Error::SqliteFailure(f, _))
                if matches!(f.code, ErrorCode::ConstraintViolation) =>
            {
                return Err(StoreError::Conflict(
                    "omp_session_id is already held by another session".into(),
                ));
            }
            Err(e) => return Err(internal(e)),
        }
        let updated = tx
            .query_row(
                &format!("SELECT {SESSION_COLS} FROM sessions WHERE tower_id = ?1 AND key = ?2"),
                params![tower_id, session_key],
                row_to_session,
            )
            .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(updated)
    })
}
