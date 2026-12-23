use crate::agents::identities::store::controller_agent_id_conn;
use crate::agents::sessions::store::project_session_key;
use crate::agents::towers::store::{require_active_tower, require_tower};
use crate::checkpoints::contract::{
    CompactionCheckpoint, CompactionCheckpointListResponse, CompactionCheckpointSummary,
    CompactionReason, CreateCompactionCheckpointRequest,
};
use crate::store::{Store, StoreError, internal, now_ms};
use airport_protocol::{AgentId, AgentKind, SessionId};
use rusqlite::{OptionalExtension, Transaction, params, params_from_iter, types::ToSql};

pub const MAX_ID_CHARS: usize = 128;
pub const MAX_SHORT_SUMMARY_CHARS: usize = 2_000;
pub const MAX_SUMMARY_CHARS: usize = 32_000;
pub const DEFAULT_LIMIT: i64 = 50;
pub const MAX_LIMIT: i64 = 200;
const PREVIEW_MAX_CHARS: usize = 120;

pub const CHECKPOINTS_DDL: &str = "
CREATE TABLE IF NOT EXISTS checkpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE RESTRICT,
    seq INTEGER NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
    omp_session_id TEXT,
    at INTEGER NOT NULL,
    compaction_entry_id TEXT NOT NULL,
    first_kept_entry_id TEXT,
    reason TEXT NOT NULL CHECK (reason IN ('threshold', 'overflow', 'idle', 'incomplete')),
    tokens_before INTEGER NOT NULL CHECK (tokens_before >= 0),
    tokens_after INTEGER CHECK (tokens_after IS NULL OR tokens_after >= 0),
    short_summary TEXT,
    summary TEXT NOT NULL,
    summary_truncated INTEGER NOT NULL DEFAULT 0,
    UNIQUE (tower_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_session ON checkpoints (session_id, at, id);";

const SELECT_COLS: &str = "
    c.tower_id, c.seq, c.session_id, a.id, a.kind, f.callsign, s.terminal,
    c.at, c.omp_session_id, c.compaction_entry_id, c.first_kept_entry_id,
    c.reason, c.tokens_before, c.tokens_after, c.short_summary, c.summary, c.summary_truncated
";

const FROM_JOIN: &str = "
    FROM checkpoints c
    JOIN sessions s ON s.id = c.session_id
    JOIN agents a ON a.id = s.agent_id
    LEFT JOIN flights f ON f.id = a.flight_id
";

#[derive(Debug, Clone, Copy)]
pub enum CheckpointCaller<'a> {
    Human,
    Controller,
    Pilot(&'a str),
}

#[derive(Debug, Clone)]
pub struct ValidatedCreateRequest {
    pub session_id: Option<SessionId>,
    pub session_key: Option<String>,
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

#[derive(Debug, Default, Clone, Copy)]
pub struct ListCheckpointsFilter<'a> {
    pub session_id: Option<&'a SessionId>,
    pub agent_id: Option<&'a AgentId>,
    pub flight_id: Option<&'a str>,
    pub pilot_callsign: Option<&'a str>,
}

struct ResolvedSession {
    session_id: SessionId,
    agent_id: AgentId,
    agent_kind: AgentKind,
    flight_callsign: Option<String>,
    terminal: Option<String>,
    omp_session_id: Option<String>,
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
    caller: CheckpointCaller<'_>,
) -> Result<ValidatedCreateRequest, StoreError> {
    let session_id = match req.session_id.as_ref() {
        Some(sid) => Some(SessionId::new(validate_id(
            "session_id",
            sid.as_str(),
            MAX_ID_CHARS,
        )?)),
        None => None,
    };
    let session_key =
        validate_optional_id("session_key", req.session_key.as_deref(), MAX_ID_CHARS)?;
    match caller {
        CheckpointCaller::Controller if req.flight_id.is_some() => {
            return Err(StoreError::BadRequest(
                "controller checkpoints must not specify flight_id".into(),
            ));
        }
        CheckpointCaller::Pilot(own_flight)
            if req.flight_id.as_deref().is_some_and(|f| f != own_flight) =>
        {
            return Err(StoreError::Forbidden(
                "pilots may only create checkpoints for their own flight".into(),
            ));
        }
        _ => {}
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
        session_id,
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

fn parse_agent_kind_col(idx: usize, raw: String) -> rusqlite::Result<AgentKind> {
    AgentKind::parse(&raw).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            idx,
            rusqlite::types::Type::Text,
            format!("invalid agent kind '{raw}'").into(),
        )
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

fn row_to_resolved_session(r: &rusqlite::Row<'_>) -> rusqlite::Result<ResolvedSession> {
    let agent_kind = parse_agent_kind_col(2, r.get(2)?)?;
    Ok(ResolvedSession {
        session_id: SessionId::new(r.get::<_, String>(0)?),
        agent_id: AgentId::new(r.get::<_, String>(1)?),
        agent_kind,
        flight_callsign: r.get(3)?,
        terminal: r.get(4)?,
        omp_session_id: r.get(5)?,
    })
}

fn row_to_checkpoint(r: &rusqlite::Row<'_>) -> rusqlite::Result<CompactionCheckpoint> {
    let tower_id: String = r.get(0)?;
    let session_id = SessionId::new(r.get::<_, String>(2)?);
    let agent_id = AgentId::new(r.get::<_, String>(3)?);
    let agent_kind = parse_agent_kind_col(4, r.get(4)?)?;
    let flight_callsign: Option<String> = r.get(5)?;
    let terminal: Option<String> = r.get(6)?;
    let reason = parse_reason_col(11, r.get(11)?)?;
    let session_key = project_session_key(
        &tower_id,
        agent_kind,
        flight_callsign.as_deref(),
        &agent_id,
        terminal.as_deref(),
    );
    Ok(CompactionCheckpoint {
        tower_id,
        seq: r.get(1)?,
        session_id,
        agent_id,
        at: r.get(7)?,
        session_key,
        flight_id: flight_callsign,
        omp_session_id: r.get(8)?,
        compaction_entry_id: r.get(9)?,
        first_kept_entry_id: r.get(10)?,
        reason,
        tokens_before: r.get(12)?,
        tokens_after: r.get(13)?,
        short_summary: r.get(14)?,
        summary: r.get(15)?,
        summary_truncated: r.get(16)?,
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
        session_id: cp.session_id,
        agent_id: cp.agent_id,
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

fn is_controller_session_key(tower_id: &str, sk: &str) -> bool {
    sk == format!("controller:{tower_id}")
}

fn parse_pilot_session_key<'a>(tower_id: &str, sk: &'a str) -> Option<(&'a str, &'a str)> {
    let rest = sk.strip_prefix(tower_id)?.strip_prefix('/')?;
    let (callsign, terminal) = rest.split_once('@')?;
    if callsign.is_empty() || terminal.is_empty() {
        return None;
    }
    Some((callsign, terminal))
}

fn pilot_agent_id_by_callsign(
    tx: &Transaction<'_>,
    tower_id: &str,
    callsign: &str,
) -> Result<Option<AgentId>, StoreError> {
    tx.query_row(
        "SELECT a.id
         FROM agents a
         JOIN flights f ON f.id = a.flight_id
         JOIN flight_state fs ON fs.flight_id = f.id
         WHERE a.tower_id = ?1 AND a.kind = 'pilot' AND f.callsign = ?2
         ORDER BY (fs.status = 'open') DESC, f.created_at DESC, a.created_at DESC
         LIMIT 1",
        params![tower_id, callsign],
        |r| Ok(AgentId::new(r.get::<_, String>(0)?)),
    )
    .optional()
    .map_err(internal)
}

fn fetch_session_by_id(
    tx: &Transaction<'_>,
    tower_id: &str,
    session_id: &SessionId,
) -> Result<Option<ResolvedSession>, StoreError> {
    tx.query_row(
        "SELECT s.id, a.id, a.kind, f.callsign, s.terminal, s.omp_session_id
         FROM sessions s
         JOIN agents a ON a.id = s.agent_id
         LEFT JOIN flights f ON f.id = a.flight_id
         WHERE s.id = ?1 AND a.tower_id = ?2",
        params![session_id.as_str(), tower_id],
        row_to_resolved_session,
    )
    .optional()
    .map_err(internal)
}

fn resolve_session_for_agent(
    tx: &Transaction<'_>,
    tower_id: &str,
    agent_id: &AgentId,
) -> Result<ResolvedSession, StoreError> {
    let current: Option<String> = tx
        .query_row(
            "SELECT current_session_id FROM agent_state WHERE agent_id = ?1",
            params![agent_id.as_str()],
            |r| r.get(0),
        )
        .optional()
        .map_err(internal)?
        .flatten();
    if let Some(sid) = current
        && let Some(resolved) = fetch_session_by_id(tx, tower_id, &SessionId::new(sid))?
    {
        return Ok(resolved);
    }
    tx.query_row(
        "SELECT s.id, a.id, a.kind, f.callsign, s.terminal, s.omp_session_id
         FROM sessions s
         JOIN agents a ON a.id = s.agent_id
         LEFT JOIN flights f ON f.id = a.flight_id
         WHERE s.agent_id = ?1 AND a.tower_id = ?2
         ORDER BY s.started_at DESC, s.rowid DESC
         LIMIT 1",
        params![agent_id.as_str(), tower_id],
        row_to_resolved_session,
    )
    .optional()
    .map_err(internal)?
    .ok_or_else(|| StoreError::NotFound("agent has no session for checkpoint".into()))
}

fn resolve_checkpoint_session(
    tx: &Transaction<'_>,
    tower_id: &str,
    caller: CheckpointCaller<'_>,
    req: &ValidatedCreateRequest,
) -> Result<ResolvedSession, StoreError> {
    if let Some(sid) = &req.session_id {
        let resolved = fetch_session_by_id(tx, tower_id, sid)?.ok_or_else(|| {
            StoreError::NotFound(format!(
                "session '{}' not found for tower '{tower_id}'",
                sid.as_str()
            ))
        })?;
        match caller {
            CheckpointCaller::Human => {}
            CheckpointCaller::Controller if resolved.agent_kind != AgentKind::Controller => {
                return Err(StoreError::Forbidden(
                    "controller checkpoints must reference this tower's controller session".into(),
                ));
            }
            CheckpointCaller::Pilot(own_callsign)
                if resolved.flight_callsign.as_deref() != Some(own_callsign) =>
            {
                return Err(StoreError::Forbidden(
                    "pilots may only create checkpoints for their own flight".into(),
                ));
            }
            _ => {}
        }
        return Ok(resolved);
    }

    if let Some(sk) = &req.session_key {
        if is_controller_session_key(tower_id, sk) {
            if matches!(caller, CheckpointCaller::Pilot(_)) {
                return Err(StoreError::Forbidden(
                    "pilot checkpoints must use their own flight session_key".into(),
                ));
            }
            let agent_id = controller_agent_id_conn(tx, tower_id)?.ok_or_else(|| {
                StoreError::Conflict("agent has no session for checkpoint".into())
            })?;
            return resolve_session_for_agent(tx, tower_id, &agent_id);
        }
        if let Some((callsign, key_terminal)) = parse_pilot_session_key(tower_id, sk) {
            match caller {
                CheckpointCaller::Controller => {
                    return Err(StoreError::Forbidden(
                        "controller checkpoints must use this tower's controller session_key"
                            .into(),
                    ));
                }
                CheckpointCaller::Pilot(own_callsign) if callsign != own_callsign => {
                    return Err(StoreError::Forbidden(
                        "pilot checkpoints must use their own flight session_key".into(),
                    ));
                }
                _ => {}
            }
            let agent_id =
                pilot_agent_id_by_callsign(tx, tower_id, callsign)?.ok_or_else(|| {
                    StoreError::NotFound(format!("session '{sk}' not found for tower '{tower_id}'"))
                })?;
            let resolved = resolve_session_for_agent(tx, tower_id, &agent_id)?;
            if resolved.terminal.as_deref() != Some(key_terminal) {
                return Err(StoreError::NotFound(format!(
                    "session '{sk}' not found for tower '{tower_id}'"
                )));
            }
            return Ok(resolved);
        }
        return match caller {
            CheckpointCaller::Controller => Err(StoreError::Forbidden(
                "controller checkpoints must use this tower's controller session_key".into(),
            )),
            CheckpointCaller::Pilot(_) => Err(StoreError::Forbidden(
                "pilot checkpoints must use their own flight session_key".into(),
            )),
            CheckpointCaller::Human => Err(StoreError::BadRequest(format!(
                "invalid session_key '{sk}' for tower '{tower_id}'"
            ))),
        };
    }

    match caller {
        CheckpointCaller::Human => Err(StoreError::BadRequest(
            "human checkpoints must specify session_id or session_key".into(),
        )),
        CheckpointCaller::Controller => {
            let agent_id = controller_agent_id_conn(tx, tower_id)?.ok_or_else(|| {
                StoreError::Conflict("agent has no session for checkpoint".into())
            })?;
            resolve_session_for_agent(tx, tower_id, &agent_id)
        }
        CheckpointCaller::Pilot(own_callsign) => {
            let agent_id =
                pilot_agent_id_by_callsign(tx, tower_id, own_callsign)?.ok_or_else(|| {
                    StoreError::Conflict("agent has no session for checkpoint".into())
                })?;
            resolve_session_for_agent(tx, tower_id, &agent_id)
        }
    }
}

pub fn create_checkpoint(
    store: &Store,
    tower_id: &str,
    caller: CheckpointCaller<'_>,
    req: ValidatedCreateRequest,
) -> Result<CompactionCheckpoint, StoreError> {
    let at = now_ms();
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        require_active_tower(&tx, tower_id)?;
        let resolved = resolve_checkpoint_session(&tx, tower_id, caller, &req)?;

        let seq: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(seq), 0) + 1 FROM checkpoints WHERE tower_id = ?1",
                params![tower_id],
                |r| r.get(0),
            )
            .map_err(internal)?;

        let omp_session_id = req.omp_session_id.or(resolved.omp_session_id);

        tx.execute(
            "INSERT INTO checkpoints (
                tower_id, seq, session_id, omp_session_id, at,
                compaction_entry_id, first_kept_entry_id, reason,
                tokens_before, tokens_after, short_summary, summary, summary_truncated
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                tower_id,
                seq,
                resolved.session_id.as_str(),
                omp_session_id.as_deref(),
                at,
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

        let session_key = project_session_key(
            tower_id,
            resolved.agent_kind,
            resolved.flight_callsign.as_deref(),
            &resolved.agent_id,
            resolved.terminal.as_deref(),
        );
        Ok(CompactionCheckpoint {
            tower_id: tower_id.to_string(),
            seq,
            session_id: resolved.session_id,
            agent_id: resolved.agent_id,
            at,
            session_key,
            flight_id: resolved.flight_callsign,
            omp_session_id,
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
    filter: ListCheckpointsFilter<'_>,
    limit: i64,
) -> Result<CompactionCheckpointListResponse, StoreError> {
    if !(1..=MAX_LIMIT).contains(&limit) {
        return Err(StoreError::BadRequest(format!(
            "limit must be between 1 and {MAX_LIMIT}"
        )));
    }
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        let mut conditions = vec!["c.tower_id = ?".to_string()];
        let mut bind_values: Vec<String> = vec![tower_id.to_string()];

        if let Some(own_callsign) = filter.pilot_callsign {
            if let Some(req_flight) = filter.flight_id
                && req_flight != own_callsign
            {
                let owns_flight_id = conn
                    .query_row(
                        "SELECT 1 FROM flights WHERE tower_id = ?1 AND id = ?2 AND callsign = ?3",
                        params![tower_id, req_flight, own_callsign],
                        |_| Ok(()),
                    )
                    .optional()
                    .map_err(internal)?
                    .is_some();
                if !owns_flight_id {
                    return Err(StoreError::Forbidden(
                        "pilots may only read checkpoints for their own flight".into(),
                    ));
                }
                conditions.push("f.id = ?".to_string());
                bind_values.push(req_flight.to_string());
            }
            conditions.push("f.callsign = ?".to_string());
            bind_values.push(own_callsign.to_string());
        } else if let Some(req_flight) = filter.flight_id {
            conditions.push("(f.id = ? OR f.callsign = ?)".to_string());
            bind_values.push(req_flight.to_string());
            bind_values.push(req_flight.to_string());
        }

        if let Some(sid) = filter.session_id {
            conditions.push("c.session_id = ?".to_string());
            bind_values.push(sid.as_str().to_string());
        }
        if let Some(aid) = filter.agent_id {
            conditions.push("a.id = ?".to_string());
            bind_values.push(aid.as_str().to_string());
        }

        let where_sql = conditions.join(" AND ");
        let total: i64 = conn
            .query_row(
                &format!("SELECT COUNT(*) {FROM_JOIN} WHERE {where_sql}"),
                params_from_iter(bind_values.iter()),
                |r| r.get(0),
            )
            .map_err(internal)?;

        let mut list_params: Vec<&dyn ToSql> =
            bind_values.iter().map(|s| s as &dyn ToSql).collect();
        list_params.push(&limit);
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {SELECT_COLS} {FROM_JOIN} WHERE {where_sql} ORDER BY c.seq DESC LIMIT ?"
            ))
            .map_err(internal)?;
        let mut rows = stmt
            .query_map(params_from_iter(list_params), row_to_summary)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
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
            &format!("SELECT {SELECT_COLS} {FROM_JOIN} WHERE c.tower_id = ?1 AND c.seq = ?2"),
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
