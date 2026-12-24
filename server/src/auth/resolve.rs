use crate::agents::identities::store::controller_agent_id_conn;
use crate::agents::towers::store::{require_active_tower, require_tower_not_ended};
use crate::auth::contract::{AuthIdentity, MintTokenRequest, TokenRole};
use crate::identifiers::{validate_agent_identifier, validate_tower_identifier};
use crate::store::{StoreError, internal};
use airport_protocol::{AgentId, Callsign, FlightId};
use rusqlite::{Connection, OptionalExtension, params};

pub(super) const TOKEN_IDENTITY_SELECT: &str = "
    SELECT t.token_id, t.role, t.agent_id, a.tower_id, a.flight_id, f.callsign, ast.terminal, t.created_at
    FROM tokens t
    LEFT JOIN agents a ON a.id = t.agent_id
    LEFT JOIN agent_state ast ON ast.agent_id = a.id
    LEFT JOIN flights f ON f.id = a.flight_id
    LEFT JOIN flight_state fs ON fs.flight_id = a.flight_id
";

pub(super) struct ResolvedMintTarget {
    pub agent_id: Option<AgentId>,
    pub terminal_key: Option<String>,
}

pub(super) fn str_to_role(s: &str) -> rusqlite::Result<TokenRole> {
    match s {
        "human" => Ok(TokenRole::Human),
        "controller" => Ok(TokenRole::Controller),
        "pilot" => Ok(TokenRole::Pilot),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "role".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

pub(super) fn identity_from_cols(
    role: TokenRole,
    agent_id: Option<String>,
    tower_id: Option<String>,
    flight_id: Option<String>,
    flight_callsign: Option<String>,
    terminal: Option<String>,
) -> AuthIdentity {
    let terminal_key = match role {
        TokenRole::Human => None,
        TokenRole::Controller => tower_id.as_deref().map(|tid| format!("controller:{tid}")),
        TokenRole::Pilot => Some(terminal.expect("pilot agent carries terminal")),
    };
    AuthIdentity {
        role,
        agent_id: agent_id.map(AgentId::new),
        tower_id,
        flight_id: flight_id.map(FlightId::new),
        flight_callsign: flight_callsign.map(Callsign::new),
        terminal_key,
    }
}

fn require_non_empty(label: &str, raw: Option<&str>) -> Result<Option<String>, StoreError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(StoreError::BadRequest(format!("{label} must be non-empty")));
    }
    Ok(Some(trimmed.to_string()))
}

