use crate::auth::TokenRole;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::store::{Store, StoreConfig, StoreError, insert_event_tx, internal, now_ms};
use crate::tickets::contract::{
    CloseReason, PostTicketUpdateRequest, PostTicketUpdateResponse, ReleaseAllTicketsRequest,
    Ticket, TicketLinkKind, TicketState, TicketUpdateKind, TicketUpdatedEventData,
};
use crate::tickets::links::insert_link_tx;
use crate::tickets::store::{
    CallerScope, NewUpdate, StoredTicket, check_place_access, event_tower_for_place,
    event_tower_or_newest_for_place, holder_belongs_to_other_tower, insert_update_tx,
    require_ticket, row_to_stored_ticket, row_to_update,
};
use crate::tickets::text::{
    MAX_BODY_LEN, MAX_BRANCH_LEN, MAX_PULL_LEN, close_to_str, state_to_str, validate_body,
    validate_non_empty, validate_optional_single_line,
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use tokio::sync::broadcast;

fn is_withdrawn(conn: &Connection, ticket_id: i64, terminal_key: &str) -> Result<bool, StoreError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM ticket_withdrawals WHERE ticket_id = ?1 AND flight_id = ?2",
            params![ticket_id, flight_id.as_str()],
            |r| r.get(0),
        )
        .optional()
        .map_err(internal)?;
    Ok(found.is_some())
}

fn place_in_ready_queue(
    conn: &Connection,
    ticket_id: i64,
    place_key: &str,
    requested_rank: Option<i64>,
    now: i64,
) -> Result<(), StoreError> {
    let mut order: Vec<i64> = conn
        .prepare(
            "SELECT id FROM tickets
             WHERE place_key = ?1 AND state = 'ready' AND id <> ?2
             ORDER BY rank ASC, id ASC",
        )
        .map_err(internal)?
        .query_map(params![place_key, ticket_id], |r| r.get(0))
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)?;
    let pos = match requested_rank {
        Some(r) => ((r - 1) as usize).min(order.len()),
        None => 0,
    };
    order.insert(pos, ticket_id);
    for (idx, id) in order.into_iter().enumerate() {
        let rank = (idx + 1) as i64;
        conn.execute(
            "UPDATE tickets SET state = 'ready', rank = ?1, updated_at = ?2
             WHERE id = ?3 AND (state <> 'ready' OR rank IS NOT ?1)",
            params![rank, now, id],
        )
        .map_err(internal)?;
    }
    Ok(())
}

enum TransitionAction {
    SameState {
        rerank: bool,
    },
    ClaimNoOp,
    Promote,
    Claim {
        preserve_claimed_at: bool,
        takeover: bool,
    },
    HolderState,
    Done,
    Release {
        from_done: bool,
    },
    Close(CloseReason),
}

