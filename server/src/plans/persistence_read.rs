//! Single-connection full-plan and per-step loaders for normalized flight plan tables.

use crate::plans::contract::{
    Plan, PlanEnded, PlanHold, PlanItem, PlanItemEvent, PlanItemHistoryEntry, PlanLogEntry,
    PlanStep, PlanStepCheckState, PlanStepPatch, PlanText,
};
use crate::plans::persistence_codecs::{
    parse_actor, parse_hold_reason, parse_item_event, parse_item_kind, parse_item_state,
    parse_json, parse_log_what, parse_plan_state, parse_step_kind, parse_step_state,
};
use crate::plans::store::{PlanOwner, PlanRecord};
use crate::store::{StoreError, internal};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashMap;

const STEP_SELECT_COLS: &str = "id, kind, state, goal, criteria_json, spec, result, dropped_reason,
    start_tree, estimate_lines, size_noticed, looks, patch_json, check_state_json, checker_agent_id, started_at, finished_at";

fn row_to_step(
    row: &rusqlite::Row<'_>,
    plan_id: i64,
    flight_id: &str,
) -> Result<PlanStep, StoreError> {
    let criteria_raw: String = row.get(4).map_err(internal)?;
    let patch_raw: Option<String> = row.get(12).map_err(internal)?;
    let cs_raw: Option<String> = row.get(13).map_err(internal)?;
    let checker_agent_id: Option<String> = row.get(14).map_err(internal)?;
    Ok(PlanStep {
        id: row.get(0).map_err(internal)?,
        kind: parse_step_kind(&row.get::<_, String>(1).map_err(internal)?)?,
        state: parse_step_state(&row.get::<_, String>(2).map_err(internal)?)?,
        goal: row.get(3).map_err(internal)?,
        criteria: parse_json::<Vec<PlanText>>(&criteria_raw, plan_id, flight_id, "criteria_json")?,
        spec: row.get(5).map_err(internal)?,
        result: row.get(6).map_err(internal)?,
        dropped: row.get(7).map_err(internal)?,
        start_tree: row.get(8).map_err(internal)?,
        estimate_lines: row.get(9).map_err(internal)?,
        size_noticed: row.get::<_, i64>(10).map_err(internal)? != 0,
        looks: row.get(11).map_err(internal)?,
        patch: patch_raw
            .as_deref()
            .map(|r| parse_json::<PlanStepPatch>(r, plan_id, flight_id, "patch_json"))
            .transpose()?,
        check_state: cs_raw
            .as_deref()
            .map(|r| parse_json::<PlanStepCheckState>(r, plan_id, flight_id, "check_state_json"))
            .transpose()?,
        checker_agent_id: checker_agent_id.map(airport_protocol::AgentId::new),
        started: row.get(15).map_err(internal)?,
        finished: row.get(16).map_err(internal)?,
        items: Vec::new(),
    })
}

