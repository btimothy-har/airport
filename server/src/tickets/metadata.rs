use crate::auth::TokenRole;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::store::{Store, StoreError, insert_event_tx, internal, now_ms};
use crate::tickets::contract::{
    AssignTicketRequest, LabelColour, LabelInUse, LabelName, Ticket, TicketAssignedEventData,
    TicketLabel, TicketMetadataUpdateRequest, TicketMetadataUpdatedEventData, TicketState,
    TicketView,
};
use crate::tickets::store::{
    CallerScope, build_ticket_view, check_place_access, event_tower_for_place, fetch_stored_ticket,
    holder_belongs_to_other_tower, labels_of, require_ticket, set_labels_tx, set_waits_tx,
    tower_place, validate_waits_for,
};
use crate::tickets::text::{
    MAX_ASSIGN_TEXT_LEN, colour_to_str, normalize_label_single, normalize_labels, str_to_colour,
    validate_non_empty,
};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use tokio::sync::broadcast;

pub struct AssignmentRollback {
    pub terminal_key: String,
    pub recorded_at: i64,
    pub prev_assigned_to: Option<String>,
    pub cleared_withdrawal_at: Option<i64>,
}

pub struct RecordAssignmentOutcome {
    pub recorded: bool,
    pub ticket: Ticket,
    pub delivery_tower_id: Option<String>,
    pub terminal_key: String,
    pub sent_back: bool,
    pub text: Option<String>,
    pub rollback: Option<AssignmentRollback>,
}

fn holder_matches_terminal(holder: &str, terminal_key: &str) -> bool {
    holder
        .rsplit_once('@')
        .is_some_and(|(_, tk)| tk == terminal_key)
}

fn terminal_belongs_to_tower(
    conn: &rusqlite::Connection,
    tower_id: &str,
    terminal_key: &str,
) -> Result<bool, StoreError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM tokens t
             JOIN agents a ON a.id = t.agent_id
             JOIN agent_state ast ON ast.agent_id = a.id
             WHERE a.tower_id = ?1
               AND (ast.terminal = ?2 OR (t.role = 'controller' AND ('controller:' || a.tower_id) = ?2))
               AND t.revoked_at IS NULL
             UNION ALL
             SELECT 1 FROM sessions s JOIN agents a ON a.id = s.agent_id WHERE a.tower_id = ?1 AND s.terminal = ?2
             UNION ALL
             SELECT 1 FROM flights f
             JOIN flight_state fs ON fs.flight_id = f.id
             JOIN agents a ON a.flight_id = f.id AND a.kind = 'pilot'
             JOIN agent_state ast ON ast.agent_id = a.id
             WHERE f.tower_id = ?1 AND ast.terminal = ?2 AND fs.status = 'open'
             LIMIT 1",
            params![tower_id, terminal_key],
            |r| r.get(0),
        )
        .optional()
        .map_err(internal)?;
    Ok(found.is_some())
}