fn plan_transition(
    tx: &Connection,
    caller: &CallerScope,
    stored: &StoredTicket,
    req: &PostTicketUpdateRequest,
) -> Result<TransitionAction, StoreError> {
    let ticket_id = stored.ticket.id;
    let cur = stored.ticket.state;
    let next = req.state;
    if cur == TicketState::Closed {
        return Err(StoreError::Conflict(format!(
            "ticket #{ticket_id} is closed"
        )));
    }

    let is_admin = matches!(caller.role, TokenRole::Human | TokenRole::Controller);
    let is_holder = is_same_holder(caller, stored);
    let is_assigned_to_caller =
        caller.flight_id.is_some() && stored.assigned_flight_id == caller.flight_id;
    let holder_desc = stored.ticket.holder.as_deref().unwrap_or("another session");

    let check_withdrawal = || -> Result<(), StoreError> {
        if caller.role == TokenRole::Pilot
            && let Some(fid) = &caller.flight_id
            && is_withdrawn(tx, ticket_id, fid)?
        {
            return Err(StoreError::Forbidden(
                "assignment was withdrawn for this terminal".into(),
            ));
        }
        Ok(())
    };
    if matches!(cur, TicketState::Claimed | TicketState::Blocked)
        && holder_belongs_to_other_tower(caller, stored)
    {
        return Err(StoreError::Forbidden(format!(
            "ticket #{ticket_id} is held by another tower's flight"
        )));
    }

    match (cur, next) {
        (TicketState::New, TicketState::New) => {
            if !is_admin {
                return Err(StoreError::Forbidden(
                    "only controller or human may update a new ticket".into(),
                ));
            }
            Ok(TransitionAction::SameState { rerank: false })
        }
        (TicketState::Ready, TicketState::Ready) => {
            if !is_admin {
                return Err(StoreError::Forbidden(
                    "only controller or human may update a ready ticket".into(),
                ));
            }
            Ok(TransitionAction::SameState {
                rerank: req.rank.is_some(),
            })
        }
        (TicketState::Claimed, TicketState::Claimed) => {
            if is_exact_holder
                && req.text.trim().is_empty()
                && req.branch.is_none()
                && req.pull.is_none()
            {
                Ok(TransitionAction::ClaimNoOp)
            } else if is_holder || is_admin {
                Ok(TransitionAction::SameState { rerank: false })
            } else if is_assigned_to_caller {
                check_withdrawal()?;
                Ok(TransitionAction::Claim {
                    preserve_claimed_at: false,
                    takeover: true,
                })
            } else {
                Err(StoreError::Conflict(format!(
                    "ticket #{ticket_id} is held by {holder_desc}"
                )))
            }
        }
        (TicketState::Blocked, TicketState::Blocked) | (TicketState::Done, TicketState::Done) => {
            if !is_holder && !is_admin {
                return Err(StoreError::Forbidden(
                    "only the ticket holder or controller may post a same-state update".into(),
                ));
            }
            Ok(TransitionAction::SameState { rerank: false })
        }
        (TicketState::New, TicketState::Ready) => {
            if !is_admin {
                return Err(StoreError::Forbidden(
                    "only controller or human may promote to ready".into(),
                ));
            }
            Ok(TransitionAction::Promote)
        }
        (TicketState::New, TicketState::Claimed | TicketState::Blocked | TicketState::Done) => {
            Err(StoreError::Conflict(format!(
                "ticket #{ticket_id} is new; promote to ready first"
            )))
        }
        (TicketState::Ready, TicketState::Claimed) => {
            check_withdrawal()?;
            Ok(TransitionAction::Claim {
                preserve_claimed_at: false,
                takeover: false,
            })
        }
        (TicketState::Blocked, TicketState::Claimed) => {
            if !is_holder && !is_assigned_to_caller {
                return Err(StoreError::Conflict(format!(
                    "ticket #{ticket_id} is held by {holder_desc}"
                )));
            }
            if !is_holder {
                check_withdrawal()?;
            }
            Ok(TransitionAction::Claim {
                preserve_claimed_at: is_holder,
                takeover: !is_holder,
            })
        }
        (TicketState::Done, TicketState::Claimed) => {
            if !is_assigned_to_caller {
                return Err(StoreError::Conflict(format!(
                    "ticket #{ticket_id} is done; controller must assign it first"
                )));
            }
            check_withdrawal()?;
            Ok(TransitionAction::Claim {
                preserve_claimed_at: false,
                takeover: false,
            })
        }
        (TicketState::Claimed, TicketState::Blocked) => {
            if !is_holder {
                return Err(StoreError::Forbidden(format!(
                    "ticket #{ticket_id} is held by {holder_desc}"
                )));
            }
            Ok(TransitionAction::HolderState)
        }
        (TicketState::Claimed | TicketState::Blocked, TicketState::Done) => {
            if !is_holder {
                return Err(StoreError::Forbidden(format!(
                    "ticket #{ticket_id} is held by {holder_desc}"
                )));
            }
            Ok(TransitionAction::Done)
        }
        (TicketState::Claimed | TicketState::Blocked, TicketState::Ready) => {
            if !is_holder {
                return Err(StoreError::Conflict(format!(
                    "ticket #{ticket_id} is held by {holder_desc}; holder must let go or use release-all"
                )));
            }
            Ok(TransitionAction::Release { from_done: false })
        }
        (TicketState::Done, TicketState::Ready) => {
            if !is_admin {
                return Err(StoreError::Forbidden(
                    "only controller or human may return a done ticket to ready".into(),
                ));
            }
            Ok(TransitionAction::Release { from_done: true })
        }
        (_, TicketState::Closed) => {
            if !is_admin {
                return Err(StoreError::Forbidden(
                    "only controller or human may close a ticket".into(),
                ));
            }
            if matches!(cur, TicketState::Claimed | TicketState::Blocked)
                && caller.role == TokenRole::Controller
                && !is_holder
            {
                let own_tower_holder = caller.tower_id.as_deref().is_some_and(|tid| {
                    let prefix = format!("{tid}/");
                    let ctrl = format!("controller:{tid}");
                    stored
                        .ticket
                        .holder
                        .as_deref()
                        .is_some_and(|h| h == ctrl || h.starts_with(&prefix))
                });
                if !own_tower_holder {
                    return Err(StoreError::Conflict(format!(
                        "ticket #{ticket_id} is held by {holder_desc}"
                    )));
                }
            }
            let open_children: Vec<i64> = tx
                .prepare(
                    "SELECT id FROM tickets WHERE parent = ?1 AND state <> 'closed' ORDER BY id ASC",
                )
                .map_err(internal)?
                .query_map(params![ticket_id], |r| r.get(0))
                .map_err(internal)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(internal)?;
            if !open_children.is_empty() {
                let list = open_children
                    .iter()
                    .map(|c| format!("#{c}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                return Err(StoreError::Conflict(format!(
                    "ticket #{ticket_id} has open tickets under it: {list}"
                )));
            }
            Ok(TransitionAction::Close(req.closed_as.expect("validated")))
        }
        _ => Err(StoreError::Conflict(format!(
            "cannot transition ticket #{ticket_id} from {} to {}",
            state_to_str(cur),
            state_to_str(next)
        ))),
    }
}

