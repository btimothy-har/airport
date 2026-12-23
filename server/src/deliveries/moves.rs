//! Moving a flight's undelivered check results when it is started again on another terminal.

use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::deliveries::contract::{DeliveryCreatedData, DeliveryKind};
use crate::deliveries::store::kind_to_str;
use crate::events::insert_event_tx;
use crate::store::{StoreConfig, StoreError, internal};
use rusqlite::{Transaction, params};

/// Hands a flight's undelivered `plan_check` rows to its new terminal. A row the old terminal
/// claimed and never acknowledged goes back to `pending`.
pub(crate) fn move_plan_check_deliveries_tx(
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    tower_id: &str,
    old_terminal: &str,
    new_terminal: &str,
    at: i64,
) -> Result<Vec<ServerEvent>, StoreError> {
    let mut ids = tx
        .prepare(
            "UPDATE deliveries SET terminal_key = ?3, state = 'pending', claimed_at = NULL
             WHERE tower_id = ?1 AND terminal_key = ?2 AND kind = ?5
               AND state IN ('pending', 'claimed') AND expires_at > ?4
             RETURNING id",
        )
        .map_err(internal)?
        .query_map(
            params![
                tower_id,
                old_terminal,
                new_terminal,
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
                    terminal_key: new_terminal.to_string(),
                    kind: DeliveryKind::PlanCheck,
                }),
            )
        })
        .collect()
}
