use crate::contract::ServerEvent;
use crate::store::{StoreConfig, StoreError, internal};
use crate::tickets::actors::{ActorRef, HOLDER_DISPLAY_SQL};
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
