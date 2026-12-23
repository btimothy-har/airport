//! Resetting undelivered `plan_check` rows when an agent starts a new session.

use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::deliveries::codec::kind_to_str;
use crate::deliveries::contract::{DeliveryCreatedData, DeliveryKind};
use crate::events::insert_event_tx;
use crate::store::{StoreConfig, StoreError, internal};
use airport_protocol::AgentId;
use rusqlite::{Transaction, params};

/// Resets an agent's unexpired `plan_check` rows that were `claimed` by an earlier session and never
/// acknowledged back to `pending`, and emits a fresh `delivery_created` event for each so the new
/// session's mailbox drains them.
pub(crate) fn reset_claimed_plan_check_deliveries_tx(
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    tower_id: &str,
    recipient_agent_id: &AgentId,
    at: i64,
) -> Result<Vec<ServerEvent>, StoreError> {
    let mut ids = tx
        .prepare(
            "UPDATE deliveries SET state = 'pending', claimed_at = NULL
             WHERE tower_id = ?1 AND recipient_agent_id = ?2 AND kind = ?4
               AND state = 'claimed' AND expires_at > ?3
             RETURNING id",
        )
        .map_err(internal)?
        .query_map(
            params![
                tower_id,
                recipient_agent_id.as_str(),
                at,
                kind_to_str(DeliveryKind::PlanCheck)
            ],
            |r| r.get(0),
        )
        .map_err(internal)?
        .collect::<Result<Vec<i64>, _>>()
        .map_err(internal)?;
    ids.sort_unstable();
    ids.into_iter()
        .map(|delivery_id| {
            insert_event_tx(
                tx,
                cfg,
                EventType::DeliveryCreated,
                Some(tower_id.to_string()),
                at,
                ServerEventData::DeliveryCreated(DeliveryCreatedData {
                    delivery_id,
                    recipient_agent_id: recipient_agent_id.clone(),
                    sender_agent_id: None,
                    kind: DeliveryKind::PlanCheck,
                }),
            )
        })
        .collect()
}