fn load_step_items_conn(
    conn: &Connection,
    plan_id: i64,
    flight_id: &str,
    step_id: &str,
) -> Result<Vec<PlanItem>, StoreError> {
    let mut item_stmt = conn
        .prepare(
            "SELECT id, kind, title, evidence, state, duplicate_of
             FROM check_items
             WHERE plan_id = ?1 AND step_id = ?2
             ORDER BY seq ASC",
        )
        .map_err(internal)?;
    let mut items = Vec::new();
    let mut item_index: HashMap<String, usize> = HashMap::new();
    let mut rows = item_stmt
        .query(params![plan_id, step_id])
        .map_err(internal)?;
    while let Some(r) = rows.next().map_err(internal)? {
        let id: String = r.get(0).map_err(internal)?;
        item_index.insert(id.clone(), items.len());
        items.push(PlanItem {
            id,
            kind: parse_item_kind(&r.get::<_, String>(1).map_err(internal)?)?,
            title: r.get(2).map_err(internal)?,
            evidence: r.get(3).map_err(internal)?,
            state: parse_item_state(&r.get::<_, String>(4).map_err(internal)?)?,
            history: Vec::new(),
            duplicate_of: r.get(5).map_err(internal)?,
        });
    }
    if items.is_empty() {
        return Ok(items);
    }
    let mut ev_stmt = conn
        .prepare(
            "SELECT item_id, at, by, event, places_json, reason, duplicate_of, look
             FROM check_item_events
             WHERE plan_id = ?1 AND step_id = ?2
             ORDER BY id ASC",
        )
        .map_err(internal)?;
    let mut ev_rows = ev_stmt.query(params![plan_id, step_id]).map_err(internal)?;
    while let Some(r) = ev_rows.next().map_err(internal)? {
        let item_id: String = r.get(0).map_err(internal)?;
        let Some(&idx) = item_index.get(&item_id) else {
            continue;
        };
        let event = parse_item_event(&r.get::<_, String>(3).map_err(internal)?)?;
        let places = match r.get::<_, Option<String>>(4).map_err(internal)? {
            Some(raw) => parse_json(&raw, plan_id, flight_id, "places_json")?,
            None => Vec::new(),
        };
        let reason: Option<String> = r.get(5).map_err(internal)?;
        let dup: Option<String> = r.get(6).map_err(internal)?;
        let text = if event == PlanItemEvent::Duplicate {
            dup.or(reason)
        } else {
            reason
        };
        items[idx].history.push(PlanItemHistoryEntry {
            at: r.get(1).map_err(internal)?,
            by: parse_actor(&r.get::<_, String>(2).map_err(internal)?)?,
            event,
            places,
            text,
            look: r.get(7).map_err(internal)?,
        });
    }
    Ok(items)
}