pub fn post_ticket_update(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    caller: &CallerScope,
    ticket_id: i64,
    req: PostTicketUpdateRequest,
) -> Result<PostTicketUpdateResponse, StoreError> {
    let text = req.text.trim().to_string();
    if text.chars().count() > MAX_BODY_LEN {
        return Err(StoreError::BadRequest(format!(
            "an update needs a text of at most {MAX_BODY_LEN} characters"
        )));
    }
    let branch = validate_optional_single_line(
        req.branch.as_deref(),
        MAX_BRANCH_LEN,
        &format!("branch must be one line of at most {MAX_BRANCH_LEN} characters"),
    )?;
    let pull = validate_optional_single_line(
        req.pull.as_deref(),
        MAX_PULL_LEN,
        &format!("the pull request must be one line of at most {MAX_PULL_LEN} characters"),
    )?;
    if req.state == TicketState::Closed && req.closed_as.is_none() {
        return Err(StoreError::BadRequest(
            "closed_as is required when closing a ticket".into(),
        ));
    }
    if req.state != TicketState::Closed && req.closed_as.is_some() {
        return Err(StoreError::BadRequest(
            "closed_as is only valid when closing a ticket".into(),
        ));
    }
    if let Some(r) = req.rank {
        if r < 1 {
            return Err(StoreError::BadRequest("rank must be >= 1".into()));
        }
        if req.state != TicketState::Ready {
            return Err(StoreError::BadRequest(
                "rank is only valid when state is ready".into(),
            ));
        }
    }

    let now = now_ms();
    let cfg = store.cfg();

    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let stored = require_ticket(&tx, ticket_id)?;
        check_place_access(caller, &stored.ticket.place_key)?;
        let action = plan_transition(&tx, caller, &stored, &req)?;
        if matches!(action, TransitionAction::ClaimNoOp) {
            let update = tx
                .query_row(
                    "SELECT id, ticket_id, state, kind, author, text, closed_as, at
                     FROM ticket_updates WHERE ticket_id = ?1 ORDER BY id DESC LIMIT 1",
                    params![ticket_id],
                    row_to_update,
                )
                .map_err(internal)?;
            return Ok(PostTicketUpdateResponse {
                ticket: stored.ticket,
                update,
            });
        }
        let allows_empty_text = matches!(
            action,
            TransitionAction::Promote
                | TransitionAction::Claim { .. }
                | TransitionAction::Close(_)
                | TransitionAction::SameState { rerank: true }
                | TransitionAction::Release { from_done: true }
        );
        if text.is_empty() && !allows_empty_text {
            return Err(StoreError::BadRequest(format!(
                "an update needs a text of 1 to {MAX_BODY_LEN} characters"
            )));
        }

        let update_kind = match action {
            TransitionAction::SameState { rerank: true } => TicketUpdateKind::Rerank,
            TransitionAction::SameState { rerank: false } => TicketUpdateKind::Note,
            TransitionAction::ClaimNoOp => unreachable!("handled before mutation"),
            TransitionAction::Promote => TicketUpdateKind::Promote,
            TransitionAction::Claim { takeover: true, .. } => TicketUpdateKind::Takeover,
            TransitionAction::Claim { takeover: false, .. } => TicketUpdateKind::Claim,
            TransitionAction::HolderState => TicketUpdateKind::Block,
            TransitionAction::Done => TicketUpdateKind::Done,
            TransitionAction::Release { from_done: true } => TicketUpdateKind::Return,
            TransitionAction::Release { from_done: false } => TicketUpdateKind::Release,
            TransitionAction::Close(_) => TicketUpdateKind::Close,
        };
        match action {
            TransitionAction::SameState { rerank } => {
                if rerank {
                    place_in_ready_queue(&tx, ticket_id, &stored.ticket.place_key, req.rank, now)?;
                }
                tx.execute(
                    "UPDATE tickets SET updated_at = ?1 WHERE id = ?2",
                    params![now, ticket_id],
                )
                .map_err(internal)?;
            }
            TransitionAction::ClaimNoOp => unreachable!("handled before mutation"),
            TransitionAction::Promote => {
                place_in_ready_queue(&tx, ticket_id, &stored.ticket.place_key, req.rank, now)?;
                tx.execute(
                    "UPDATE tickets SET updated_at = ?1 WHERE id = ?2",
                    params![now, ticket_id],
                )
                .map_err(internal)?;
            }
            TransitionAction::Claim {
                preserve_claimed_at,
                ..
            } => {
                let claimed_at = if preserve_claimed_at {
                    stored.ticket.claimed_at.unwrap_or(now)
                } else {
                    now
                };
                let (hkind, hfid, haid) = caller_holder_cols(caller);
                tx.execute(
                    "UPDATE tickets SET state = 'claimed', holder_kind = ?1, holding_flight_id = ?2,
                            holding_agent_id = ?3, assigned_flight_id = NULL,
                            claimed_at = ?4, updated_at = ?5
                     WHERE id = ?6",
                    params![hkind.as_str(), hfid, haid, claimed_at, now, ticket_id],
                )
                .map_err(internal)?;
            }
            TransitionAction::HolderState => {
                let (hkind, hfid, haid) = caller_holder_cols(caller);
                tx.execute(
                    "UPDATE tickets SET state = ?1, holder_kind = ?2, holding_flight_id = ?3,
                            holding_agent_id = ?4, updated_at = ?5
                     WHERE id = ?6",
                    params![
                        state_to_str(req.state),
                        hkind.as_str(),
                        hfid,
                        haid,
                        now,
                        ticket_id
                    ],
                )
                .map_err(internal)?;
            }
            TransitionAction::Done => {
                tx.execute(
                    "UPDATE tickets SET state = 'done', holder_kind = NULL, holding_flight_id = NULL,
                            holding_agent_id = NULL, assigned_flight_id = NULL, claimed_at = NULL,
                            updated_at = ?1
                     WHERE id = ?2",
                    params![now, ticket_id],
                )
                .map_err(internal)?;
            }
            TransitionAction::Release { .. } => {
                tx.execute(
                    "UPDATE tickets SET state = 'ready', holder_kind = NULL, holding_flight_id = NULL,
                            holding_agent_id = NULL, assigned_flight_id = NULL, claimed_at = NULL,
                            updated_at = ?1,
                            rank = COALESCE(rank, (SELECT COALESCE(MAX(rank), 0) + 1 FROM tickets WHERE place_key = ?2 AND state = 'ready'))
                     WHERE id = ?3",
                    params![now, stored.ticket.place_key, ticket_id],
                )
                .map_err(internal)?;
                if req.rank.is_some() {
                    place_in_ready_queue(&tx, ticket_id, &stored.ticket.place_key, req.rank, now)?;
                }
            }
            TransitionAction::Close(reason) => {
                tx.execute(
                    "UPDATE tickets SET state = 'closed', closed_as = ?1,
                            holder_kind = NULL, holding_flight_id = NULL, holding_agent_id = NULL,
                            assigned_flight_id = NULL, claimed_at = NULL, updated_at = ?2
                     WHERE id = ?3",
                    params![close_to_str(reason), now, ticket_id],
                )
                .map_err(internal)?;
            }
        }

        let update_state = (update_kind != TicketUpdateKind::Note).then_some(req.state);
        let update = insert_update_tx(
            &tx,
            NewUpdate {
                ticket_id,
                state: update_state,
                kind: update_kind,
                author: &caller.actor,
                text: &text,
                closed_as: req.closed_as,
                at: now,
            },
        )?;
        if let Some(b) = &branch {
            insert_link_tx(
                &tx,
                ticket_id,
                TicketLinkKind::Branch,
                b,
                &caller.actor,
                Some(update.id),
                now,
            )?;
        }
        if let Some(p) = &pull {
            insert_link_tx(
                &tx,
                ticket_id,
                TicketLinkKind::Pull,
                p,
                &caller.actor,
                Some(update.id),
                now,
            )?;
        }
        let ticket = require_ticket(&tx, ticket_id)?.ticket;
        let ev_tower = event_tower_for_place(&tx, caller, &ticket.place_key)?;
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::TicketUpdated,
            ev_tower,
            now,
            ServerEventData::TicketUpdated(TicketUpdatedEventData {
                ticket_id,
                state: ticket.state,
                update_id: update.id,
            }),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok(PostTicketUpdateResponse { ticket, update })
    })
}

