use crate::agents::towers::store::{require_active_tower, require_tower};
use crate::checkpoints::contract::{
    CompactionCheckpoint, CompactionCheckpointListResponse, CompactionCheckpointSummary,
    CompactionReason, CreateCompactionCheckpointRequest,
};
use crate::store::{Store, StoreError, internal, now_ms};
use rusqlite::{OptionalExtension, params};

pub const MAX_ID_CHARS: usize = 128;
pub const MAX_SHORT_SUMMARY_CHARS: usize = 2_000;
pub const MAX_SUMMARY_CHARS: usize = 32_000;
pub const DEFAULT_LIMIT: i64 = 50;
pub const MAX_LIMIT: i64 = 200;
const PREVIEW_MAX_CHARS: usize = 120;

pub const CHECKPOINTS_DDL: &str = "
CREATE TABLE IF NOT EXISTS compaction_checkpoints (
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    at INTEGER NOT NULL,
    session_key TEXT NOT NULL,
    flight_id TEXT,
    omp_session_id TEXT,
    compaction_entry_id TEXT NOT NULL,
    first_kept_entry_id TEXT,
    reason TEXT NOT NULL CHECK (reason IN ('threshold', 'overflow', 'idle', 'incomplete')),
    tokens_before INTEGER NOT NULL CHECK (tokens_before >= 0),
    tokens_after INTEGER CHECK (tokens_after IS NULL OR tokens_after >= 0),
    short_summary TEXT,
    summary TEXT NOT NULL,
    summary_truncated INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tower_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_compaction_checkpoints_tower_flight_seq
    ON compaction_checkpoints (tower_id, flight_id, seq);";

const SELECT_COLS: &str = "tower_id, seq, at, session_key, flight_id, omp_session_id, compaction_entry_id, first_kept_entry_id, reason, tokens_before, tokens_after, short_summary, summary, summary_truncated";

#[derive(Debug, Clone)]
pub struct ValidatedCreateRequest {
    pub session_key: String,
    pub omp_session_id: Option<String>,
    pub compaction_entry_id: String,
    pub first_kept_entry_id: Option<String>,
    pub reason: CompactionReason,
    pub tokens_before: i64,
    pub tokens_after: Option<i64>,
    pub short_summary: Option<String>,
    pub summary: String,
    pub summary_truncated: bool,
}

fn validate_required_text(field: &str, raw: &str, max_chars: usize) -> Result<String, StoreError> {
    let trimmed = raw.trim().to_string();
    let len = trimmed.chars().count();
    if len == 0 || len > max_chars {
        return Err(StoreError::BadRequest(format!(
            "{field} must be 1 to {max_chars} characters"
        )));
    }
    Ok(trimmed)
}

fn validate_id(field: &str, raw: &str, max_chars: usize) -> Result<String, StoreError> {
    if raw
        .chars()
        .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
    {
        return Err(StoreError::BadRequest(format!(
            "{field} must not contain control characters or line separators"
        )));
    }
    validate_required_text(field, raw, max_chars)
}

fn validate_optional_id(
    field: &str,
    raw: Option<&str>,
    max_chars: usize,
) -> Result<Option<String>, StoreError> {
    match raw {
        Some(v) => validate_id(field, v, max_chars).map(Some),
        None => Ok(None),
    }
}

pub fn validate_create_request(
    req: &CreateCompactionCheckpointRequest,
    is_controller: bool,
) -> Result<ValidatedCreateRequest, StoreError> {
    let session_key = validate_id("session_key", &req.session_key, MAX_ID_CHARS)?;
    if is_controller && req.flight_id.is_some() {
        return Err(StoreError::BadRequest(
            "controller checkpoints must not specify flight_id".into(),
        ));
    }
    let omp_session_id = validate_optional_id(
        "omp_session_id",
        req.omp_session_id.as_deref(),
        MAX_ID_CHARS,
    )?;
    let compaction_entry_id = validate_id(
        "compaction_entry_id",
        &req.compaction_entry_id,
        MAX_ID_CHARS,
    )?;
    let first_kept_entry_id = validate_optional_id(
        "first_kept_entry_id",
        req.first_kept_entry_id.as_deref(),
        MAX_ID_CHARS,
    )?;
    if req.tokens_before < 0 {
        return Err(StoreError::BadRequest("tokens_before must be >= 0".into()));
    }
    if let Some(after) = req.tokens_after
        && after < 0
    {
        return Err(StoreError::BadRequest("tokens_after must be >= 0".into()));
    }
    let short_summary = match req.short_summary.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                None
            } else if trimmed.chars().count() > MAX_SHORT_SUMMARY_CHARS {
                return Err(StoreError::BadRequest(format!(
                    "short_summary must be at most {MAX_SHORT_SUMMARY_CHARS} characters"
                )));
            } else {
                Some(trimmed)
            }
        }
        None => None,
    };
    let summary = validate_required_text("summary", &req.summary, MAX_SUMMARY_CHARS)?;

    Ok(ValidatedCreateRequest {
        session_key,
        omp_session_id,
        compaction_entry_id,
        first_kept_entry_id,
        reason: req.reason,
        tokens_before: req.tokens_before,
        tokens_after: req.tokens_after,
        short_summary,
        summary,
        summary_truncated: req.summary_truncated,
    })
}