pub(super) fn load_plan_conn(
    conn: &Connection,
    plan_id: i64,
) -> Result<Option<PlanRecord>, StoreError> {
    let head = conn
        .query_row(
            "SELECT p.id, f.tower_id, p.flight_id, f.callsign, p.state, p.base, p.objectives_json, p.holds,
                    p.hold_reason, p.hold_step_id, p.hold_text, p.hold_value_json, p.hold_since,
                    p.ended_by, p.ended_reason, p.filed_at, p.closed_at
             FROM plans p JOIN flights f ON f.id = p.flight_id WHERE p.id = ?1",
            params![plan_id],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, i64>(7)?,
                    r.get::<_, Option<String>>(8)?,
                    r.get::<_, Option<String>>(9)?,
                    r.get::<_, Option<String>>(10)?,
                    r.get::<_, Option<String>>(11)?,
                    r.get::<_, Option<i64>>(12)?,
                    r.get::<_, Option<String>>(13)?,
                    r.get::<_, Option<String>>(14)?,
                    r.get::<_, i64>(15)?,
                    r.get::<_, Option<i64>>(16)?,
                ))
            },
        )
        .optional()
        .map_err(internal)?;
    let Some((
        id,
        tower_id,
        flight_id,
        callsign,
        state_s,
        base,
        objectives_raw,
        holds,
        hold_reason,
        hold_step_id,
        hold_text,
        hold_value_raw,
        hold_since,
        ended_by,
        ended_reason,
        filed,
        closed,
    )) = head
    else {
        return Ok(None);
    };

    let objectives: Vec<PlanText> = parse_json(&objectives_raw, id, &flight_id, "objectives_json")?;
    let hold = match hold_reason {
        Some(reason_s) => Some(PlanHold {
            reason: parse_hold_reason(&reason_s)?,
            step: hold_step_id,
            text: hold_text.unwrap_or_default(),
            value: hold_value_raw
                .as_deref()
                .map(|raw| parse_json(raw, id, &flight_id, "hold_value_json"))
                .transpose()?,
            since: hold_since.unwrap_or(0),
        }),
        None => None,
    };
    let ended = match ended_by {
        Some(by_s) => Some(PlanEnded {
            by: parse_actor(&by_s)?,
            reason: ended_reason.unwrap_or_default(),
        }),
        None => None,
    };

    let mut t_stmt = conn
        .prepare("SELECT ticket_id FROM plan_tickets WHERE plan_id = ?1 ORDER BY position ASC")
        .map_err(internal)?;
    let tickets: Vec<i64> = t_stmt
        .query_map(params![id], |r| r.get(0))
        .map_err(internal)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(internal)?;

    let mut s_stmt = conn
        .prepare(&format!(
            "SELECT {STEP_SELECT_COLS} FROM steps WHERE plan_id = ?1 ORDER BY position ASC"
        ))
        .map_err(internal)?;
    let mut steps = Vec::new();
    let mut s_rows = s_stmt.query(params![id]).map_err(internal)?;
    while let Some(r) = s_rows.next().map_err(internal)? {
        let mut step = row_to_step(r, id, &flight_id)?;
        step.items = load_step_items_conn(conn, id, &flight_id, &step.id)?;
        steps.push(step);
    }

    let mut l_stmt = conn
        .prepare(
            "SELECT seq, at, who, what, step_id, look, text
             FROM plan_events WHERE plan_id = ?1 ORDER BY seq ASC",
        )
        .map_err(internal)?;
    let mut log = Vec::new();
    let mut l_rows = l_stmt.query(params![id]).map_err(internal)?;
    while let Some(r) = l_rows.next().map_err(internal)? {
        log.push(PlanLogEntry {
            seq: r.get(0).map_err(internal)?,
            at: r.get(1).map_err(internal)?,
            who: parse_actor(&r.get::<_, String>(2).map_err(internal)?)?,
            what: parse_log_what(&r.get::<_, String>(3).map_err(internal)?)?,
            step: r.get(4).map_err(internal)?,
            look: r.get(5).map_err(internal)?,
            text: r.get(6).map_err(internal)?,
        });
    }

    let owner = PlanOwner {
        tower_id: Some(tower_id),
        flight_id: Some(airport_protocol::FlightId::new(flight_id.clone())),
        callsign: Some(callsign.clone()),
    };
    let plan = Plan {
        id,
        flight_id: Some(airport_protocol::FlightId::new(flight_id)),
        callsign: Some(airport_protocol::Callsign::new(callsign)),
        state: parse_plan_state(&state_s)?,
        base,
        filed,
        closed,
        ended,
        hold,
        holds,
        objectives,
        tickets,
        steps,
        log,
    };
    Ok(Some(PlanRecord { plan, owner }))
}

pub(super) fn load_plan_step_conn(
    conn: &Connection,
    plan_id: i64,
    step_id: &str,
) -> Result<Option<(PlanOwner, Option<PlanStep>)>, StoreError> {
    let owner_row = conn
        .query_row(
            "SELECT f.tower_id, p.flight_id, f.callsign FROM plans p JOIN flights f ON f.id = p.flight_id WHERE p.id = ?1",
            params![plan_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()
        .map_err(internal)?;
    let Some((tower_id, flight_id, callsign)) = owner_row else {
        return Ok(None);
    };
    let owner = PlanOwner {
        tower_id: Some(tower_id),
        flight_id: Some(airport_protocol::FlightId::new(flight_id.clone())),
        callsign: Some(callsign),
    };
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {STEP_SELECT_COLS} FROM steps WHERE plan_id = ?1 AND id = ?2"
        ))
        .map_err(internal)?;
    let mut rows = stmt.query(params![plan_id, step_id]).map_err(internal)?;
    let step = match rows.next().map_err(internal)? {
        Some(r) => {
            let mut s = row_to_step(r, plan_id, &flight_id)?;
            s.items = load_step_items_conn(conn, plan_id, &flight_id, &s.id)?;
            Some(s)
        }
        None => None,
    };
    Ok(Some((owner, step)))
}
