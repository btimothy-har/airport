use crate::agents::towers::store::{require_active_tower, require_tower};
use crate::identifiers::mint_agent_id;
use crate::store::{Store, StoreError, internal, now_ms};
use airport_protocol::{AgentId, AgentKind, AgentRecord, CreateAgentRequest, FlightId, SessionId};
use rusqlite::{ErrorCode, OptionalExtension, Transaction, params};

fn row_to_agent(row: &rusqlite::Row<'_>) -> rusqlite::Result<AgentRecord> {
    let kind_raw: String = row.get(3)?;
    let kind = AgentKind::parse(&kind_raw).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            3,
            rusqlite::types::Type::Text,
            format!("invalid agent kind: {kind_raw}").into(),
        )
    })?;
    let present_i: i64 = row.get(5)?;
    Ok(AgentRecord {
        id: AgentId::new(row.get::<_, String>(0)?),
        tower_id: row.get(1)?,
        flight_id: row.get::<_, Option<String>>(2)?.map(FlightId::new),
        kind,
        created_at: row.get(4)?,
        present: present_i != 0,
        since: row.get(6)?,
        current_session_id: row.get::<_, Option<String>>(7)?.map(SessionId::new),
        terminal: row.get(8)?,
        tab: row.get(9)?,
    })
}

const AGENT_SELECT: &str = "
    SELECT a.id, a.tower_id, a.flight_id, a.kind, a.created_at,
           s.present, s.since, s.current_session_id, s.terminal, s.tab
    FROM agents a
    JOIN agent_state s ON s.agent_id = a.id
";

pub(crate) fn insert_agent_tx(
    tx: &Transaction<'_>,
    tower_id: &str,
    flight_id: Option<&FlightId>,
    kind: AgentKind,
    terminal: Option<&str>,
    tab: Option<&str>,
    since: i64,
) -> Result<AgentId, StoreError> {
    let id = mint_agent_id()?;
    let now = now_ms();
    match tx.execute(
        "INSERT INTO agents (id, tower_id, flight_id, kind, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            id.as_str(),
            tower_id,
            flight_id.map(FlightId::as_str),
            kind.as_str(),
            now
        ],
    ) {
        Ok(_) => {}
        Err(rusqlite::Error::SqliteFailure(err, _))
            if err.code == ErrorCode::ConstraintViolation =>
        {
            return Err(StoreError::Conflict(format!(
                "{} agent already exists",
                kind.as_str()
            )));
        }
        Err(e) => return Err(internal(e)),
    }
    tx.execute(
        "INSERT INTO agent_state (agent_id, present, since, current_session_id, terminal, tab)
         VALUES (?1, 0, ?2, NULL, ?3, ?4)",
        params![id.as_str(), since, terminal, tab],
    )
    .map_err(internal)?;
    if kind == AgentKind::Controller {
        tx.execute(
            "INSERT OR IGNORE INTO controller_inbox (agent_id, watch_seconds, ticket_update_cursor, message_cursor)
             VALUES (?1, NULL, 0, 0)",
            params![id.as_str()],
        )
        .map_err(internal)?;
    }
    Ok(id)
}

pub(crate) fn controller_agent_id_conn(
    conn: &rusqlite::Connection,
    tower_id: &str,
) -> Result<Option<AgentId>, StoreError> {
    conn.query_row(
        "SELECT id FROM agents WHERE tower_id = ?1 AND kind = 'controller'",
        params![tower_id],
        |r| Ok(AgentId::new(r.get::<_, String>(0)?)),
    )
    .optional()
    .map_err(internal)
}

pub(crate) fn ensure_controller_agent_tx(
    tx: &Transaction<'_>,
    tower_id: &str,
    terminal: Option<&str>,
    tab: Option<&str>,
    since: i64,
) -> Result<AgentId, StoreError> {
    if let Some(id) = controller_agent_id_conn(tx, tower_id)? {
        if terminal.is_some() || tab.is_some() {
            tx.execute(
                "UPDATE agent_state
                 SET terminal = COALESCE(?2, terminal),
                     tab = COALESCE(?3, tab),
                     since = ?4
                 WHERE agent_id = ?1",
                params![id.as_str(), terminal, tab, since],
            )
            .map_err(internal)?;
        }
        return Ok(id);
    }
    insert_agent_tx(
        tx,
        tower_id,
        None,
        AgentKind::Controller,
        terminal,
        tab,
        since,
    )
}

