use crate::agents::sessions::contract::{
    RegisterSessionRequest, SessionRecord, UpdateSessionRequest,
};
use crate::store::{Store, StoreError};
use rusqlite::{OptionalExtension, params};

fn internal(e: impl std::fmt::Display) -> StoreError {
    StoreError::Internal(e.to_string())
}

fn tower_exists(conn: &rusqlite::Connection, tower_id: &str) -> Result<bool, StoreError> {
    conn.query_row(
        "SELECT 1 FROM towers WHERE id = ?1",
        params![tower_id],
        |r| r.get::<_, i64>(0),
    )
    .optional()
    .map(|v| v.is_some())
    .map_err(internal)
}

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
) -> Result<Option<Vec<SessionRecord>>, StoreError> {
    store.with_conn(|conn| {
        if !tower_exists(conn, tower_id)? {
            return Ok(None);
        }
        let rows = match prefix.filter(|p| !p.is_empty()) {
            Some(p) => {
                let mut stmt = conn
                    .prepare(
                        "SELECT key, terminal, worktree, omp_session_id
                         FROM sessions WHERE tower_id = ?1 AND instr(key, ?2) = 1
                         ORDER BY rowid DESC",
                    )
                    .map_err(internal)?;
                stmt.query_map(params![tower_id, p], row_to_session)
                    .map_err(internal)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(internal)?
            }
            None => {
                let mut stmt = conn
                    .prepare(
                        "SELECT key, terminal, worktree, omp_session_id
                         FROM sessions WHERE tower_id = ?1 ORDER BY rowid DESC",
                    )
                    .map_err(internal)?;
                stmt.query_map(params![tower_id], row_to_session)
                    .map_err(internal)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(internal)?
            }
        };
        Ok(Some(rows))
    })
}

pub fn register_session(
    store: &Store,
    tower_id: &str,
    req: RegisterSessionRequest,
) -> Result<Option<SessionRecord>, StoreError> {
    if req.key.trim().is_empty() || req.terminal.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "session key and terminal must be non-empty".into(),
        ));
    }
    store.with_conn(|conn| {
        if !tower_exists(conn, tower_id)? {
            return Ok(None);
        }
        conn.execute(
            "INSERT OR REPLACE INTO sessions (tower_id, key, terminal, worktree, omp_session_id)
             VALUES (?1, ?2, ?3, NULL, NULL)",
            params![tower_id, req.key, req.terminal],
        )
        .map_err(internal)?;
        Ok(Some(SessionRecord {
            key: req.key,
            terminal: req.terminal,
            worktree: None,
            omp_session_id: None,
        }))
    })
}

pub fn forget_sessions(
    store: &Store,
    tower_id: &str,
    prefix: &str,
) -> Result<Option<usize>, StoreError> {
    if prefix.is_empty() {
        return Err(StoreError::BadRequest("prefix must be non-empty".into()));
    }
    store.with_conn(|conn| {
        if !tower_exists(conn, tower_id)? {
            return Ok(None);
        }
        let changed = conn
            .execute(
                "DELETE FROM sessions WHERE tower_id = ?1 AND instr(key, ?2) = 1",
                params![tower_id, prefix],
            )
            .map_err(internal)?;
        Ok(Some(changed))
    })
}

pub fn update_session(
    store: &Store,
    tower_id: &str,
    session_key: &str,
    req: UpdateSessionRequest,
) -> Result<Option<SessionRecord>, StoreError> {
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
        let changed = tx
            .execute(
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
            )
            .map_err(internal)?;
        if changed == 0 {
            return Ok(None);
        }
        let updated = tx
            .query_row(
                "SELECT key, terminal, worktree, omp_session_id
                 FROM sessions WHERE tower_id = ?1 AND key = ?2",
                params![tower_id, session_key],
                row_to_session,
            )
            .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(Some(updated))
    })
}