fn derive_sent_back(
    tx: &rusqlite::Connection,
    caller: &CallerScope,
    ticket: &Ticket,
    terminal_key: &str,
) -> Result<bool, StoreError> {
    if ticket.state != TicketState::Done {
        return Ok(false);
    }
    let done_author = crate::tickets::reserved::latest_done_author(tx, ticket.id)?;
    let Some(author) = done_author else {
        return Ok(false);
    };
    let Some((flight_part, done_term)) = author.rsplit_once('@') else {
        return Ok(false);
    };
    let Some((done_tower, done_flight)) = flight_part.split_once('/') else {
        return Ok(false);
    };
    if caller
        .tower_id
        .as_deref()
        .is_some_and(|tid| tid != done_tower)
    {
        return Ok(false);
    }
    let same_flight: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM flights f
             JOIN flight_state fs ON fs.flight_id = f.id
             JOIN agents a ON a.flight_id = f.id AND a.kind = 'pilot'
             JOIN agent_state ast ON ast.agent_id = a.id
             WHERE f.tower_id = ?1 AND f.callsign = ?2 AND ast.terminal = ?3 AND fs.status = 'open'
             UNION ALL
             SELECT 1 FROM tokens t
             JOIN agents a ON a.id = t.agent_id
             JOIN agent_state ast ON ast.agent_id = a.id
             JOIN flights f ON f.id = a.flight_id
             WHERE a.tower_id = ?1 AND f.callsign = ?2 AND ast.terminal = ?3 AND t.revoked_at IS NULL
             LIMIT 1",
            params![done_tower, done_flight, terminal_key],
            |r| r.get(0),
        )
        .optional()
        .map_err(internal)?;
    if same_flight.is_some() {
        return Ok(true);
    }
    let other_owner: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM flights f
             JOIN flight_state fs ON fs.flight_id = f.id
             JOIN agents a ON a.flight_id = f.id AND a.kind = 'pilot'
             JOIN agent_state ast ON ast.agent_id = a.id
             WHERE ast.terminal = ?1 AND fs.status = 'open'
             UNION ALL
             SELECT 1 FROM tokens t
             JOIN agents a ON a.id = t.agent_id
             JOIN agent_state ast ON ast.agent_id = a.id
             WHERE a.flight_id IS NOT NULL AND ast.terminal = ?1 AND t.revoked_at IS NULL
             LIMIT 1",
            params![terminal_key],
            |r| r.get(0),
        )
        .optional()
        .map_err(internal)?;
    if other_owner.is_some() {
        return Ok(false);
    }
    Ok(done_term == terminal_key)
}

pub fn update_ticket_metadata(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    caller: &CallerScope,
    ticket_id: i64,
    req: TicketMetadataUpdateRequest,
) -> Result<TicketView, StoreError> {
    if caller.role == TokenRole::Pilot
        && (req.parent.is_some() || req.clear_parent.is_some() || req.waits_for.is_some())
    {
        return Err(StoreError::Forbidden(
            "pilots may update labels only, not parent or waits_for".into(),
        ));
    }
    if req.parent.is_some() && req.clear_parent == Some(true) {
        return Err(StoreError::BadRequest(
            "cannot set both parent and clear_parent".into(),
        ));
    }
    let normalized_labels = req.labels.as_deref().map(normalize_labels).transpose()?;
    let now = now_ms();
    let cfg = store.cfg();

    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let stored = require_ticket(&tx, ticket_id)?;
        check_place_access(caller, &stored.ticket.place_key)?;

        let mut changed = false;

        if req.clear_parent == Some(true) {
            if stored.ticket.parent.is_some() {
                tx.execute(
                    "UPDATE tickets SET parent = NULL, updated_at = ?1 WHERE id = ?2",
                    params![now, ticket_id],
                )
                .map_err(internal)?;
                changed = true;
            }
        } else if let Some(pid) = req.parent {
            if pid == ticket_id {
                return Err(StoreError::BadRequest(format!(
                    "ticket #{ticket_id} cannot be under itself"
                )));
            }
            let target = fetch_stored_ticket(&tx, pid)?.ok_or_else(|| {
                StoreError::BadRequest(format!("parent ticket #{pid} not found"))
            })?;
            if let Some(gp) = target.ticket.parent {
                return Err(StoreError::BadRequest(format!(
                    "ticket #{pid} is under #{gp}: a ticket under a parent has none under itself"
                )));
            }
            if target.ticket.place_key != stored.ticket.place_key {
                return Err(StoreError::BadRequest(format!(
                    "ticket #{pid} is in another place"
                )));
            }
            let has_children: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM tickets WHERE parent = ?1 LIMIT 1",
                    params![ticket_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(internal)?;
            if has_children.is_some() {
                return Err(StoreError::BadRequest(format!(
                    "ticket #{ticket_id} has tickets under it"
                )));
            }
            if target.ticket.state == TicketState::Closed
                && stored.ticket.state != TicketState::Closed
            {
                return Err(StoreError::BadRequest(format!("ticket #{pid} is closed")));
            }
            if stored.ticket.parent != Some(pid) {
                tx.execute(
                    "UPDATE tickets SET parent = ?1, updated_at = ?2 WHERE id = ?3",
                    params![pid, now, ticket_id],
                )
                .map_err(internal)?;
                changed = true;
            }
        }

        if let Some(raw_waits) = req.waits_for.as_deref() {
            let new_waits = validate_waits_for(&tx, Some(ticket_id), raw_waits)?;
            let cur_waits: Vec<i64> = tx
                .prepare("SELECT waits_for FROM ticket_waits WHERE ticket_id = ?1 ORDER BY waits_for ASC")
                .map_err(internal)?
                .query_map(params![ticket_id], |r| r.get(0))
                .map_err(internal)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(internal)?;
            if cur_waits != new_waits {
                set_waits_tx(&tx, ticket_id, &new_waits)?;
                changed = true;
            }
        }

        if let Some(new_labels) = normalized_labels.as_deref() {
            let cur_labels: Vec<String> = labels_of(&tx, ticket_id)?
                .into_iter()
                .map(|l| l.name.0)
                .collect();
            if cur_labels != new_labels {
                set_labels_tx(&tx, ticket_id, new_labels)?;
                changed = true;
            }
        }

        let mut event = None;
        if changed {
            tx.execute(
                "UPDATE tickets SET updated_at = ?1 WHERE id = ?2",
                params![now, ticket_id],
            )
            .map_err(internal)?;
            let ev_tower = event_tower_for_place(&tx, caller, &stored.ticket.place_key)?;
            event = Some(insert_event_tx(
                &tx,
                cfg,
                EventType::TicketMetadataUpdated,
                ev_tower,
                now,
                ServerEventData::TicketMetadataUpdated(TicketMetadataUpdatedEventData {
                    ticket_id,
                }),
            )?);
        }

        let updated = require_ticket(&tx, ticket_id)?.ticket;
        let view = build_ticket_view(&tx, updated)?;
        tx.commit().map_err(internal)?;
        if let Some(ev) = event {
            let _ = events_tx.send(ev);
        }
        Ok(view)
    })
}

