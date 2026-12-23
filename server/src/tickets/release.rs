use crate::contract::ServerEvent;
use crate::store::{StoreConfig, StoreError, internal};
use crate::tickets::actors::ActorRef;
use crate::tickets::store::{StoredTicket, TICKET_FROM, TICKET_SELECT, row_to_stored_ticket};
use airport_protocol::{AgentId, FlightId};
use rusqlite::{OptionalExtension, Transaction, params};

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

pub(crate) fn parse_release_target_ids(
    flight_id: Option<FlightId>,
    agent_id: Option<AgentId>,
) -> Result<(Option<FlightId>, Option<AgentId>), StoreError> {
    match (flight_id, agent_id) {
        (Some(fid), None) => {
            let trimmed = fid.as_str().trim();
            if !crate::identifiers::is_flight_id_shape(trimmed) {
                return Err(StoreError::BadRequest(format!(
                    "flight_id '{trimmed}' must be a flight id (fl_<16 hex>)"
                )));
            }
            Ok((Some(FlightId::new(trimmed.to_string())), None))
        }
        (None, Some(aid)) => {
            let trimmed = aid.as_str().trim();
            if !crate::identifiers::is_agent_id_shape(trimmed) {
                return Err(StoreError::BadRequest(format!(
                    "agent_id '{trimmed}' must be an agent id (ag_<16 hex>)"
                )));
            }
            Ok((None, Some(AgentId::new(trimmed.to_string()))))
        }
        _ => Err(StoreError::BadRequest(
            "release-all requires exactly one of flight_id or agent_id".into(),
        )),
    }
}

pub(crate) fn resolve_release_target_tx(
    tx: &rusqlite::Transaction<'_>,
    caller_tower_id: Option<&str>,
    flight_id: Option<&FlightId>,
    agent_id: Option<&AgentId>,
) -> Result<Option<ReleaseTarget>, StoreError> {
    if let Some(fid) = flight_id {
        let tower_id: Option<String> = tx
            .query_row(
                "SELECT tower_id FROM flights WHERE id = ?1",
                params![fid.as_str()],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?;
        let Some(tid) = tower_id else {
            return Err(StoreError::NotFound(format!(
                "flight '{}' not found",
                fid.as_str()
            )));
        };
        if caller_tower_id.is_some_and(|caller_tid| caller_tid != tid) {
            return Err(StoreError::Forbidden(
                "controllers may release only holders of their own tower".into(),
            ));
        }
        return Ok(Some(ReleaseTarget::Flight(fid.clone())));
    }
    if let Some(aid) = agent_id {
        let row: Option<(String, String, Option<String>)> = tx
            .query_row(
                "SELECT tower_id, kind, flight_id FROM agents WHERE id = ?1",
                params![aid.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(internal)?;
        let Some((tid, kind, fid)) = row else {
            return Err(StoreError::NotFound(format!(
                "agent '{}' not found",
                aid.as_str()
            )));
        };
        if caller_tower_id.is_some_and(|caller_tid| caller_tid != tid) {
            return Err(StoreError::Forbidden(
                "controllers may release only holders of their own tower".into(),
            ));
        }
        return Ok(match (kind.as_str(), fid) {
            ("pilot", Some(fid)) => Some(ReleaseTarget::Flight(FlightId::new(fid))),
            ("controller", _) => Some(ReleaseTarget::Agent(aid.clone())),
            _ => None,
        });
    }
    Ok(None)
}

pub(crate) fn held_tickets_for_target_tx(
    tx: &rusqlite::Transaction<'_>,
    target: &ReleaseTarget,
) -> Result<Vec<StoredTicket>, StoreError> {
    let (clause, bind) = match target {
        ReleaseTarget::Flight(fid) => ("AND t.holding_flight_id = ?1", fid.as_str()),
        ReleaseTarget::Agent(aid) => ("AND t.holding_agent_id = ?1", aid.as_str()),
    };
    let sql = format!(
        "SELECT {TICKET_SELECT} {TICKET_FROM}
         WHERE t.state IN ('claimed', 'blocked') {clause}
         ORDER BY t.id ASC"
    );
    let mut stmt = tx.prepare(&sql).map_err(internal)?;
    stmt.query_map(params![bind], row_to_stored_ticket)
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)
}