fn parse_reason_col(idx: usize, raw: String) -> rusqlite::Result<CompactionReason> {
    CompactionReason::parse(&raw).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            idx,
            rusqlite::types::Type::Text,
            format!("invalid compaction reason '{raw}'").into(),
        )
    })
}

fn row_to_checkpoint(r: &rusqlite::Row<'_>) -> rusqlite::Result<CompactionCheckpoint> {
    let reason = parse_reason_col(8, r.get(8)?)?;
    Ok(CompactionCheckpoint {
        tower_id: r.get(0)?,
        seq: r.get(1)?,
        at: r.get(2)?,
        session_key: r.get(3)?,
        flight_id: r.get(4)?,
        omp_session_id: r.get(5)?,
        compaction_entry_id: r.get(6)?,
        first_kept_entry_id: r.get(7)?,
        reason,
        tokens_before: r.get(9)?,
        tokens_after: r.get(10)?,
        short_summary: r.get(11)?,
        summary: r.get(12)?,
        summary_truncated: r.get(13)?,
    })
}

fn summary_preview(short_summary: Option<&str>, summary: &str) -> String {
    let source = short_summary
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(summary);
    let first_line = source
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let mut chars = first_line.chars();
    let prefix: String = chars.by_ref().take(PREVIEW_MAX_CHARS).collect();
    if chars.next().is_some() {
        let mut cut: String = first_line.chars().take(PREVIEW_MAX_CHARS - 1).collect();
        cut.push('…');
        cut
    } else {
        prefix
    }
}

fn row_to_summary(r: &rusqlite::Row<'_>) -> rusqlite::Result<CompactionCheckpointSummary> {
    let cp = row_to_checkpoint(r)?;
    let preview = summary_preview(cp.short_summary.as_deref(), &cp.summary);
    Ok(CompactionCheckpointSummary {
        tower_id: cp.tower_id,
        seq: cp.seq,
        at: cp.at,
        session_key: cp.session_key,
        flight_id: cp.flight_id,
        omp_session_id: cp.omp_session_id,
        compaction_entry_id: cp.compaction_entry_id,
        first_kept_entry_id: cp.first_kept_entry_id,
        reason: cp.reason,
        tokens_before: cp.tokens_before,
        tokens_after: cp.tokens_after,
        short_summary: cp.short_summary,
        summary_preview: preview,
        summary_truncated: cp.summary_truncated,
    })
}

