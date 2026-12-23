//! Single-transaction insert and in-place diff-save for normalized flight plan tables.

use crate::plans::contract::{
    Plan, PlanItem, PlanItemEvent, PlanItemHistoryEntry, PlanLogEntry, PlanStep,
};
use crate::plans::persistence_codecs::{
    actor_to_str, hold_columns, item_event_to_str, item_kind_to_str, item_state_to_str,
    log_what_to_str, step_kind_to_str, step_state_to_str, to_opt_json,
};
pub(super) use crate::plans::persistence_read::{load_plan_conn, load_plan_step_conn};
use crate::plans::store::{PlanOwner, state_to_str};
use crate::store::{StoreError, internal};
use rusqlite::{ErrorCode, OptionalExtension, Transaction, params};
use std::collections::{HashMap, HashSet};

fn write_step_tx(
    tx: &Transaction<'_>,
    plan_id: i64,
    position: i64,
    step: &PlanStep,
    exists: bool,
) -> Result<(), StoreError> {
    let criteria_json = serde_json::to_string(&step.criteria).map_err(internal)?;
    let patch_json = to_opt_json(step.patch.as_ref())?;
    let check_state_json = to_opt_json(step.check_state.as_ref())?;
    if exists {
        tx.execute(
            "UPDATE steps SET position = ?1, state = ?2, goal = ?3, criteria_json = ?4,
                spec = ?5, result = ?6, dropped_reason = ?7, start_tree = ?8, estimate_lines = ?9,
                size_noticed = ?10, looks = ?11, patch_json = ?12, check_state_json = ?13,
                started_at = ?14, finished_at = ?15
             WHERE plan_id = ?16 AND id = ?17",
            params![
                position,
                step_state_to_str(step.state),
                step.goal,
                criteria_json,
                step.spec,
                step.result,
                step.dropped,
                step.start_tree,
                step.estimate_lines,
                i64::from(step.size_noticed),
                step.looks,
                patch_json,
                check_state_json,
                step.started,
                step.finished,
                plan_id,
                step.id,
            ],
        )
        .map_err(internal)?;
    } else {
        tx.execute(
            "INSERT INTO steps (plan_id, id, position, kind, state, goal, criteria_json,
                spec, result, dropped_reason, start_tree, estimate_lines, size_noticed,
                looks, patch_json, check_state_json, started_at, finished_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
            params![
                plan_id,
                step.id,
                position,
                step_kind_to_str(step.kind),
                step_state_to_str(step.state),
                step.goal,
                criteria_json,
                step.spec,
                step.result,
                step.dropped,
                step.start_tree,
                step.estimate_lines,
                i64::from(step.size_noticed),
                step.looks,
                patch_json,
                check_state_json,
                step.started,
                step.finished,
            ],
        )
        .map_err(internal)?;
    }
    Ok(())
}

fn insert_item_tx(
    tx: &Transaction<'_>,
    plan_id: i64,
    step_id: &str,
    seq: i64,
    item: &PlanItem,
) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO check_items (plan_id, step_id, id, seq, kind, title, evidence, state, duplicate_of)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            plan_id,
            step_id,
            item.id,
            seq,
            item_kind_to_str(item.kind),
            item.title,
            item.evidence,
            item_state_to_str(item.state),
            item.duplicate_of,
        ],
    )
    .map_err(internal)?;
    Ok(())
}

fn insert_item_events_tx(
    tx: &Transaction<'_>,
    plan_id: i64,
    step_id: &str,
    item_id: &str,
    entries: &[PlanItemHistoryEntry],
) -> Result<(), StoreError> {
    for entry in entries {
        let places_json = (!entry.places.is_empty())
            .then(|| serde_json::to_string(&entry.places).map_err(internal))
            .transpose()?;
        let (reason, duplicate_of) = if entry.event == PlanItemEvent::Duplicate {
            (None, entry.text.as_deref())
        } else {
            (entry.text.as_deref(), None)
        };
        tx.execute(
            "INSERT INTO check_item_events (plan_id, step_id, item_id, at, by, event, places_json, reason, duplicate_of, look)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                plan_id,
                step_id,
                item_id,
                entry.at,
                actor_to_str(entry.by),
                item_event_to_str(entry.event),
                places_json,
                reason,
                duplicate_of,
                entry.look,
            ],
        )
        .map_err(internal)?;
    }
    Ok(())
}

