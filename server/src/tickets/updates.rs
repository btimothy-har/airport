use crate::auth::TokenRole;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::store::{Store, StoreError, insert_event_tx, internal, now_ms};
use crate::tickets::contract::{
    CloseReason, PostTicketUpdateRequest, PostTicketUpdateResponse, ReleaseAllTicketsRequest,
    Ticket, TicketState, TicketUpdatedEventData,
};
use crate::tickets::store::{
    CallerScope, NewUpdate, StoredTicket, TICKET_COLS, check_place_access, event_tower_for_place,
    holder_belongs_to_other_tower, insert_update_tx, require_ticket, row_to_stored_ticket,
};
use crate::tickets::text::{
    MAX_BODY_LEN, MAX_BRANCH_LEN, MAX_PULL_LEN, close_to_str, state_to_str, validate_body,
    validate_non_empty, validate_optional_single_line,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use tokio::sync::broadcast;

fn is_withdrawn(conn: &Connection, ticket_id: i64, terminal_key: &str) -> Result<bool, StoreError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM ticket_withdrawals WHERE ticket_id = ?1 AND terminal_key = ?2",
            params![ticket_id, terminal_key],
            |r| r.get(0),
        )
        .optional()
        .map_err(internal)?;
    Ok(found.is_some())
}

pub(crate) const ARCHIVED_HOLDER_FLIGHT: &str = "archived";

fn is_exact_holder(caller: &CallerScope, stored: &StoredTicket) -> bool {
    stored.holder_flight.as_deref() != Some(ARCHIVED_HOLDER_FLIGHT)
        && stored.ticket.holder.as_deref() == Some(caller.actor.as_str())
}

