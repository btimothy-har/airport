use crate::agents::identities::store::{agent_by_token_id_conn, controller_agent_id_conn};
use crate::auth::{AuthIdentity, TokenRole};
use crate::store::{Store, StoreError, internal};
use crate::tickets::contract::{AssignTicketRequest, Ticket, TicketState};
use crate::tickets::store::tower_place;
use crate::tickets::text::{str_to_close, str_to_state};
pub use airport_protocol::HolderKind;
use airport_protocol::{AgentId, Callsign, FlightId};
use rusqlite::{Connection, OptionalExtension, params};

fn parse_holder_kind_sql(raw: &str) -> rusqlite::Result<HolderKind> {
    HolderKind::parse(raw).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            0,
            rusqlite::types::Type::Text,
            format!("unknown ticket holder_kind {raw:?}").into(),
        )
    })
}

pub(crate) fn validate_seen_holder(req: &AssignTicketRequest) -> Result<(), StoreError> {
    if let Some(fid) = &req.seen_holding_flight_id {
        crate::identifiers::parse_flight_id(fid.as_str())?;
    }
    if let Some(aid) = &req.seen_holding_agent_id {
        crate::identifiers::parse_agent_id(aid.as_str())?;
    }
    Ok(())
}

pub(crate) fn seen_holder_matches(stored: &StoredTicket, req: &AssignTicketRequest) -> bool {
    let (kind, fid, aid) = (
        req.seen_holder_kind,
        req.seen_holding_flight_id.as_ref(),
        req.seen_holding_agent_id.as_ref(),
    );
    match stored.holder_kind {
        None => true,
        Some(HolderKind::Flight) => {
            kind.is_none_or(|k| k == HolderKind::Flight)
                && fid.is_some()
                && fid == stored.holding_flight_id.as_ref()
                && aid.is_none_or(|a| Some(a) == stored.holding_agent_id.as_ref())
        }
        Some(HolderKind::Controller) => {
            kind.is_none_or(|k| k == HolderKind::Controller)
                && fid.is_none()
                && aid.is_some()
                && aid == stored.holding_agent_id.as_ref()
        }
        Some(HolderKind::Human) => {
            kind == Some(HolderKind::Human) && fid.is_none() && aid.is_none()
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
            ".tower_id || '/' || ",
            $f,
            ".callsign || '@' || ",
            $st,
            ".terminal",
            " END END"
        )
    };
}
pub(crate) use actor_display_sql;

pub(crate) const TICKET_SELECT: &str = concat!(
    "t.id, t.place_key, t.title, t.body, t.state, t.rank, ",
    actor_display_sql!("t.filed_by_kind", "fa", "ff", "fast"),
    ", CASE t.holder_kind
        WHEN 'human' THEN 'human'
        WHEN 'controller' THEN 'controller:' || ha.tower_id
        WHEN 'flight' THEN hf.tower_id || '/' || hf.callsign || '@' || hast.terminal
        ELSE NULL
    END,
    t.holder_kind,
    ha.flight_id,
    t.holding_agent_id,
    ha.tower_id,
    af.callsign,
    t.assigned_flight_id,
    t.claimed_at,
    (SELECT l.value FROM ticket_links l WHERE l.ticket_id = t.id AND l.kind = 'branch' ORDER BY l.id DESC LIMIT 1),
    (SELECT l.value FROM ticket_links l WHERE l.ticket_id = t.id AND l.kind = 'pull' ORDER BY l.id DESC LIMIT 1),
    t.closed_as, t.parent, t.created_at, t.updated_at,
    (SELECT tw.label FROM towers tw WHERE tw.place_key = t.place_key ORDER BY tw.created_at DESC, tw.rowid DESC LIMIT 1)"
);

pub(crate) const TICKET_FROM: &str = "
    FROM tickets t
    LEFT JOIN agents fa ON fa.id = t.filed_by_agent_id
    LEFT JOIN agent_state fast ON fast.agent_id = fa.id
    LEFT JOIN flights ff ON ff.id = fa.flight_id
    LEFT JOIN agents ha ON ha.id = t.holding_agent_id
    LEFT JOIN agent_state hast ON hast.agent_id = ha.id
    LEFT JOIN flights hf ON hf.id = ha.flight_id
    LEFT JOIN flights af ON af.id = t.assigned_flight_id";

