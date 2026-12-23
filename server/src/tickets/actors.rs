use crate::agents::identities::store::{agent_by_token_id_conn, controller_agent_id_conn};
use crate::auth::{AuthIdentity, TokenRole};
use crate::contract::ServerEvent;
use crate::store::{Store, StoreConfig, StoreError, internal};
use crate::tickets::contract::{Ticket, TicketState};
use crate::tickets::store::tower_place;
use crate::tickets::text::{str_to_close, str_to_state};
use airport_protocol::{AgentId, Callsign, FlightId};
use rusqlite::{Connection, OptionalExtension, Transaction, params};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HolderKind {
    Flight,
    Controller,
    Human,
}

impl HolderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Flight => "flight",
            Self::Controller => "controller",
            Self::Human => "human",
        }
    }

    pub fn parse(raw: &str) -> rusqlite::Result<Self> {
        match raw {
            "flight" => Ok(Self::Flight),
            "controller" => Ok(Self::Controller),
            "human" => Ok(Self::Human),
            other => Err(rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                format!("unknown ticket holder_kind {other:?}").into(),
            )),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ActorRef {
    Human,
    Program,
    Agent(AgentId, String),
}

impl ActorRef {
    pub fn kind_str(&self) -> &'static str {
        match self {
            Self::Human => "human",
            Self::Program => "program",
            Self::Agent(_, _) => "agent",
        }
    }

    pub fn agent_id(&self) -> Option<&str> {
        match self {
            Self::Agent(id, _) => Some(id.as_str()),
            Self::Human | Self::Program => None,
        }
    }

    pub fn from_caller(caller: &CallerScope) -> Self {
        match caller.role {
            TokenRole::Human => Self::Human,
            TokenRole::Controller | TokenRole::Pilot => Self::Agent(
                caller
                    .agent_id
                    .clone()
                    .expect("controller/pilot CallerScope carries agent_id"),
                caller.actor.clone(),
            ),
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct StoredTicket {
    pub ticket: Ticket,
    pub holder_kind: Option<HolderKind>,
    pub holding_flight_id: Option<FlightId>,
    pub holding_agent_id: Option<AgentId>,
    pub holder_tower_id: Option<String>,
    pub assigned_flight_id: Option<FlightId>,
}

#[derive(Debug, Clone)]
pub struct CallerScope {
    pub role: TokenRole,
    pub actor: String,
    pub agent_id: Option<AgentId>,
    pub flight_id: Option<FlightId>,
    pub tower_id: Option<String>,
    pub place_key: Option<String>,
    pub terminal_key: Option<String>,
}

macro_rules! actor_display_sql {
    ($kind:literal, $a:literal, $f:literal, $st:literal) => {
        concat!(
            "CASE ",
            $kind,
            " WHEN 'human' THEN 'human'",
            " WHEN 'program' THEN 'program'",
            " ELSE CASE ",
            $a,
            ".kind",
            " WHEN 'controller' THEN 'controller:' || ",
            $a,
            ".tower_id",
            " ELSE ",
            $a,
            ".tower_id || '/' || COALESCE(",
            $f,
            ".callsign, '') || '@' || COALESCE(",
            $st,
            ".terminal, '')",
            " END END"
        )
    };
}
pub(crate) use actor_display_sql;

pub(crate) const HOLDER_DISPLAY_SQL: &str = "
    CASE t.holder_kind
        WHEN 'human' THEN 'human'
        WHEN 'controller' THEN 'controller:' || ha.tower_id
        WHEN 'flight' THEN hf.tower_id || '/' || hf.callsign || '@' || COALESCE(hast.terminal, '')
        ELSE NULL
    END";

pub(crate) const TICKET_SELECT: &str = concat!(
    "t.id, t.place_key, t.place_label, t.title, t.body, t.state, t.rank, ",
    actor_display_sql!("t.filed_by_kind", "fa", "ff", "fast"),
    ", CASE t.holder_kind
        WHEN 'human' THEN 'human'
        WHEN 'controller' THEN 'controller:' || ha.tower_id
        WHEN 'flight' THEN hf.tower_id || '/' || hf.callsign || '@' || COALESCE(hast.terminal, '')
        ELSE NULL
    END,
    t.holder_kind,
    t.holding_flight_id,
    t.holding_agent_id,
    ha.tower_id,
    COALESCE(aast.terminal, af.callsign),
    t.assigned_flight_id,
    t.claimed_at,
    (SELECT l.value FROM ticket_links l WHERE l.ticket_id = t.id AND l.kind = 'branch' ORDER BY l.id DESC LIMIT 1),
    (SELECT l.value FROM ticket_links l WHERE l.ticket_id = t.id AND l.kind = 'pull' ORDER BY l.id DESC LIMIT 1),
    t.closed_as, t.parent, t.created_at, t.updated_at"
);

pub(crate) const TICKET_FROM: &str = "
    FROM tickets t
    LEFT JOIN agents fa ON fa.id = t.filed_by_agent_id
    LEFT JOIN agent_state fast ON fast.agent_id = fa.id
    LEFT JOIN flights ff ON ff.id = fa.flight_id
    LEFT JOIN agents ha ON ha.id = t.holding_agent_id
    LEFT JOIN agent_state hast ON hast.agent_id = ha.id
    LEFT JOIN flights hf ON hf.id = t.holding_flight_id
    LEFT JOIN flights af ON af.id = t.assigned_flight_id
    LEFT JOIN agents aa ON aa.flight_id = af.id AND aa.kind = 'pilot'
    LEFT JOIN agent_state aast ON aast.agent_id = aa.id";

pub(crate) const UPDATE_SELECT: &str = concat!(
    "u.id, u.ticket_id, u.state, u.kind, ",
    actor_display_sql!("u.author_kind", "ua", "uf", "uast"),
    ", u.text, u.closed_as, u.at"
);

pub(crate) const UPDATE_FROM: &str = "
    FROM ticket_updates u
    LEFT JOIN agents ua ON ua.id = u.author_agent_id
    LEFT JOIN agent_state uast ON uast.agent_id = ua.id
    LEFT JOIN flights uf ON uf.id = ua.flight_id";
pub(crate) fn row_to_stored_ticket(r: &rusqlite::Row<'_>) -> rusqlite::Result<StoredTicket> {
    let holder_kind = r
        .get::<_, Option<String>>(9)?
        .map(|s| HolderKind::parse(&s))
        .transpose()?;
    let closed_as = r
        .get::<_, Option<String>>(18)?
        .map(|s| str_to_close(&s))
        .transpose()?;
    Ok(StoredTicket {
        ticket: Ticket {
            id: r.get(0)?,
            place_key: r.get(1)?,
            place_label: r.get(2)?,
            title: r.get(3)?,
            body: r.get(4)?,
            state: str_to_state(&r.get::<_, String>(5)?)?,
            rank: r.get(6)?,
            filed_by: r.get(7)?,
            holder: r.get(8)?,
            assigned_to: r.get(13)?,
            claimed_at: r.get(15)?,
            branch: r.get(16)?,
            pull: r.get(17)?,
            closed_as,
            parent: r.get(19)?,
            created_at: r.get(20)?,
            updated_at: r.get(21)?,
        },
        holder_kind,
        holding_flight_id: r.get::<_, Option<String>>(10)?.map(FlightId::new),
        holding_agent_id: r.get::<_, Option<String>>(11)?.map(AgentId::new),
        holder_tower_id: r.get(12)?,
        assigned_flight_id: r.get::<_, Option<String>>(14)?.map(FlightId::new),
    })
}

pub(crate) fn caller_holder_cols(caller: &CallerScope) -> (HolderKind, Option<&str>, Option<&str>) {
    match caller.role {
        TokenRole::Human => (HolderKind::Human, None, None),
        TokenRole::Controller => (
            HolderKind::Controller,
            None,
            caller.agent_id.as_ref().map(AgentId::as_str),
        ),
        TokenRole::Pilot => (
            HolderKind::Flight,
            caller.flight_id.as_ref().map(FlightId::as_str),
            caller.agent_id.as_ref().map(AgentId::as_str),
        ),
    }
}

pub(crate) fn is_same_holder(caller: &CallerScope, stored: &StoredTicket) -> bool {
    match (caller.role, stored.holder_kind) {
        (TokenRole::Human, Some(HolderKind::Human)) => true,
        (TokenRole::Controller, Some(HolderKind::Controller)) => {
            caller.agent_id.is_some() && stored.holding_agent_id == caller.agent_id
        }
        (TokenRole::Pilot, Some(HolderKind::Flight)) => {
            caller.flight_id.is_some() && stored.holding_flight_id == caller.flight_id
        }
        _ => false,
    }
}

pub(crate) fn holder_belongs_to_other_tower(caller: &CallerScope, stored: &StoredTicket) -> bool {
    let Some(caller_tid) = &caller.tower_id else {
        return false;
    };
    stored
        .holder_tower_id
        .as_deref()
        .is_some_and(|ht| ht != caller_tid)
}

pub fn resolve_caller(
    store: &Store,
    token_id: &str,
    id: &AuthIdentity,
) -> Result<CallerScope, StoreError> {
    match id.role {
        TokenRole::Human => Ok(CallerScope {
            role: TokenRole::Human,
            actor: "human".to_string(),
            agent_id: None,
            flight_id: None,
            tower_id: None,
            place_key: None,
            terminal_key: None,
        }),
        TokenRole::Controller | TokenRole::Pilot => {
            let tid = id
                .tower_id
                .as_deref()
                .ok_or_else(|| StoreError::Forbidden("token missing tower_id".into()))?;
            let tk = id
                .terminal_key
                .as_deref()
                .ok_or_else(|| StoreError::Forbidden("token missing terminal_key".into()))?;
            store.with_conn(|conn| {
                let place = tower_place(conn, tid)?
                    .ok_or_else(|| StoreError::Forbidden(format!("unknown tower '{tid}'")))?;
                match id.role {
                    TokenRole::Controller => {
                        let agent_id = match agent_by_token_id_conn(conn, token_id)? {
                            Some(aid) => Some(aid),
                            None => controller_agent_id_conn(conn, tid)?,
                        };
                        let agent_id = agent_id.ok_or_else(|| {
                            StoreError::Forbidden(format!("unknown controller agent for '{tid}'"))
                        })?;
                        Ok(CallerScope {
                            role: TokenRole::Controller,
                            actor: format!("controller:{tid}"),
                            agent_id: Some(agent_id),
                            flight_id: None,
                            tower_id: Some(tid.to_string()),
                            place_key: None,
                            terminal_key: Some(tk.to_string()),
                        })
                    }
                    TokenRole::Pilot => {
                        let agent_id =
                            agent_by_token_id_conn(conn, token_id)?.ok_or_else(|| {
                                StoreError::NotFound("no open flight for pilot token".into())
                            })?;
                        let row: Option<(String, String)> = conn
                            .query_row(
                                "SELECT f.id, f.callsign
                                 FROM agents a
                                 JOIN flights f ON f.id = a.flight_id
                                 JOIN flight_state fs ON fs.flight_id = f.id
                                 WHERE a.id = ?1 AND fs.status = 'open'",
                                params![agent_id.as_str()],
                                |r| Ok((r.get(0)?, r.get(1)?)),
                            )
                            .optional()
                            .map_err(internal)?;
                        let Some((fid, callsign)) = row else {
                            return Err(StoreError::NotFound(
                                "no open flight for pilot token".into(),
                            ));
                        };
                        Ok(CallerScope {
                            role: TokenRole::Pilot,
                            actor: format!("{tid}/{callsign}@{tk}"),
                            agent_id: Some(agent_id),
                            flight_id: Some(FlightId::new(fid)),
                            tower_id: Some(tid.to_string()),
                            place_key: Some(place),
                            terminal_key: Some(tk.to_string()),
                        })
                    }
                    TokenRole::Human => unreachable!(),
                }
            })
        }
    }
}

/// Resolves an open flight for assignment by its current terminal key.
/// Checks cross-tower ownership before reporting missing open flights.
pub(crate) fn resolve_open_flight_for_terminal(
    conn: &Connection,
    caller_tower_id: Option<&str>,
    terminal_key: &str,
) -> Result<(FlightId, Callsign), StoreError> {
    let found: Option<(String, String, String)> = conn
        .query_row(
            "SELECT f.id, f.tower_id, f.callsign
             FROM flights f
             JOIN flight_state fs ON fs.flight_id = f.id AND fs.status = 'open'
             JOIN agents a ON a.flight_id = f.id AND a.kind = 'pilot'
             JOIN agent_state ast ON ast.agent_id = a.id
             WHERE ast.terminal = ?1
             ORDER BY CASE WHEN f.tower_id = ?2 THEN 0 ELSE 1 END, f.created_at DESC
             LIMIT 1",
            params![terminal_key, caller_tower_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(internal)?;
    let Some((fid, flight_tower, callsign)) = found else {
        return Err(StoreError::NotFound(format!(
            "no open flight for terminal '{terminal_key}'"
        )));
    };
    if let Some(tid) = caller_tower_id
        && flight_tower != tid
    {
        return Err(StoreError::Forbidden(
            "cannot assign a ticket to a terminal outside your tower".into(),
        ));
    }
    Ok((FlightId::new(fid), Callsign::new(callsign)))
}

pub(crate) fn flight_callsign_conn(
    conn: &Connection,
    flight_id: &FlightId,
) -> Result<Option<Callsign>, StoreError> {
    conn.query_row(
        "SELECT callsign FROM flights WHERE id = ?1",
        params![flight_id.as_str()],
        |r| Ok(Callsign::new(r.get::<_, String>(0)?)),
    )
    .optional()
    .map_err(internal)
}

pub(crate) struct TowerStatusTicketRow {
    pub id: i64,
    pub title: String,
    pub state: TicketState,
    pub has_holder: bool,
    pub holding_flight_id: Option<FlightId>,
    pub assigned_flight_id: Option<FlightId>,
    pub assigned_to: Option<String>,
    pub place_key: String,
    pub done_by: Option<String>,
}

pub(crate) fn load_tower_status_tickets(
    conn: &Connection,
    place_key: &str,
    tower_id: &str,
) -> Result<Vec<TowerStatusTicketRow>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT t.id, t.title, t.state, t.holder_kind IS NOT NULL, t.holding_flight_id,
                    t.assigned_flight_id, COALESCE(aast.terminal, af.callsign), t.place_key
             FROM tickets t
             LEFT JOIN agents ha ON ha.id = t.holding_agent_id
             LEFT JOIN flights af ON af.id = t.assigned_flight_id
             LEFT JOIN agents aa ON aa.flight_id = af.id AND aa.kind = 'pilot'
             LEFT JOIN agent_state aast ON aast.agent_id = aa.id
             WHERE t.state != 'closed'
               AND (t.place_key = ?1 OR ha.tower_id = ?2)
             ORDER BY t.id ASC",
        )
        .map_err(internal)?;
    let mut rows: Vec<TowerStatusTicketRow> = stmt
        .query_map(params![place_key, tower_id], |r| {
            Ok(TowerStatusTicketRow {
                id: r.get(0)?,
                title: r.get(1)?,
                state: str_to_state(&r.get::<_, String>(2)?)?,
                has_holder: r.get::<_, i64>(3)? != 0,
                holding_flight_id: r.get::<_, Option<String>>(4)?.map(FlightId::new),
                assigned_flight_id: r.get::<_, Option<String>>(5)?.map(FlightId::new),
                assigned_to: r.get(6)?,
                place_key: r.get(7)?,
                done_by: None,
            })
        })
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)?;
    drop(stmt);
    for row in &mut rows {
        if row.state == TicketState::Done {
            row.done_by = crate::tickets::reserved::latest_done_author(conn, row.id)?;
        }
    }
    Ok(rows)
}

pub(crate) fn release_tickets_for_tower_tx(
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    tower_id: &str,
    author: &ActorRef,
    reason: &str,
    now: i64,
) -> Result<(Vec<i64>, Vec<ServerEvent>), StoreError> {
    let held: Vec<StoredTicket> = tx
        .prepare(&format!(
            "SELECT {TICKET_SELECT} {TICKET_FROM}
             WHERE t.state IN ('claimed', 'blocked') AND ha.tower_id = ?1
             ORDER BY t.id ASC"
        ))
        .map_err(internal)?
        .query_map(params![tower_id], row_to_stored_ticket)
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)?;
    let (released, events) = crate::tickets::updates::release_stored_tickets_tx(
        tx,
        cfg,
        held,
        author,
        reason,
        Some(tower_id),
        now,
    )?;
    Ok((released.into_iter().map(|t| t.id).collect(), events))
}

pub(crate) enum ReleaseTarget {
    Flight(FlightId),
    Agent(AgentId),
    Human,
}

pub(crate) fn release_target_for_agent_tx(
    tx: &rusqlite::Transaction<'_>,
    agent_id: &AgentId,
) -> Result<Option<ReleaseTarget>, StoreError> {
    let row: Option<(String, Option<String>)> = tx
        .query_row(
            "SELECT kind, flight_id FROM agents WHERE id = ?1",
            params![agent_id.as_str()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(internal)?;
    Ok(
        match row.as_ref().map(|(k, f)| (k.as_str(), f.as_deref())) {
            Some(("pilot", Some(fid))) => {
                Some(ReleaseTarget::Flight(FlightId::new(fid.to_string())))
            }
            Some(("controller", _)) => Some(ReleaseTarget::Agent(agent_id.clone())),
            _ => None,
        },
    )
}

pub(crate) fn resolve_holder_target_tx(
    tx: &rusqlite::Transaction<'_>,
    holder: &str,
) -> Result<Option<ReleaseTarget>, StoreError> {
    if holder == "human" {
        return Ok(Some(ReleaseTarget::Human));
    }
    if let Some(tid) = holder.strip_prefix("controller:") {
        return Ok(
            crate::agents::identities::store::controller_agent_id_conn(tx, tid)?
                .map(ReleaseTarget::Agent),
        );
    }
    let fid: Option<String> = tx
        .query_row(
            &format!(
                "SELECT DISTINCT t.holding_flight_id {TICKET_FROM}
                 WHERE t.state IN ('claimed', 'blocked')
                   AND t.holding_flight_id IS NOT NULL
                   AND {HOLDER_DISPLAY_SQL} = ?1
                 LIMIT 1"
            ),
            params![holder],
            |r| r.get(0),
        )
        .optional()
        .map_err(internal)?;
    Ok(fid.map(FlightId::new).map(ReleaseTarget::Flight))
}

pub(crate) fn held_tickets_for_target_tx(
    tx: &rusqlite::Transaction<'_>,
    target: &ReleaseTarget,
) -> Result<Vec<StoredTicket>, StoreError> {
    let (clause, bind): (&str, Option<&str>) = match target {
        ReleaseTarget::Flight(fid) => ("AND t.holding_flight_id = ?1", Some(fid.as_str())),
        ReleaseTarget::Agent(aid) => ("AND t.holding_agent_id = ?1", Some(aid.as_str())),
        ReleaseTarget::Human => ("AND t.holder_kind = 'human'", None),
    };
    let sql = format!(
        "SELECT {TICKET_SELECT} {TICKET_FROM}
         WHERE t.state IN ('claimed', 'blocked') {clause}
         ORDER BY t.id ASC"
    );
    let mut stmt = tx.prepare(&sql).map_err(internal)?;
    let rows = match bind {
        Some(v) => stmt.query_map(params![v], row_to_stored_ticket),
        None => stmt.query_map([], row_to_stored_ticket),
    };
    rows.map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)
}