pub(super) fn resolve_mint_target(
    conn: &Connection,
    req: &MintTokenRequest,
    caller_tower: Option<&str>,
) -> Result<ResolvedMintTarget, StoreError> {
    if let Some(raw) = req.agent_id.as_ref().map(AgentId::as_str) {
        validate_agent_identifier("agent_id", raw).map_err(StoreError::BadRequest)?;
    }
    if let Some(raw) = req.tower_id.as_deref() {
        validate_tower_identifier("tower_id", raw).map_err(StoreError::BadRequest)?;
    }
    if let Some(raw) = req.flight_id.as_ref().map(FlightId::as_str) {
        validate_agent_identifier("flight_id", raw).map_err(StoreError::BadRequest)?;
    }
    let agent_id = require_non_empty("agent_id", req.agent_id.as_ref().map(AgentId::as_str))?;
    let tower_id = require_non_empty("tower_id", req.tower_id.as_deref())?;
    let flight_id = require_non_empty("flight_id", req.flight_id.as_ref().map(FlightId::as_str))?;
    if let Some(fid) = flight_id.as_deref()
        && !crate::identifiers::is_flight_id_shape(fid)
    {
        return Err(StoreError::BadRequest(
            "flight_id must be a flight id (fl_...)".into(),
        ));
    }

    match req.role {
        TokenRole::Human => {
            if agent_id.is_some() || tower_id.is_some() || flight_id.is_some() {
                return Err(StoreError::BadRequest(
                    "human tokens must not set agent_id, tower_id, or flight_id".into(),
                ));
            }
            Ok(ResolvedMintTarget {
                agent_id: None,
                terminal_key: None,
            })
        }
        TokenRole::Controller => {
            if flight_id.is_some() {
                return Err(StoreError::BadRequest(
                    "controller tokens must not set flight_id".into(),
                ));
            }
            if let Some(aid) = agent_id {
                let row: Option<(String, String, String)> = conn
                    .query_row(
                        "SELECT id, tower_id, kind FROM agents WHERE id = ?1",
                        params![aid],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()
                    .map_err(internal)?;
                let Some((id, agent_tower, kind)) = row else {
                    return Err(StoreError::NotFound(format!("agent '{aid}' not found")));
                };
                if kind != "controller" {
                    return Err(StoreError::BadRequest(format!(
                        "agent '{aid}' is not a controller"
                    )));
                }
                if let Some(tid) = tower_id.as_deref()
                    && tid != agent_tower
                {
                    return Err(StoreError::BadRequest(
                        "tower_id does not match agent".into(),
                    ));
                }
                require_tower_not_ended(conn, &agent_tower)?;
                return Ok(ResolvedMintTarget {
                    agent_id: Some(AgentId::new(id)),
                    terminal_key: Some(format!("controller:{agent_tower}")),
                });
            }
            let Some(tid) = tower_id else {
                return Err(StoreError::BadRequest(
                    "controller tokens require agent_id or tower_id".into(),
                ));
            };
            require_active_tower(conn, &tid)?;
            let aid = controller_agent_id_conn(conn, &tid)?.ok_or_else(|| {
                StoreError::NotFound(format!("controller agent for tower '{tid}' not found"))
            })?;
            Ok(ResolvedMintTarget {
                agent_id: Some(aid),
                terminal_key: Some(format!("controller:{tid}")),
            })
        }
        TokenRole::Pilot => {
            if let Some(aid) = agent_id {
                struct PilotAgentRow {
                    id: String,
                    tower_id: String,
                    kind: String,
                    flight_id: Option<String>,
                    status: Option<String>,
                    terminal: Option<String>,
                }
                let row: Option<PilotAgentRow> = conn
                    .query_row(
                        "SELECT a.id, a.tower_id, a.kind, a.flight_id, fs.status, ast.terminal
                         FROM agents a
                         LEFT JOIN flight_state fs ON fs.flight_id = a.flight_id
                         LEFT JOIN agent_state ast ON ast.agent_id = a.id
                         WHERE a.id = ?1",
                        params![aid],
                        |r| {
                            Ok(PilotAgentRow {
                                id: r.get(0)?,
                                tower_id: r.get(1)?,
                                kind: r.get(2)?,
                                flight_id: r.get(3)?,
                                status: r.get(4)?,
                                terminal: r.get(5)?,
                            })
                        },
                    )
                    .optional()
                    .map_err(internal)?;
                let Some(PilotAgentRow {
                    id,
                    tower_id: agent_tower,
                    kind,
                    flight_id: agent_fid,
                    status,
                    terminal,
                }) = row
                else {
                    return Err(StoreError::NotFound(format!("agent '{aid}' not found")));
                };
                if caller_tower.is_some_and(|ct| ct != agent_tower) {
                    return Err(StoreError::Forbidden(
                        "controllers can only mint pilot tokens for their own tower".into(),
                    ));
                }
                if kind != "pilot" {
                    return Err(StoreError::BadRequest(format!(
                        "agent '{aid}' is not a pilot"
                    )));
                }
                if let Some(tid) = tower_id.as_deref()
                    && tid != agent_tower
                {
                    return Err(StoreError::BadRequest(
                        "tower_id does not match agent".into(),
                    ));
                }
                if let Some(fid) = flight_id.as_deref()
                    && agent_fid.as_deref() != Some(fid)
                {
                    return Err(StoreError::BadRequest(
                        "flight_id does not match agent".into(),
                    ));
                }
                require_tower_not_ended(conn, &agent_tower)?;
                if status.as_deref() != Some("open") {
                    return Err(StoreError::Conflict("flight is closed".into()));
                }
                return Ok(ResolvedMintTarget {
                    agent_id: Some(AgentId::new(id)),
                    terminal_key: Some(
                        terminal.ok_or_else(|| {
                            internal(format!("pilot agent '{id}' missing terminal"))
                        })?,
                    ),
                });
            }
            let (Some(tid), Some(fid)) = (tower_id, flight_id) else {
                return Err(StoreError::BadRequest(
                    "pilot tokens require agent_id or both tower_id and flight_id".into(),
                ));
            };
            if caller_tower.is_some_and(|ct| ct != tid) {
                return Err(StoreError::Forbidden(
                    "controllers can only mint pilot tokens for their own tower".into(),
                ));
            }
            require_active_tower(conn, &tid)?;
            let row: Option<(String, String, String)> = conn
                .query_row(
                    "SELECT a.id, fs.status, ast.terminal
                     FROM flights f
                     JOIN flight_state fs ON fs.flight_id = f.id
                     JOIN agents a ON a.flight_id = f.id AND a.kind = 'pilot'
                     JOIN agent_state ast ON ast.agent_id = a.id
                     WHERE f.tower_id = ?1 AND f.id = ?2
                     LIMIT 1",
                    params![tid, fid],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(internal)?;
            let Some((id, status, terminal)) = row else {
                return Err(StoreError::NotFound(format!(
                    "pilot agent for flight '{fid}' in tower '{tid}' not found"
                )));
            };
            if status != "open" {
                return Err(StoreError::Conflict(format!("flight '{fid}' is closed")));
            }
            Ok(ResolvedMintTarget {
                agent_id: Some(AgentId::new(id)),
                terminal_key: Some(terminal),
            })
        }
    }
}