pub fn record_assignment(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    caller: &CallerScope,
    ticket_id: i64,
    req: AssignTicketRequest,
    wait: bool,
) -> Result<RecordAssignmentOutcome, StoreError> {
    if caller.role == TokenRole::Pilot {
        return Err(StoreError::Forbidden("pilots cannot assign tickets".into()));
    }
    let terminal_key = validate_non_empty(&req.terminal_key, "terminal_key")?;
    let text = match req.text.as_deref() {
        Some(raw) => {
            let s = raw.trim();
            if s.chars().count() > MAX_ASSIGN_TEXT_LEN {
                return Err(StoreError::BadRequest(format!(
                    "assignment text must be at most {MAX_ASSIGN_TEXT_LEN} characters"
                )));
            }
            (!s.is_empty()).then(|| s.to_string())
        }
        None => None,
    };
    let now = now_ms();
    let cfg = store.cfg();

    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let stored = require_ticket(&tx, ticket_id)?;
        check_place_access(caller, &stored.ticket.place_key)?;

        if stored.ticket.state == TicketState::Closed {
            return Err(StoreError::Conflict(format!(
                "ticket #{ticket_id} is closed"
            )));
        }
        if caller.role == TokenRole::Controller
            && let Some(tid) = &caller.tower_id
            && !terminal_belongs_to_tower(&tx, tid, &terminal_key)?
        {
            return Err(StoreError::Forbidden(
                "cannot assign a ticket to a terminal outside your tower".into(),
            ));
        }
        if holder_belongs_to_other_tower(caller, &stored) {
            return Err(StoreError::Forbidden(format!(
                "ticket #{ticket_id} is held by another tower's flight"
            )));
        }
        if stored.ticket.state == TicketState::New {
            return Err(StoreError::Conflict(format!(
                "ticket #{ticket_id} is new: promote it with `ticket ready` first"
            )));
        }
        if let Some(holder) = &stored.ticket.holder
            && req.seen_holder.as_deref() != Some(holder.as_str())
            && !holder_matches_terminal(holder, &terminal_key)
        {
            return Ok(RecordAssignmentOutcome {
                recorded: false,
                ticket: stored.ticket,
                delivery_tower_id: None,
                terminal_key,
                sent_back: false,
                text,
                rollback: None,
            });
        }
        let delivery_tower_id = event_tower_for_place(&tx, caller, &stored.ticket.place_key)?;
        if wait && delivery_tower_id.is_none() {
            return Err(StoreError::BadRequest(
                "cannot wait for assignment delivery: no tower exists for this place".into(),
            ));
        }
        let sent_back = derive_sent_back(&tx, caller, &stored.ticket, &terminal_key)?;
        let prev_assigned_to = stored.ticket.assigned_to.clone();
        let cleared_withdrawal_at: Option<i64> = tx
            .query_row(
                "SELECT withdrawn_at FROM ticket_withdrawals WHERE ticket_id = ?1 AND terminal_key = ?2",
                params![ticket_id, terminal_key],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?;
        tx.execute(
            "DELETE FROM ticket_withdrawals WHERE ticket_id = ?1 AND terminal_key = ?2",
            params![ticket_id, terminal_key],
        )
        .map_err(internal)?;
        tx.execute(
            "UPDATE tickets SET assigned_to = ?1, updated_at = ?2 WHERE id = ?3",
            params![terminal_key, now, ticket_id],
        )
        .map_err(internal)?;

        let updated = require_ticket(&tx, ticket_id)?.ticket;
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::TicketAssigned,
            delivery_tower_id.clone(),
            now,
            ServerEventData::TicketAssigned(TicketAssignedEventData {
                ticket_id,
                assigned_to: Some(terminal_key.clone()),
            }),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok(RecordAssignmentOutcome {
            recorded: true,
            ticket: updated,
            delivery_tower_id,
            rollback: Some(AssignmentRollback {
                terminal_key: terminal_key.clone(),
                recorded_at: now,
                prev_assigned_to,
                cleared_withdrawal_at,
            }),
            terminal_key,
            sent_back,
            text,
        })
    })
}