pub(crate) const UPDATE_SELECT: &str = concat!(
    "u.id, u.ticket_id, u.state, u.kind, ",
    actor_display_sql!("u.author_kind", "ua", "uf", "uast"),
    ", ua.flight_id, u.author_agent_id, ua.tower_id, u.text, u.closed_as, u.at"
);

pub(crate) const UPDATE_FROM: &str = "
    FROM ticket_updates u
    LEFT JOIN agents ua ON ua.id = u.author_agent_id
    LEFT JOIN agent_state uast ON uast.agent_id = ua.id
    LEFT JOIN flights uf ON uf.id = ua.flight_id";
pub(crate) fn row_to_stored_ticket(r: &rusqlite::Row<'_>) -> rusqlite::Result<StoredTicket> {
    let holder_kind = r
        .get::<_, Option<String>>(8)?
        .map(|s| parse_holder_kind_sql(&s))
        .transpose()?;
    let closed_as = r
        .get::<_, Option<String>>(17)?
        .map(|s| str_to_close(&s))
        .transpose()?;
    let holding_flight_id = r.get::<_, Option<String>>(9)?.map(FlightId::new);
    let holding_agent_id = r.get::<_, Option<String>>(10)?.map(AgentId::new);
    let assigned_flight_id = r.get::<_, Option<String>>(13)?.map(FlightId::new);
    let place_key: String = r.get(1)?;
    let tower_label: Option<String> = r.get(21)?;
    let place_label = crate::identifiers::derive_place_label(&place_key, tower_label.as_deref());
    Ok(StoredTicket {
        ticket: Ticket {
            id: r.get(0)?,
            place_key,
            place_label,
            title: r.get(2)?,
            body: r.get(3)?,
            state: str_to_state(&r.get::<_, String>(4)?)?,
            rank: r.get(5)?,
            filed_by: r.get(6)?,
            holder: r.get(7)?,
            holder_kind,
            holding_flight_id: holding_flight_id.clone(),
            holding_agent_id: holding_agent_id.clone(),
            assigned_to: r.get(12)?,
            assigned_flight_id: assigned_flight_id.clone(),
            claimed_at: r.get(14)?,
            branch: r.get(15)?,
            pull: r.get(16)?,
            closed_as,
            parent: r.get(18)?,
            created_at: r.get(19)?,
            updated_at: r.get(20)?,
        },
        holder_kind,
        holding_flight_id,
        holding_agent_id,
        holder_tower_id: r.get(11)?,
        assigned_flight_id,
    })
}

pub(crate) fn caller_holder_cols(caller: &CallerScope) -> (HolderKind, Option<&str>) {
    match caller.role {
        TokenRole::Human => (HolderKind::Human, None),
        TokenRole::Controller => (
            HolderKind::Controller,
            caller.agent_id.as_ref().map(AgentId::as_str),
        ),
        TokenRole::Pilot => (
            HolderKind::Flight,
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

/// Resolves an open flight for assignment by its opaque `FlightId`.
pub(crate) fn resolve_open_flight_by_id(
    conn: &Connection,
    caller_tower_id: Option<&str>,
    flight_id: &FlightId,
) -> Result<(FlightId, Callsign), StoreError> {
    if !crate::identifiers::is_flight_id_shape(flight_id.as_str()) {
        return Err(StoreError::BadRequest(format!(
            "flight_id '{}' must be a flight id (fl_<16 hex>)",
            flight_id.as_str()
        )));
    }
    let found: Option<(String, String, String)> = conn
        .query_row(
            "SELECT f.id, f.tower_id, f.callsign
             FROM flights f
             JOIN flight_state fs ON fs.flight_id = f.id AND fs.status = 'open'
             WHERE f.id = ?1",
            params![flight_id.as_str()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(internal)?;
    let Some((fid, flight_tower, callsign)) = found else {
        return Err(StoreError::NotFound(format!(
            "no open flight for id '{}'",
            flight_id.as_str()
        )));
    };
    if let Some(tid) = caller_tower_id
        && flight_tower != tid
    {
        return Err(StoreError::Forbidden(
            "cannot assign a ticket to a flight outside your tower".into(),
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
            "SELECT t.id, t.title, t.state, t.holder_kind IS NOT NULL, ha.flight_id,
                    t.assigned_flight_id, af.callsign, t.place_key
             FROM tickets t
             LEFT JOIN agents ha ON ha.id = t.holding_agent_id
             LEFT JOIN flights af ON af.id = t.assigned_flight_id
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