pub(crate) fn pilot_agent_id_conn(
    conn: &rusqlite::Connection,
    flight_id: &FlightId,
) -> Result<Option<AgentId>, StoreError> {
    conn.query_row(
        "SELECT id FROM agents WHERE flight_id = ?1 AND kind = 'pilot'",
        params![flight_id.as_str()],
        |r| Ok(AgentId::new(r.get::<_, String>(0)?)),
    )
    .optional()
    .map_err(internal)
}

pub(crate) fn ensure_pilot_agent_tx(
    tx: &Transaction<'_>,
    tower_id: &str,
    flight_id: &FlightId,
    terminal: &str,
    since: i64,
) -> Result<AgentId, StoreError> {
    if let Some(id) = pilot_agent_id_conn(tx, flight_id)? {
        tx.execute(
            "UPDATE agent_state SET terminal = ?2, since = ?3 WHERE agent_id = ?1",
            params![id.as_str(), terminal, since],
        )
        .map_err(internal)?;
        return Ok(id);
    }
    insert_agent_tx(
        tx,
        tower_id,
        Some(flight_id),
        AgentKind::Pilot,
        Some(terminal),
        None,
        since,
    )
}

pub fn create_agent(
    store: &Store,
    tower_id: &str,
    req: CreateAgentRequest,
) -> Result<AgentRecord, StoreError> {
    match (req.kind, req.flight_id.as_ref()) {
        (AgentKind::Controller, Some(_)) => {
            return Err(StoreError::BadRequest(
                "controller agent must not specify flight_id".into(),
            ));
        }
        (AgentKind::Pilot | AgentKind::Checker, None) => {
            return Err(StoreError::BadRequest(format!(
                "{} agent requires flight_id",
                req.kind.as_str()
            )));
        }
        _ => {}
    }
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(internal)?;
        require_active_tower(&tx, tower_id)?;
        if let Some(fid) = req.flight_id.as_ref() {
            let status: Option<String> = tx
                .query_row(
                    "SELECT fs.status
                     FROM flights f
                     JOIN flight_state fs ON fs.flight_id = f.id
                     WHERE f.id = ?1 AND f.tower_id = ?2",
                    params![fid.as_str(), tower_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(internal)?;
            match status.as_deref() {
                None => return Err(StoreError::NotFound(format!("unknown flight: {fid}"))),
                Some("closed") => {
                    return Err(StoreError::Conflict(format!("flight is closed: {fid}")));
                }
                Some(_) => {}
            }
        }
        let id = insert_agent_tx(
            &tx,
            tower_id,
            req.flight_id.as_ref(),
            req.kind,
            req.terminal.as_deref(),
            req.tab.as_deref(),
            now_ms(),
        )?;
        let agent = tx
            .query_row(
                &format!("{AGENT_SELECT} WHERE a.id = ?1"),
                params![id.as_str()],
                row_to_agent,
            )
            .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(agent)
    })
}

pub fn list_agents(
    store: &Store,
    tower_id: &str,
    kind: Option<AgentKind>,
    flight_id: Option<&FlightId>,
) -> Result<Vec<AgentRecord>, StoreError> {
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        let mut stmt = conn
            .prepare(&format!(
                "{AGENT_SELECT}
                 WHERE a.tower_id = ?1
                   AND (?2 IS NULL OR a.kind = ?2)
                   AND (?3 IS NULL OR a.flight_id = ?3)
                 ORDER BY a.created_at ASC, a.rowid ASC"
            ))
            .map_err(internal)?;
        let rows = stmt
            .query_map(
                params![
                    tower_id,
                    kind.map(AgentKind::as_str),
                    flight_id.map(FlightId::as_str)
                ],
                row_to_agent,
            )
            .map_err(internal)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(internal)?);
        }
        Ok(out)
    })
}