fn insert_plan_events_tx(
    tx: &Transaction<'_>,
    plan_id: i64,
    entries: &[PlanLogEntry],
) -> Result<(), StoreError> {
    for entry in entries {
        tx.execute(
            "INSERT INTO plan_events (plan_id, seq, at, who, what, step_id, look, text)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                plan_id,
                entry.seq,
                entry.at,
                actor_to_str(entry.who),
                log_what_to_str(entry.what),
                entry.step,
                entry.look,
                entry.text,
            ],
        )
        .map_err(internal)?;
    }
    Ok(())
}

pub(super) fn insert_plan_tx(
    tx: &Transaction<'_>,
    plan: &mut Plan,
    owner: &PlanOwner,
) -> Result<(), StoreError> {
    let tower_id = owner.tower_id.as_deref().ok_or_else(|| {
        StoreError::BadRequest("tower_id is required to file a flight plan".into())
    })?;
    let flight_id = plan
        .flight_id
        .as_deref()
        .ok_or_else(|| StoreError::BadRequest("flight_id must be non-empty".into()))?;

    // Verify every ticket exists before inserting into `plans` so missing tickets map to 404
    // rather than colliding with the open-plan UNIQUE constraint (409).
    let mut seen = HashSet::with_capacity(plan.tickets.len());
    plan.tickets.retain(|t| seen.insert(*t));
    for &ticket_id in &plan.tickets {
        let exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM tickets WHERE id = ?1",
                params![ticket_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?;
        if exists.is_none() {
            return Err(StoreError::NotFound(format!(
                "ticket {ticket_id} not found"
            )));
        }
    }

    let objectives_json = serde_json::to_string(&plan.objectives).map_err(internal)?;
    let (h_reason, h_step, h_text, h_val, h_since) = hold_columns(plan.hold.as_ref())?;
    let (ended_by, ended_reason) = match &plan.ended {
        Some(e) => (Some(actor_to_str(e.by)), Some(e.reason.as_str())),
        None => (None, None),
    };
    let insert_res: rusqlite::Result<(i64, i64)> = tx.query_row(
        "INSERT INTO plans (
            tower_id, flight_id, terminal_key, state, base, objectives_json, holds,
            hold_reason, hold_step_id, hold_text, hold_value_json, hold_since,
            ended_by, ended_reason, filed_at, closed_at
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6,
            (SELECT COALESCE(MAX(holds), 0) FROM plans WHERE tower_id = ?1 AND flight_id = ?2),
            ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15
         ) RETURNING id, holds",
        params![
            tower_id,
            flight_id,
            owner.terminal_key,
            state_to_str(plan.state),
            plan.base,
            objectives_json,
            h_reason,
            h_step,
            h_text,
            h_val,
            h_since,
            ended_by,
            ended_reason,
            plan.filed,
            plan.closed,
        ],
        |r| Ok((r.get(0)?, r.get(1)?)),
    );
    let (id, holds) = match insert_res {
        Ok(pair) => pair,
        Err(rusqlite::Error::SqliteFailure(f, _))
            if matches!(f.code, ErrorCode::ConstraintViolation)
                && f.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE =>
        {
            return Err(StoreError::Conflict(
                "flight already has an open flight plan".into(),
            ));
        }
        Err(e) => return Err(internal(e)),
    };
    plan.id = id;
    plan.holds = holds;

    for (pos, &ticket_id) in plan.tickets.iter().enumerate() {
        tx.execute(
            "INSERT INTO plan_tickets (plan_id, ticket_id, position) VALUES (?1, ?2, ?3)",
            params![id, ticket_id, pos as i64],
        )
        .map_err(internal)?;
    }
    for (idx, step) in plan.steps.iter().enumerate() {
        write_step_tx(tx, id, idx as i64, step, false)?;
        for (item_idx, item) in step.items.iter().enumerate() {
            insert_item_tx(tx, id, &step.id, item_idx as i64, item)?;
            insert_item_events_tx(tx, id, &step.id, &item.id, &item.history)?;
        }
    }
    insert_plan_events_tx(tx, id, &plan.log)?;
    Ok(())
}

