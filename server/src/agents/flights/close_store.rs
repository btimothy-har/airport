//! Atomic SQLite store helpers for closing a flight.

use airport_machine::flight_state::flight_session_key;
use airport_protocol::{AgentId, Callsign, SessionEndedReason};
use rusqlite::{OptionalExtension, TransactionBehavior, params};

use crate::agents::flights::FlightEventData;
use crate::agents::sessions::store::{end_sessions_for_agents_tx, insert_presence_event};
use crate::auth::store as auth_store;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::plans::store::end_plan_of_closed_flight_tx;
use crate::store::{Store, StoreError, insert_event_tx, internal, now_ms};
use crate::tickets::updates::release_tickets_for_holder_tx;

pub(crate) struct CloseSettlement {
    pub released_tickets: Vec<i64>,
    pub revoked_tokens: Vec<(String, Option<String>)>,
    pub ended_sessions: Vec<(String, String)>,
    pub ended_plan: Option<i64>,
    pub events: Vec<ServerEvent>,
}

/// Atomically verifies the flight is still on `expected_terminal` (CAS), revokes its active pilot
/// tokens, settles its non-ended sessions, releases exact-holder tickets with `"the flight was
/// closed"`, ends its open plan, and deletes the flight row in one `Immediate` transaction.
pub(crate) fn settle_and_delete_flight(
    store: &Store,
    tower_id: &str,
    flight_id: &airport_protocol::FlightId,
    callsign: &Callsign,
    expected_terminal: &str,
) -> Result<CloseSettlement, StoreError> {
    let cfg = store.cfg();
    let now = now_ms();
    let own_key = flight_session_key(tower_id, callsign, expected_terminal);
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let current: Option<(String, String)> = tx
            .query_row(
                "SELECT fs.status, COALESCE(past.terminal, '')
                 FROM flights f
                 JOIN flight_state fs ON fs.flight_id = f.id
                 JOIN agents pa ON pa.flight_id = f.id AND pa.kind = 'pilot'
                 JOIN agent_state past ON past.agent_id = pa.id
                 WHERE f.tower_id = ?1 AND f.id = ?2",
                params![tower_id, flight_id.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(internal)?;
        match current {
            None => {
                return Err(StoreError::NotFound(format!(
                    "flight '{flight_id}' not found in tower '{tower_id}'"
                )));
            }
            Some((status, _)) if status != "open" => {
                return Err(StoreError::Conflict(format!(
                    "flight {flight_id} is already closed"
                )));
            }
            Some((_, cur)) if cur != expected_terminal => {
                return Err(StoreError::Conflict(format!(
                    "flight {callsign} was started or closed by another command"
                )));
            }
            Some(_) => {}
        }

        let revoked_tokens =
            auth_store::revoke_flight_tokens_tx(&tx, tower_id, callsign.as_str(), now)?;

        let mut stmt = tx
            .prepare("SELECT id FROM agents WHERE flight_id = ?1")
            .map_err(internal)?;
        let agent_ids: Vec<AgentId> = stmt
            .query_map(params![flight_id.as_str()], |r| {
                Ok(AgentId::new(r.get::<_, String>(0)?))
            })
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        drop(stmt);
        let ended_rows =
            end_sessions_for_agents_tx(&tx, &agent_ids, SessionEndedReason::Closed, now)?;
        let mut events = Vec::new();
        let mut ended_sessions = Vec::new();
        let mut holders = vec![own_key.clone()];
        for row in &ended_rows {
            events.push(insert_presence_event(&tx, cfg, tower_id, row, now)?);
            ended_sessions.push((row.key.clone(), row.run_id.clone()));
            if !holders.contains(&row.key) {
                holders.push(row.key.clone());
            }
        }
        let mut released_tickets = Vec::new();
        for holder in &holders {
            let (tickets, ticket_evs) = release_tickets_for_holder_tx(
                &tx,
                cfg,
                holder,
                &crate::tickets::actors::ActorRef::Program,
                "the flight was closed",
                Some(tower_id),
                now,
            )?;
            released_tickets.extend(tickets.into_iter().map(|t| t.id));
            events.extend(ticket_evs);
        }
        released_tickets.sort_unstable();
        released_tickets.dedup();

        let mut ended_plan = None;
        if let Some((plan_id, event)) =
            end_plan_of_closed_flight_tx(&tx, cfg, tower_id, callsign.as_str(), now)?
        {
            ended_plan = Some(plan_id);
            events.push(event);
        }
        tx.execute(
            "UPDATE flight_state SET status = 'closed', closed_at = ?2 WHERE flight_id = ?1",
            params![flight_id.as_str(), now],
        )
        .map_err(internal)?;
        tx.execute(
            "DELETE FROM controller_condition_acks WHERE flight_id = ?1",
            params![flight_id.as_str()],
        )
        .map_err(internal)?;
        events.push(insert_event_tx(
            &tx,
            cfg,
            EventType::FlightUpdated,
            Some(tower_id.to_string()),
            now,
            ServerEventData::FlightUpdated(FlightEventData {
                tower_id: tower_id.to_string(),
                flight_id: flight_id.clone(),
                callsign: callsign.clone(),
                removed: true,
            }),
        )?);
        tx.commit().map_err(internal)?;
        Ok(CloseSettlement {
            released_tickets,
            revoked_tokens,
            ended_sessions,
            ended_plan,
            events,
        })
    })
}