pub fn release_all_tickets(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    caller: &CallerScope,
    req: ReleaseAllTicketsRequest,
) -> Result<Vec<Ticket>, StoreError> {
    if caller.role == TokenRole::Pilot {
        return Err(StoreError::Forbidden(
            "pilots cannot call release-all".into(),
        ));
    }
    let holder = validate_non_empty(&req.holder, "holder")?;
    let reason = validate_body(
        &req.reason,
        &format!("a release needs a reason of 1 to {MAX_BODY_LEN} characters"),
    )?;
    if let Some(tid) = &caller.tower_id {
        let prefix = format!("{tid}/");
        if !holder.starts_with(&prefix) {
            return Err(StoreError::Forbidden(
                "controllers may release only holders of their own tower".into(),
            ));
        }
    }
    let now = now_ms();
    let cfg = store.cfg();

    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let (released, events) = release_tickets_for_holder_tx(
            &tx,
            cfg,
            &holder,
            &caller.actor,
            &reason,
            caller.tower_id.as_deref(),
            now,
        )?;
        tx.commit().map_err(internal)?;
        for event in events {
            let _ = events_tx.send(event);
        }
        Ok(released)
    })
}

/// Releases all `claimed` and `blocked` tickets held by exact literal `holder` inside an existing
/// SQLite transaction, recording a `release_session_end` update and clearing `assigned_to` only
/// when it matches `holder`'s terminal suffix. `event_tower_id` sets the audience tower on emitted
/// `TicketUpdated` events (`None` falls back to the newest tower of each ticket's place) and does
/// not restrict which tickets are released; callers enforce authorization. Returns the updated
/// tickets and persisted events for broadcast after commit.
pub(crate) fn release_tickets_for_holder_tx(
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    holder: &str,
    author: &str,
    reason: &str,
    event_tower_id: Option<&str>,
    now: i64,
) -> Result<(Vec<Ticket>, Vec<ServerEvent>), StoreError> {
    let held: Vec<StoredTicket> = tx
        .prepare(&format!(
            "SELECT {TICKET_SELECT} {TICKET_FROM}
             WHERE t.state IN ('claimed', 'blocked')
             ORDER BY t.id ASC"
        ))
        .map_err(internal)?
        .query_map([], row_to_stored_ticket)
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)?
        .into_iter()
        .filter(|s| {
            s.ticket.holder.as_deref() == Some(holder)
                || s.holding_flight_id.as_ref().map(FlightId::as_str) == Some(holder)
        })
        .collect();
    release_stored_tickets_tx(tx, cfg, held, author, reason, event_tower_id, now)
}