pub fn rollback_assignment(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    caller: &CallerScope,
    ticket_id: i64,
    rb: &AssignmentRollback,
) -> Result<Ticket, StoreError> {
    let now = now_ms();
    let cfg = store.cfg();
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let stored = require_ticket(&tx, ticket_id)?;
        let mut event = None;
        if stored.ticket.assigned_to.as_deref() == Some(rb.terminal_key.as_str())
            && stored.ticket.updated_at == rb.recorded_at
        {
            tx.execute(
                "UPDATE tickets SET assigned_to = ?1, updated_at = ?2 WHERE id = ?3",
                params![rb.prev_assigned_to, now, ticket_id],
            )
            .map_err(internal)?;
            if let Some(withdrawn_at) = rb.cleared_withdrawal_at {
                tx.execute(
                    "INSERT OR REPLACE INTO ticket_withdrawals (ticket_id, terminal_key, withdrawn_at)
                     VALUES (?1, ?2, ?3)",
                    params![ticket_id, rb.terminal_key, withdrawn_at],
                )
                .map_err(internal)?;
            }
            let ev_tower = event_tower_for_place(&tx, caller, &stored.ticket.place_key)?;
            event = Some(insert_event_tx(
                &tx,
                cfg,
                EventType::TicketAssigned,
                ev_tower,
                now,
                ServerEventData::TicketAssigned(TicketAssignedEventData {
                    ticket_id,
                    assigned_to: rb.prev_assigned_to.clone(),
                }),
            )?);
        }
        let updated = require_ticket(&tx, ticket_id)?.ticket;
        tx.commit().map_err(internal)?;
        if let Some(ev) = event {
            let _ = events_tx.send(ev);
        }
        Ok(updated)
    })
}