pub(crate) struct RestartSettlement {
    pub released_tickets: Vec<i64>,
    pub ended_sessions: Vec<(String, String)>,
    pub events: Vec<ServerEvent>,
}

/// Atomically marks the flight's old session ended (if not already ended) and releases its held
/// tickets with `"the flight was started again"` in one `Immediate` transaction.
pub(crate) fn settle_session_for_restart(
    store: &Store,
    tower_id: &str,
    callsign: &Callsign,
    old_terminal: &str,
) -> Result<RestartSettlement, StoreError> {
    let cfg = store.cfg();
    let now = now_ms();
    let own_key = flight_session_key(tower_id, callsign, old_terminal);
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let mut stmt = tx
            .prepare(
                "SELECT pa.id
                 FROM flights f
                 JOIN flight_state fs ON fs.flight_id = f.id AND fs.status = 'open'
                 JOIN agents pa ON pa.flight_id = f.id AND pa.kind = 'pilot'
                 JOIN agent_state past ON past.agent_id = pa.id
                 WHERE f.tower_id = ?1 AND f.callsign = ?2 AND past.terminal = ?3",
            )
            .map_err(internal)?;
        let agent_ids: Vec<AgentId> = stmt
            .query_map(params![tower_id, callsign.as_str(), old_terminal], |r| {
                Ok(AgentId::new(r.get::<_, String>(0)?))
            })
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        drop(stmt);
        let ended_rows =
            end_sessions_for_agents_tx(&tx, &agent_ids, SessionEndedReason::ProcessGone, now)?;

        let mut events = Vec::new();
        let mut ended_sessions = Vec::new();
        for row in &ended_rows {
            events.push(insert_presence_event(&tx, cfg, tower_id, row, now)?);
            ended_sessions.push((row.key.clone(), row.run_id.clone()));
        }
        let (tickets, ticket_evs) = release_tickets_for_holder_tx(
            &tx,
            cfg,
            &own_key,
            &crate::tickets::actors::ActorRef::Program,
            "the flight was started again",
            Some(tower_id),
            now,
        )?;
        let mut released_tickets: Vec<i64> = tickets.into_iter().map(|t| t.id).collect();
        released_tickets.sort_unstable();
        released_tickets.dedup();
        events.extend(ticket_evs);

        tx.commit().map_err(internal)?;
        Ok(RestartSettlement {
            released_tickets,
            ended_sessions,
            events,
        })
    })
}

/// Lists open, unclaimed ticket ids in `place_key` still assigned to `terminal`.
pub(crate) fn open_assigned_tickets(
    store: &Store,
    place_key: &str,
    terminal: &str,
) -> Result<Vec<i64>, StoreError> {
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT t.id FROM tickets t
                 JOIN agents a ON a.flight_id = t.assigned_flight_id AND a.kind = 'pilot'
                 JOIN agent_state ast ON ast.agent_id = a.id
                 WHERE ast.terminal = ?1 AND t.place_key = ?2 AND t.holder_kind IS NULL AND t.state != 'closed'
                 ORDER BY t.id ASC",
            )
            .map_err(internal)?;
        stmt.query_map(params![terminal, place_key], |r| r.get(0))
            .map_err(internal)?
            .collect::<Result<Vec<i64>, _>>()
            .map_err(internal)
    })
}