fn same_holder_or_flight(caller: &CallerScope, stored: &StoredTicket) -> bool {
    is_exact_holder(caller, stored)
        || matches!(
            (&caller.flight_key, &stored.holder_flight),
            (Some(cf), Some(hf)) if cf == hf
        )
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
    SameState { rerank: bool },
    Promote,
    Claim { preserve_claimed_at: bool },
    HolderState,
    Release,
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
    let is_holder_or_flight = same_holder_or_flight(caller, stored);
    let is_exact_holder = is_exact_holder(caller, stored);
    let is_assigned_to_caller = caller.terminal_key.is_some()
        && stored.ticket.assigned_to.as_deref() == caller.terminal_key.as_deref();
    let holder_desc = stored.ticket.holder.as_deref().unwrap_or("another session");

    let check_withdrawal = || -> Result<(), StoreError> {
        if caller.role == TokenRole::Pilot
            && let Some(tk) = &caller.terminal_key
            && is_withdrawn(tx, ticket_id, tk)?
        {
            return Err(StoreError::Forbidden(
                "assignment was withdrawn for this terminal".into(),
            ));
        }
        Ok(())
    };
    if matches!(
        cur,
        TicketState::Claimed | TicketState::Blocked | TicketState::Done
    ) && holder_belongs_to_other_tower(caller, stored)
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
            if is_exact_holder || (is_admin && !is_holder_or_flight) {
                Ok(TransitionAction::SameState { rerank: false })
            } else if is_holder_or_flight || is_assigned_to_caller {
                check_withdrawal()?;
                Ok(TransitionAction::Claim {
                    preserve_claimed_at: false,
                })
            } else {
                Err(StoreError::Conflict(format!(
                    "ticket #{ticket_id} is held by {holder_desc}"
                )))
            }
        }
        (TicketState::Blocked, TicketState::Blocked) | (TicketState::Done, TicketState::Done) => {
            if !is_holder_or_flight && !is_admin {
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
            })
        }
        (TicketState::Blocked, TicketState::Claimed) => {
            if !is_holder_or_flight && !is_assigned_to_caller {
                return Err(StoreError::Conflict(format!(
                    "ticket #{ticket_id} is held by {holder_desc}"
                )));
            }
            if !is_exact_holder {
                check_withdrawal()?;
            }
            Ok(TransitionAction::Claim {
                preserve_claimed_at: is_exact_holder,
            })
        }
        (TicketState::Done, TicketState::Claimed) => {
            if !is_holder_or_flight && !is_assigned_to_caller {
                return Err(StoreError::Conflict(format!(
                    "ticket #{ticket_id} was reported done by {holder_desc}"
                )));
            }
            check_withdrawal()?;
            Ok(TransitionAction::Claim {
                preserve_claimed_at: false,
            })
        }
        (TicketState::Claimed, TicketState::Blocked)
        | (TicketState::Claimed | TicketState::Blocked, TicketState::Done) => {
            if !is_holder_or_flight {
                return Err(StoreError::Forbidden(format!(
                    "ticket #{ticket_id} is held by {holder_desc}"
                )));
            }
            if !is_exact_holder {
                check_withdrawal()?;
            }
            Ok(TransitionAction::HolderState)
        }
        (TicketState::Claimed | TicketState::Blocked | TicketState::Done, TicketState::Ready) => {
            if !is_holder_or_flight {
                return Err(StoreError::Conflict(format!(
                    "ticket #{ticket_id} is held by {holder_desc}; holder must let go or use release-all"
                )));
            }
            Ok(TransitionAction::Release)
        }
        (_, TicketState::Closed) => {
            if !is_admin {
                return Err(StoreError::Forbidden(
                    "only controller or human may close a ticket".into(),
                ));
            }
            if matches!(cur, TicketState::Claimed | TicketState::Blocked) && !is_holder_or_flight {
                return Err(StoreError::Conflict(format!(
                    "ticket #{ticket_id} is held by {holder_desc}"
                )));
            }
            // Cross-tower held tickets are already refused above.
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
    let text = validate_body(
        &req.text,
        &format!("an update needs a text of 1 to {MAX_BODY_LEN} characters"),
    )?;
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

        match action {
            TransitionAction::SameState { rerank } => {
                if rerank {
                    place_in_ready_queue(&tx, ticket_id, &stored.ticket.place_key, req.rank, now)?;
                }
                tx.execute(
                    "UPDATE tickets SET branch = COALESCE(?1, branch), pull = COALESCE(?2, pull), updated_at = ?3 WHERE id = ?4",
                    params![branch, pull, now, ticket_id],
                )
                .map_err(internal)?;
            }
            TransitionAction::Promote => {
                place_in_ready_queue(&tx, ticket_id, &stored.ticket.place_key, req.rank, now)?;
                tx.execute(
                    "UPDATE tickets SET branch = COALESCE(?1, branch), pull = COALESCE(?2, pull), updated_at = ?3 WHERE id = ?4",
                    params![branch, pull, now, ticket_id],
                )
                .map_err(internal)?;
            }
            TransitionAction::Claim {
                preserve_claimed_at,
            } => {
                let claimed_at = if preserve_claimed_at {
                    stored.ticket.claimed_at.unwrap_or(now)
                } else {
                    now
                };
                tx.execute(
                    "UPDATE tickets SET state = 'claimed', holder = ?1, holder_flight = ?2, assigned_to = NULL,
                            claimed_at = ?3, branch = COALESCE(?4, branch), pull = COALESCE(?5, pull), updated_at = ?6
                     WHERE id = ?7",
                    params![
                        caller.actor,
                        caller.flight_key,
                        claimed_at,
                        branch,
                        pull,
                        now,
                        ticket_id
                    ],
                )
                .map_err(internal)?;
            }
            TransitionAction::HolderState => {
                tx.execute(
                    "UPDATE tickets SET state = ?1, holder = ?2, holder_flight = ?3,
                            branch = COALESCE(?4, branch), pull = COALESCE(?5, pull), updated_at = ?6
                     WHERE id = ?7",
                    params![
                        state_to_str(req.state),
                        caller.actor,
                        caller.flight_key,
                        branch,
                        pull,
                        now,
                        ticket_id
                    ],
                )
                .map_err(internal)?;
            }
            TransitionAction::Release => {
                tx.execute(
                    "UPDATE tickets SET state = 'ready', holder = NULL, holder_flight = NULL,
                            assigned_to = NULL, claimed_at = NULL,
                            branch = COALESCE(?1, branch), pull = COALESCE(?2, pull), updated_at = ?3,
                            rank = COALESCE(rank, (SELECT COALESCE(MAX(rank), 0) + 1 FROM tickets WHERE place_key = ?4 AND state = 'ready'))
                     WHERE id = ?5",
                    params![branch, pull, now, stored.ticket.place_key, ticket_id],
                )
                .map_err(internal)?;
                if req.rank.is_some() {
                    place_in_ready_queue(&tx, ticket_id, &stored.ticket.place_key, req.rank, now)?;
                }
            }
            TransitionAction::Close(reason) => {
                tx.execute(
                    "UPDATE tickets SET state = 'closed', closed_as = ?1, assigned_to = NULL,
                            branch = COALESCE(?2, branch), pull = COALESCE(?3, pull), updated_at = ?4
                     WHERE id = ?5",
                    params![close_to_str(reason), branch, pull, now, ticket_id],
                )
                .map_err(internal)?;
            }
        }

        let update = insert_update_tx(
            &tx,
            NewUpdate {
                ticket_id,
                state: req.state,
                author: &caller.actor,
                text: &text,
                branch: branch.as_deref(),
                pull: pull.as_deref(),
                closed_as: req.closed_as,
                at: now,
            },
        )?;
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
        let held = tx
            .prepare(&format!(
                "SELECT {TICKET_COLS} FROM tickets
                 WHERE holder = ?1 AND state IN ('claimed', 'blocked')
                 ORDER BY id ASC"
            ))
            .map_err(internal)?
            .query_map(params![holder], row_to_stored_ticket)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;

        let holder_terminal = holder.rsplit_once('@').map(|(_, tk)| tk);
        let mut released = Vec::with_capacity(held.len());
        let mut events = Vec::with_capacity(held.len());
        for stored in held {
            let tid = stored.ticket.id;
            tx.execute(
                "UPDATE tickets SET state = 'ready', holder = NULL, holder_flight = NULL,
                        assigned_to = CASE WHEN assigned_to = ?4 THEN NULL ELSE assigned_to END,
                        claimed_at = NULL, updated_at = ?1,
                        rank = COALESCE(rank, (SELECT COALESCE(MAX(rank), 0) + 1 FROM tickets WHERE place_key = ?2 AND state = 'ready'))
                 WHERE id = ?3",
                params![now, stored.ticket.place_key, tid, holder_terminal],
            )
            .map_err(internal)?;
            let update = insert_update_tx(
                &tx,
                NewUpdate {
                    ticket_id: tid,
                    state: TicketState::Ready,
                    author: &caller.actor,
                    text: &reason,
                    branch: stored.ticket.branch.as_deref(),
                    pull: None,
                    closed_as: None,
                    at: now,
                },
            )?;
            let updated = require_ticket(&tx, tid)?.ticket;
            let ev_tower = event_tower_for_place(&tx, caller, &updated.place_key)?;
            let event = insert_event_tx(
                &tx,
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
        tx.commit().map_err(internal)?;
        for event in events {
            let _ = events_tx.send(event);
        }
        Ok(released)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::StoreConfig;
    use crate::tickets::contract::AssignTicketRequest;
    use crate::tickets::metadata::{record_assignment, withdraw_assignment};
    use crate::tickets::store::get_ticket;
    use std::{
        fs,
        path::PathBuf,
        sync::atomic::{AtomicU64, Ordering},
    };

    static SEQ: AtomicU64 = AtomicU64::new(0);
    const HOLDER: &str = "west/fern@seat1";

    enum ErrKind {
        Conflict,
        Forbidden,
    }

    struct TempStore {
        dir: PathBuf,
        store: Store,
        events_tx: broadcast::Sender<ServerEvent>,
    }

    impl TempStore {
        fn new(label: &str) -> Self {
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "airport-ticket-updates-{label}-{}-{n}",
                std::process::id()
            ));
            fs::create_dir_all(&dir).expect("create temp dir");
            let store = Store::open(&dir.join("airport.db"), &dir, StoreConfig::default())
                .expect("open store");
            store
                .with_conn(|c| {
                    c.execute(
                        "INSERT INTO towers (id, place_key, place_path, created_at)
                     VALUES ('west', 'repo-west', '/sample/main', 100)",
                        [],
                    )
                    .map(|_| ())
                    .map_err(internal)
                })
                .expect("seed tower");
            let (events_tx, _) = broadcast::channel(16);
            Self {
                dir,
                store,
                events_tx,
            }
        }

        fn seed(
            &self,
            id: i64,
            state: &str,
            holder: Option<&str>,
            flight: Option<&str>,
            closed_as: Option<&str>,
            parent: Option<i64>,
        ) {
            self.store
                .with_conn(|c| {
                    c.execute(
                    "INSERT INTO tickets (id, place_key, place_label, title, body, state, filed_by,
                        holder, holder_flight, closed_as, parent, created_at, updated_at)
                     VALUES (?1, 'repo-west', 'West', 'Ticket', 'Body', ?2, 'controller:west',
                        ?3, ?4, ?5, ?6, 100, 200)",
                    params![id, state, holder, flight, closed_as, parent],
                ).map(|_| ()).map_err(internal)
                })
                .expect("seed ticket");
        }

        fn archived_done(&self, id: i64) {
            self.seed(
                id,
                "done",
                Some(HOLDER),
                Some(ARCHIVED_HOLDER_FLIGHT),
                None,
                None,
            );
        }

        fn update(
            &self,
            caller: &CallerScope,
            id: i64,
            state: TicketState,
            closed_as: Option<CloseReason>,
        ) -> Result<PostTicketUpdateResponse, StoreError> {
            post_ticket_update(
                &self.store,
                &self.events_tx,
                caller,
                id,
                PostTicketUpdateRequest {
                    state,
                    text: "update".into(),
                    rank: None,
                    branch: None,
                    pull: None,
                    closed_as,
                },
            )
        }
    }

    impl Drop for TempStore {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn caller(role: TokenRole, actor: &str, flight_key: Option<&str>, term: &str) -> CallerScope {
        CallerScope {
            role,
            actor: actor.into(),
            tower_id: Some("west".into()),
            place_key: Some("repo-west".into()),
            flight_key: flight_key.map(Into::into),
            terminal_key: Some(term.into()),
        }
    }

    fn pilot_west_fern() -> CallerScope {
        caller(TokenRole::Pilot, HOLDER, Some("west\0fern"), "seat1")
    }

    fn controller_west() -> CallerScope {
        caller(TokenRole::Controller, "controller:west", None, "tower")
    }

    fn assert_err<T>(case: &str, res: Result<T, StoreError>, expected: ErrKind) {
        match (expected, res) {
            (ErrKind::Conflict, Err(StoreError::Conflict(_)))
            | (ErrKind::Forbidden, Err(StoreError::Forbidden(_))) => {}
            (_, Ok(_)) => panic!("{case}: expected error, got Ok"),
            (_, Err(err)) => panic!("{case}: unexpected error {err:?}"),
        }
    }

    #[test]
    fn archived_done_holder_denies_authority_to_matching_pilot_while_keeping_holder_text() {
        let env = TempStore::new("archived-deny");
        env.archived_done(9);
        let pilot = pilot_west_fern();

        let view = get_ticket(&env.store, 9).expect("read ticket");
        assert_eq!(view.ticket.holder.as_deref(), Some(HOLDER));

        for (label, state, expected) in [
            ("done->ready", TicketState::Ready, ErrKind::Conflict),
            ("done->claimed", TicketState::Claimed, ErrKind::Conflict),
            (
                "same-state done note",
                TicketState::Done,
                ErrKind::Forbidden,
            ),
        ] {
            assert_err(label, env.update(&pilot, 9, state, None), expected);
        }
    }

    #[test]
    fn controller_can_assign_or_close_archived_done_ticket_under_normal_rules() {
        let env = TempStore::new("archived-controller");
        env.archived_done(9);
        env.archived_done(10);
        env.seed(11, "ready", None, None, None, Some(10));
        let (controller, pilot) = (controller_west(), pilot_west_fern());
        crate::auth::store::mint_token(
            &env.store,
            crate::auth::contract::MintTokenRequest {
                role: TokenRole::Pilot,
                tower_id: Some("west".into()),
                flight_id: Some("fern".into()),
                terminal_key: Some("seat1".into()),
            },
        )
        .expect("register pilot terminal");

        let assigned = record_assignment(
            &env.store,
            &env.events_tx,
            &controller,
            9,
            AssignTicketRequest {
                terminal_key: "seat1".into(),
                sent_back: None,
                text: Some("recheck".into()),
                seen_holder: Some(HOLDER.into()),
            },
            false,
        )
        .expect("assign archived done ticket");
        assert!(assigned.recorded);

        let claimed = env
            .update(&pilot, 9, TicketState::Claimed, None)
            .expect("claim");
        assert_eq!(claimed.ticket.state, TicketState::Claimed);
        assert!(env.update(&pilot, 9, TicketState::Claimed, None).is_ok());

        assert_err(
            "close parent with open child",
            env.update(
                &controller,
                10,
                TicketState::Closed,
                Some(CloseReason::Completed),
            ),
            ErrKind::Conflict,
        );
        env.update(
            &controller,
            11,
            TicketState::Closed,
            Some(CloseReason::Dropped),
        )
        .expect("close child");
        let closed = env
            .update(
                &controller,
                10,
                TicketState::Closed,
                Some(CloseReason::Completed),
            )
            .expect("close archived done parent");
        assert_eq!(closed.ticket.state, TicketState::Closed);
    }

    #[test]
    fn native_exact_holder_keeps_authority_and_archived_closed_stays_immutable() {
        let env = TempStore::new("native-vs-archived");
        env.seed(1, "done", Some(HOLDER), Some("west\0fern"), None, None);
        env.seed(2, "done", Some("controller:west"), None, None, None);
        env.seed(
            3,
            "closed",
            Some(HOLDER),
            Some(ARCHIVED_HOLDER_FLIGHT),
            Some("merged"),
            None,
        );
        let (pilot, controller) = (pilot_west_fern(), controller_west());

        assert!(env.update(&pilot, 1, TicketState::Done, None).is_ok());
        assert!(env.update(&pilot, 1, TicketState::Ready, None).is_ok());
        assert!(env.update(&controller, 2, TicketState::Ready, None).is_ok());

        let closed_view = get_ticket(&env.store, 3).expect("read closed ticket");
        assert_eq!(closed_view.ticket.holder.as_deref(), Some(HOLDER));
        assert_err(
            "reopen archived closed",
            env.update(&controller, 3, TicketState::Ready, None),
            ErrKind::Conflict,
        );
    }

    #[test]
    fn controller_can_assign_withdraw_and_close_archived_done_ticket_from_absent_tower() {
        let env = TempStore::new("archived-absent-tower");
        env.seed(
            20,
            "done",
            Some("old/fern@seat9"),
            Some(ARCHIVED_HOLDER_FLIGHT),
            None,
            None,
        );
        env.seed(
            21,
            "done",
            Some("controller:old"),
            Some(ARCHIVED_HOLDER_FLIGHT),
            None,
            None,
        );
        let controller = controller_west();
        crate::auth::store::mint_token(
            &env.store,
            crate::auth::contract::MintTokenRequest {
                role: TokenRole::Pilot,
                tower_id: Some("west".into()),
                flight_id: Some("fern".into()),
                terminal_key: Some("seat1".into()),
            },
        )
        .expect("register pilot terminal");

        let assigned = record_assignment(
            &env.store,
            &env.events_tx,
            &controller,
            20,
            AssignTicketRequest {
                terminal_key: "seat1".into(),
                sent_back: None,
                text: Some("take over".into()),
                seen_holder: Some("old/fern@seat9".into()),
            },
            false,
        )
        .expect("assign archived done ticket from absent tower");
        assert!(assigned.recorded);
        assert_eq!(assigned.ticket.assigned_to.as_deref(), Some("seat1"));

        let withdrawn = withdraw_assignment(&env.store, &env.events_tx, &controller, 20)
            .expect("withdraw archived done ticket from absent tower");
        assert_eq!(withdrawn.assigned_to, None);

        for id in [20, 21] {
            let closed = env
                .update(
                    &controller,
                    id,
                    TicketState::Closed,
                    Some(CloseReason::Completed),
                )
                .expect("close archived done ticket from absent tower");
            assert_eq!(closed.ticket.state, TicketState::Closed);
        }
    }

    #[test]
    fn other_tower_guard_still_blocks_non_archived_tickets() {
        let env = TempStore::new("other-tower-ordinary");
        env.seed(
            30,
            "done",
            Some("old/fern@seat9"),
            Some("old\0fern"),
            None,
            None,
        );
        env.seed(31, "done", Some("controller:old"), None, None, None);
        let controller = controller_west();
        crate::auth::store::mint_token(
            &env.store,
            crate::auth::contract::MintTokenRequest {
                role: TokenRole::Pilot,
                tower_id: Some("west".into()),
                flight_id: Some("fern".into()),
                terminal_key: Some("seat1".into()),
            },
        )
        .expect("register pilot terminal");

        for (id, holder) in [(30, "old/fern@seat9"), (31, "controller:old")] {
            assert_err(
                "assign other-tower ticket",
                record_assignment(
                    &env.store,
                    &env.events_tx,
                    &controller,
                    id,
                    AssignTicketRequest {
                        terminal_key: "seat1".into(),
                        sent_back: None,
                        text: None,
                        seen_holder: Some(holder.into()),
                    },
                    false,
                ),
                ErrKind::Forbidden,
            );
            assert_err(
                "withdraw other-tower ticket",
                withdraw_assignment(&env.store, &env.events_tx, &controller, id),
                ErrKind::Forbidden,
            );
            assert_err(
                "close other-tower ticket",
                env.update(
                    &controller,
                    id,
                    TicketState::Closed,
                    Some(CloseReason::Completed),
                ),
                ErrKind::Forbidden,
            );
        }
    }
}