/// Looks up an agent by tower and role (`controller`, `pilot`, or `checker`).
/// For `pilot`/`checker`, `flight_id` selects the flight's agent.
#[allow(dead_code)]
pub(crate) fn agent_by_tower_and_role_conn(
    conn: &rusqlite::Connection,
    tower_id: &str,
    kind: AgentKind,
    flight_id: Option<&FlightId>,
) -> Result<Option<AgentRecord>, StoreError> {
    conn.query_row(
        &format!(
            "{AGENT_SELECT}
             WHERE a.tower_id = ?1
               AND a.kind = ?2
               AND (?3 IS NULL OR a.flight_id = ?3)
             ORDER BY a.created_at ASC, a.rowid ASC
             LIMIT 1"
        ),
        params![tower_id, kind.as_str(), flight_id.map(FlightId::as_str)],
        row_to_agent,
    )
    .optional()
    .map_err(internal)
}

/// Looks up the pilot agent record for a flight by opaque `FlightId`.
#[allow(dead_code)]
pub(crate) fn agent_by_flight_conn(
    conn: &rusqlite::Connection,
    flight_id: &FlightId,
) -> Result<Option<AgentRecord>, StoreError> {
    conn.query_row(
        &format!("{AGENT_SELECT} WHERE a.flight_id = ?1 AND a.kind = 'pilot'"),
        params![flight_id.as_str()],
        row_to_agent,
    )
    .optional()
    .map_err(internal)
}

/// Looks up the `AgentId` associated with a token ID (`None` for human tokens or missing tokens).
pub(crate) fn agent_by_token_id_conn(
    conn: &rusqlite::Connection,
    token_id: &str,
) -> Result<Option<AgentId>, StoreError> {
    let tok: Option<(String, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT role, tower_id, flight_id FROM tokens WHERE token_id = ?1",
            params![token_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(internal)?;
    let Some((role, tower_id, flight_callsign)) = tok else {
        return Ok(None);
    };
    let Some(tid) = tower_id else {
        return Ok(None);
    };
    match role.as_str() {
        "controller" => controller_agent_id_conn(conn, &tid),
        "pilot" => {
            let Some(cs) = flight_callsign else {
                return Ok(None);
            };
            conn.query_row(
                "SELECT a.id
                 FROM agents a
                 JOIN flights f ON f.id = a.flight_id
                 JOIN flight_state fs ON fs.flight_id = f.id
                 WHERE a.tower_id = ?1 AND a.kind = 'pilot' AND f.callsign = ?2 AND fs.status = 'open'",
                params![tid, cs],
                |r| Ok(AgentId::new(r.get::<_, String>(0)?)),
            )
            .optional()
            .map_err(internal)
        }
        _ => Ok(None),
    }
}

/// Loads an agent's kind and (for pilots) flight callsign, verifying it belongs to `tower_id`.
pub(crate) fn load_agent_in_tower_conn(
    conn: &rusqlite::Connection,
    tower_id: &str,
    agent_id: &AgentId,
    label: &str,
) -> Result<(AgentKind, Option<String>), StoreError> {
    let row: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT a.kind, f.callsign
             FROM agents a
             LEFT JOIN flights f ON f.id = a.flight_id
             WHERE a.id = ?1 AND a.tower_id = ?2",
            params![agent_id.as_str(), tower_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(internal)?;
    let Some((kind_s, callsign)) = row else {
        return Err(StoreError::NotFound(format!(
            "{label} agent '{}' not found in tower '{tower_id}'",
            agent_id.as_str()
        )));
    };
    let kind = AgentKind::parse(&kind_s)
        .ok_or_else(|| StoreError::Internal(format!("unknown agent kind '{kind_s}'")))?;
    Ok((kind, callsign))
}

/// Projects the wire display sender label for an agent kind and optional flight callsign.
pub(crate) fn project_agent_sender(kind: AgentKind, callsign: Option<String>) -> Option<String> {
    match kind {
        AgentKind::Controller => Some("controller".to_string()),
        AgentKind::Pilot => callsign,
        AgentKind::Checker => None,
    }
}