pub fn withdraw_assignment(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    caller: &CallerScope,
    ticket_id: i64,
) -> Result<Ticket, StoreError> {
    if caller.role == TokenRole::Pilot {
        return Err(StoreError::Forbidden(
            "pilots cannot withdraw assignments".into(),
        ));
    }
    let now = now_ms();
    let cfg = store.cfg();
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let stored = require_ticket(&tx, ticket_id)?;
        check_place_access(caller, &stored.ticket.place_key)?;
        if holder_belongs_to_other_tower(caller, &stored) {
            return Err(StoreError::Forbidden(format!(
                "ticket #{ticket_id} is held by another tower's flight"
            )));
        }

        let mut event = None;
        if let Some(prev_tk) = stored.ticket.assigned_to.as_deref() {
            tx.execute(
                "INSERT OR REPLACE INTO ticket_withdrawals (ticket_id, terminal_key, withdrawn_at)
                 VALUES (?1, ?2, ?3)",
                params![ticket_id, prev_tk, now],
            )
            .map_err(internal)?;
            tx.execute(
                "UPDATE tickets SET assigned_to = NULL, updated_at = ?1 WHERE id = ?2",
                params![now, ticket_id],
            )
            .map_err(internal)?;
            let ev_tower = event_tower_for_place(&tx, caller, &stored.ticket.place_key)?;
            event = Some(insert_event_tx(
                &tx,
                cfg,
                EventType::TicketAssigned,
                ev_tower,
                now,
                ServerEventData::TicketAssigned(TicketAssignedEventData {
                    ticket_id,
                    assigned_to: None,
                }),
            )?);
        }
        let updated = require_ticket(&tx, ticket_id)?.ticket;
        tx.commit().map_err(internal)?;
        if let Some(ev) = event {
            let _ = events_tx.send(ev);
        }
        Ok(updated)
    })
}

pub fn list_labels(
    store: &Store,
    caller: &CallerScope,
    place: Option<String>,
) -> Result<Vec<LabelInUse>, StoreError> {
    let place_param = match place {
        Some(raw) if !raw.trim().is_empty() => Some(
            crate::identifiers::validate_place_key("place", &raw)
                .map_err(StoreError::BadRequest)?,
        ),
        _ => None,
    };
    if let Some(caller_place) = &caller.place_key
        && let Some(req_place) = &place_param
        && req_place != caller_place
    {
        return Err(StoreError::Forbidden(
            "cannot list labels for another place".into(),
        ));
    }
    store.with_conn(|conn| {
        let allowed_place: Option<String> = match caller.role {
            TokenRole::Pilot => caller.place_key.clone(),
            TokenRole::Controller => match place_param {
                Some(p) => Some(p),
                None => {
                    let tid = caller.tower_id.as_deref().expect("controller has tower_id");
                    tower_place(conn, tid)?
                }
            },
            TokenRole::Human => place_param,
        };
        let mut stmt = conn
            .prepare(
                "SELECT l.name, l.colour, COUNT(*) AS open
                 FROM labels l
                 JOIN ticket_labels g ON g.label = l.name
                 JOIN tickets t ON t.id = g.ticket_id
                 WHERE t.state <> 'closed'
                   AND (?1 IS NULL OR t.place_key = ?1)
                 GROUP BY l.name
                 ORDER BY l.name ASC",
            )
            .map_err(internal)?;
        stmt.query_map(params![allowed_place], |r| {
            Ok(LabelInUse {
                name: LabelName(r.get(0)?),
                colour: str_to_colour(&r.get::<_, String>(1)?)?,
                open: r.get(2)?,
            })
        })
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)
    })
}

pub fn update_label_colour(
    store: &Store,
    caller: &CallerScope,
    raw_name: &str,
    colour: LabelColour,
) -> Result<TicketLabel, StoreError> {
    if caller.role == TokenRole::Pilot {
        return Err(StoreError::Forbidden(
            "pilots cannot recolour labels".into(),
        ));
    }
    let name = normalize_label_single(raw_name)?;
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let exists: Option<i64> = tx
            .query_row("SELECT 1 FROM labels WHERE name = ?1", params![name], |r| {
                r.get(0)
            })
            .optional()
            .map_err(internal)?;
        if exists.is_none() {
            // Never echo agent-written label text in error messages.
            return Err(StoreError::NotFound("no label by that name".into()));
        }
        tx.execute(
            "UPDATE labels SET colour = ?1 WHERE name = ?2",
            params![colour_to_str(colour), name],
        )
        .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(TicketLabel {
            name: LabelName(name),
            colour,
        })
    })
}
