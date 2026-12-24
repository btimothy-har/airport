//! Persistence helper for ending a tower (`POST /api/v1/towers/{id}/end`).

use crate::contract::ServerEvent;
use crate::store::{Store, StoreError, TOWER_SELECT, internal, now_ms, row_to_tower};
use airport_protocol::{EndTowerResponse, PlaceRef};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use tokio::sync::broadcast;

pub struct EndTowerResult {
    pub response: EndTowerResponse,
    pub revoked_tokens: Vec<(String, Option<String>)>,
    pub ended_checkout: Option<(PlaceRef, String)>,
    pub controller_terminal: Option<String>,
}

pub fn end_tower(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
) -> Result<EndTowerResult, StoreError> {
    let select_sql = format!("{TOWER_SELECT} WHERE t.id = ?1");
    let cfg = store.cfg();
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let Some(existing) = tx
            .query_row(&select_sql, params![tower_id], row_to_tower)
            .optional()
            .map_err(internal)?
        else {
            return Err(StoreError::NotFound(format!(
                "tower '{tower_id}' not found"
            )));
        };
        if existing.ended_at.is_some() {
            return Ok(EndTowerResult {
                response: EndTowerResponse {
                    tower: existing,
                    ended: false,
                    released_tickets: Vec::new(),
                    checkout_line: None,
                    patch_path: None,
                },
                revoked_tokens: Vec::new(),
                ended_checkout: None,
                controller_terminal: None,
            });
        }
        let flight_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM flights f JOIN flight_state fs ON fs.flight_id = f.id WHERE f.tower_id = ?1 AND fs.status = 'open'",
                params![tower_id],
                |r| r.get(0),
            )
            .map_err(internal)?;
        if flight_count > 0 {
            return Err(StoreError::Conflict(format!(
                "tower '{tower_id}' still has {flight_count} flight(s): close them before ending the tower"
            )));
        }

        let now = now_ms();
        tx.execute(
            "UPDATE tower_state SET ended_at = ?2, workspace_id = NULL WHERE tower_id = ?1",
            params![tower_id, now],
        )
        .map_err(internal)?;
        tx.execute(
            "DELETE FROM folder_claims WHERE tower_id = ?1",
            params![tower_id],
        )
        .map_err(internal)?;
        let revoked_tokens = crate::auth::store::revoke_tower_tokens_tx(&tx, tower_id, now)?;
        tx.execute(
            "UPDATE agent_state
             SET tab = NULL,
                 since = CASE
                     WHEN EXISTS (SELECT 1 FROM sessions s WHERE s.agent_id = agent_state.agent_id AND s.ended_at IS NULL) THEN ?2
                     ELSE since
                 END
             WHERE agent_id IN (SELECT id FROM agents WHERE tower_id = ?1)",
            params![tower_id, now],
        )
        .map_err(internal)?;
        tx.execute(
            "UPDATE sessions
             SET ended_at = ?2, ended_reason = 'tower_ended'
             WHERE ended_at IS NULL
               AND agent_id IN (SELECT id FROM agents WHERE tower_id = ?1)",
            params![tower_id, now],
        )
        .map_err(internal)?;

        let (mut released_tickets, events) = crate::tickets::release::release_tickets_for_tower_tx(
            &tx,
            cfg,
            tower_id,
            &crate::tickets::actors::ActorRef::Human,
            "tower ended",
            now,
        )?;
        released_tickets.sort_unstable();

        let updated = tx
            .query_row(&select_sql, params![tower_id], row_to_tower)
            .map_err(internal)?;
        tx.commit().map_err(internal)?;
        for ev in events {
            let _ = events_tx.send(ev);
        }
        Ok(EndTowerResult {
            response: EndTowerResponse {
                tower: updated,
                ended: true,
                released_tickets,
                checkout_line: None,
                patch_path: None,
            },
            revoked_tokens,
            ended_checkout: existing.repo.zip(existing.controller_checkout_path),
            controller_terminal: existing.controller.map(|c| c.terminal),
        })
    })
}