pub(crate) fn release_stored_tickets_tx(
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    held: Vec<StoredTicket>,
    author: &str,
    reason: &str,
    event_tower_id: Option<&str>,
    now: i64,
) -> Result<(Vec<Ticket>, Vec<ServerEvent>), StoreError> {
    let mut released = Vec::with_capacity(held.len());
    let mut events = Vec::with_capacity(held.len());
    for stored in held {
        let tid = stored.ticket.id;
        let hfid = stored.holding_flight_id.as_ref().map(FlightId::as_str);
        tx.execute(
            "UPDATE tickets SET state = 'ready', holder_kind = NULL, holding_flight_id = NULL,
                    holding_agent_id = NULL,
                    assigned_flight_id = CASE WHEN assigned_flight_id = ?4 THEN NULL ELSE assigned_flight_id END,
                    claimed_at = NULL, updated_at = ?1,
                    rank = COALESCE(rank, (SELECT COALESCE(MAX(rank), 0) + 1 FROM tickets WHERE place_key = ?2 AND state = 'ready'))
             WHERE id = ?3",
            params![now, stored.ticket.place_key, tid, hfid],
        )
        .map_err(internal)?;
        let update = insert_update_tx(
            tx,
            NewUpdate {
                ticket_id: tid,
                state: Some(TicketState::Ready),
                kind: TicketUpdateKind::ReleaseSessionEnd,
                author,
                text: reason,
                closed_as: None,
                at: now,
            },
        )?;
        let updated = require_ticket(tx, tid)?.ticket;
        let ev_tower = event_tower_or_newest_for_place(tx, event_tower_id, &updated.place_key)?;
        let event = insert_event_tx(
            tx,
            cfg,
            EventType::TicketUpdated,
            ev_tower,
            now,
            ServerEventData::TicketUpdated(TicketUpdatedEventData {
                ticket_id: tid,
                state: TicketState::Ready,
                update_id: update.id,
            }),
        )?;
        released.push(updated);
        events.push(event);
    }
    Ok((released, events))
}