pub(super) fn save_plan_tx(
    tx: &Transaction<'_>,
    prev: &Plan,
    next: &Plan,
) -> Result<(), StoreError> {
    let objectives_json = serde_json::to_string(&next.objectives).map_err(internal)?;
    let (h_reason, h_step, h_text, h_val, h_since) = hold_columns(next.hold.as_ref())?;
    let (ended_by, ended_reason) = match &next.ended {
        Some(e) => (Some(actor_to_str(e.by)), Some(e.reason.as_str())),
        None => (None, None),
    };
    tx.execute(
        "UPDATE plans SET state = ?1, base = ?2, objectives_json = ?3, holds = ?4,
            hold_reason = ?5, hold_step_id = ?6, hold_text = ?7, hold_value_json = ?8,
            hold_since = ?9, ended_by = ?10, ended_reason = ?11, closed_at = ?12
         WHERE id = ?13",
        params![
            state_to_str(next.state),
            next.base,
            objectives_json,
            next.holds,
            h_reason,
            h_step,
            h_text,
            h_val,
            h_since,
            ended_by,
            ended_reason,
            next.closed,
            next.id,
        ],
    )
    .map_err(internal)?;

    let prev_steps: HashMap<&str, &PlanStep> =
        prev.steps.iter().map(|s| (s.id.as_str(), s)).collect();
    for (idx, step) in next.steps.iter().enumerate() {
        let prev_step = prev_steps.get(step.id.as_str()).copied();
        write_step_tx(tx, next.id, idx as i64, step, prev_step.is_some())?;
        let prev_items: HashMap<&str, &PlanItem> = prev_step
            .map(|ps| ps.items.iter().map(|i| (i.id.as_str(), i)).collect())
            .unwrap_or_default();
        for (item_idx, item) in step.items.iter().enumerate() {
            let prev_item = prev_items.get(item.id.as_str()).copied();
            if let Some(pi) = prev_item {
                if item.state != pi.state
                    || item.duplicate_of != pi.duplicate_of
                    || item.title != pi.title
                    || item.evidence != pi.evidence
                {
                    tx.execute(
                        "UPDATE check_items SET seq = ?1, title = ?2, evidence = ?3, state = ?4, duplicate_of = ?5
                         WHERE plan_id = ?6 AND step_id = ?7 AND id = ?8",
                        params![
                            item_idx as i64,
                            item.title,
                            item.evidence,
                            item_state_to_str(item.state),
                            item.duplicate_of,
                            next.id,
                            step.id,
                            item.id,
                        ],
                    )
                    .map_err(internal)?;
                }
            } else {
                insert_item_tx(tx, next.id, &step.id, item_idx as i64, item)?;
            }
            let prev_len = prev_item.map_or(0, |pi| pi.history.len());
            if item.history.len() < prev_len {
                return Err(StoreError::Internal(format!(
                    "plan {} step {} item {} history shrank from {} to {}",
                    next.id,
                    step.id,
                    item.id,
                    prev_len,
                    item.history.len()
                )));
            }
            if item.history.len() > prev_len {
                insert_item_events_tx(tx, next.id, &step.id, &item.id, &item.history[prev_len..])?;
            }
        }
    }

    if next.log.len() < prev.log.len()
        || prev.log.iter().zip(&next.log).any(|(a, b)| {
            (a.seq, a.at, a.who, a.what, &a.step, a.look, &a.text)
                != (b.seq, b.at, b.who, b.what, &b.step, b.look, &b.text)
        })
    {
        return Err(StoreError::Internal(format!(
            "plan {} log prefix changed or shrank ({} -> {})",
            next.id,
            prev.log.len(),
            next.log.len()
        )));
    }
    if next.log.len() > prev.log.len() {
        insert_plan_events_tx(tx, next.id, &next.log[prev.log.len()..])?;
    }
    Ok(())
}