pub fn create_checkpoint(
    store: &Store,
    tower_id: &str,
    flight_id: Option<&str>,
    req: ValidatedCreateRequest,
) -> Result<CompactionCheckpoint, StoreError> {
    let at = now_ms();
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        require_active_tower(&tx, tower_id)?;
        let session_exists = tx
            .query_row(
                "SELECT 1 FROM sessions WHERE tower_id = ?1 AND key = ?2",
                params![tower_id, req.session_key],
                |_| Ok(()),
            )
            .optional()
            .map_err(internal)?
            .is_some();
        if !session_exists {
            return Err(StoreError::NotFound(format!(
                "session '{}' not found for tower '{tower_id}'",
                req.session_key
            )));
        }

        let seq: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(seq), 0) + 1 FROM compaction_checkpoints WHERE tower_id = ?1",
                params![tower_id],
                |r| r.get(0),
            )
            .map_err(internal)?;

        tx.execute(
            "INSERT INTO compaction_checkpoints (
                tower_id, seq, at, session_key, flight_id, omp_session_id,
                compaction_entry_id, first_kept_entry_id, reason,
                tokens_before, tokens_after, short_summary, summary, summary_truncated
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                tower_id,
                seq,
                at,
                req.session_key,
                flight_id,
                req.omp_session_id,
                req.compaction_entry_id,
                req.first_kept_entry_id,
                req.reason.as_str(),
                req.tokens_before,
                req.tokens_after,
                req.short_summary,
                req.summary,
                req.summary_truncated,
            ],
        )
        .map_err(internal)?;
        tx.commit().map_err(internal)?;

        Ok(CompactionCheckpoint {
            tower_id: tower_id.to_string(),
            seq,
            at,
            session_key: req.session_key,
            flight_id: flight_id.map(str::to_string),
            omp_session_id: req.omp_session_id,
            compaction_entry_id: req.compaction_entry_id,
            first_kept_entry_id: req.first_kept_entry_id,
            reason: req.reason,
            tokens_before: req.tokens_before,
            tokens_after: req.tokens_after,
            short_summary: req.short_summary,
            summary: req.summary,
            summary_truncated: req.summary_truncated,
        })
    })
}

pub fn list_checkpoints(
    store: &Store,
    tower_id: &str,
    flight_id: Option<&str>,
    limit: i64,
) -> Result<CompactionCheckpointListResponse, StoreError> {
    if !(1..=MAX_LIMIT).contains(&limit) {
        return Err(StoreError::BadRequest(format!(
            "limit must be between 1 and {MAX_LIMIT}"
        )));
    }
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        let (total, mut rows) = match flight_id {
            None => {
                let total: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM compaction_checkpoints WHERE tower_id = ?1",
                        params![tower_id],
                        |r| r.get(0),
                    )
                    .map_err(internal)?;
                let mut stmt = conn
                    .prepare(&format!(
                        "SELECT {SELECT_COLS} FROM compaction_checkpoints
                         WHERE tower_id = ?1
                         ORDER BY seq DESC
                         LIMIT ?2"
                    ))
                    .map_err(internal)?;
                let rows = stmt
                    .query_map(params![tower_id, limit], row_to_summary)
                    .map_err(internal)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(internal)?;
                (total, rows)
            }
            Some(flight) => {
                let total: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM compaction_checkpoints WHERE tower_id = ?1 AND flight_id = ?2",
                        params![tower_id, flight],
                        |r| r.get(0),
                    )
                    .map_err(internal)?;
                let mut stmt = conn
                    .prepare(&format!(
                        "SELECT {SELECT_COLS} FROM compaction_checkpoints
                         WHERE tower_id = ?1 AND flight_id = ?2
                         ORDER BY seq DESC
                         LIMIT ?3"
                    ))
                    .map_err(internal)?;
                let rows = stmt
                    .query_map(params![tower_id, flight, limit], row_to_summary)
                    .map_err(internal)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(internal)?;
                (total, rows)
            }
        };
        rows.reverse();
        let more = (total - rows.len() as i64).max(0);
        Ok(CompactionCheckpointListResponse {
            checkpoints: rows,
            more,
        })
    })
}

pub fn get_checkpoint(
    store: &Store,
    tower_id: &str,
    seq: i64,
) -> Result<CompactionCheckpoint, StoreError> {
    if seq < 1 {
        return Err(StoreError::BadRequest(
            "checkpoint seq must be a positive integer".into(),
        ));
    }
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        conn.query_row(
            &format!(
                "SELECT {SELECT_COLS} FROM compaction_checkpoints WHERE tower_id = ?1 AND seq = ?2"
            ),
            params![tower_id, seq],
            row_to_checkpoint,
        )
        .optional()
        .map_err(internal)?
        .ok_or_else(|| {
            StoreError::NotFound(format!(
                "checkpoint C{seq} not found for tower '{tower_id}'"
            ))
        })
    })
}
