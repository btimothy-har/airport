use crate::auth::AuthUser;
use crate::contract::api_error;
use crate::deliveries::{CreateDeliveryRequest, DeliveryKind, WaitOutcome, create_delivery_op};
use crate::extract::{ApiJson, ApiPath, ApiQuery};
use crate::routes::{AppState, map_err};
use crate::tickets::contract::{
    AssignTicketRequest, AssignTicketResponse, CreateTicketRequest, LabelListResponse,
    PostTicketUpdateRequest, ReleaseAllTicketsRequest, ReleaseAllTicketsResponse,
    TicketListResponse, TicketMetadataUpdateRequest, TicketPlaceListResponse,
    UpdateLabelColourRequest,
};
use crate::tickets::metadata::AssignmentRollback;
use crate::tickets::store::{self, CallerScope, ListTicketsFilter};
use crate::tickets::text::str_to_state;
use axum::{
    Json, Router,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, patch, post, put},
};
use serde::Deserialize;
use serde_json::json;
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/tickets", get(list_tickets).post(create_ticket))
        .route("/api/v1/tickets/release-all", post(release_all_tickets))
        .route("/api/v1/tickets/places", get(list_ticket_places))
        .route("/api/v1/tickets/{ticket_id}", get(get_ticket))
        .route(
            "/api/v1/tickets/{ticket_id}/updates",
            post(post_ticket_update),
        )
        .route(
            "/api/v1/tickets/{ticket_id}/metadata",
            patch(update_ticket_metadata),
        )
        .route(
            "/api/v1/tickets/{ticket_id}/assignment",
            put(assign_ticket).delete(withdraw_ticket_assignment),
        )
        .route("/api/v1/labels", get(list_labels))
        .route("/api/v1/labels/{name}", patch(update_label_colour))
}

fn parse_list_query(pairs: Vec<(String, String)>) -> Result<ListTicketsFilter, Response> {
    let mut filter = ListTicketsFilter::default();
    for (k, v) in pairs {
        match k.as_str() {
            "place" => {
                if !v.trim().is_empty() {
                    filter.places.push(v);
                }
            }
            "tower_id" => filter.tower_id = Some(v),
            "state" => {
                let st = str_to_state(v.trim()).map_err(|_| {
                    api_error(
                        StatusCode::BAD_REQUEST,
                        "bad_request",
                        format!("invalid state '{}'", v.trim()),
                    )
                })?;
                filter.states.push(st);
            }
            "open" => match v.trim() {
                "true" | "1" => filter.open = Some(true),
                "false" | "0" => filter.open = Some(false),
                _ => {
                    return Err(api_error(
                        StatusCode::BAD_REQUEST,
                        "bad_request",
                        "open must be true or false",
                    ));
                }
            },
            "holder" => filter.holder = Some(v),
            "assigned_to" => filter.assigned_to = Some(v),
            "label" => filter.label = Some(v),
            _ => {}
        }
    }
    Ok(filter)
}

async fn list_tickets(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiQuery(pairs): ApiQuery<Vec<(String, String)>>,
) -> Response {
    let caller = match store::resolve_caller(&state.store, &auth.identity) {
        Ok(c) => c,
        Err(e) => return map_err(e),
    };
    let filter = match parse_list_query(pairs) {
        Ok(f) => f,
        Err(resp) => return resp,
    };
    match store::list_tickets(&state.store, &caller, filter) {
        Ok(tickets) => (StatusCode::OK, Json(TicketListResponse { tickets })).into_response(),
        Err(e) => map_err(e),
    }
}

async fn create_ticket(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiJson(req): ApiJson<CreateTicketRequest>,
) -> Response {
    let caller = match store::resolve_caller(&state.store, &auth.identity) {
        Ok(c) => c,
        Err(e) => return map_err(e),
    };
    match store::create_ticket(&state.store, &state.events_tx, &caller, req) {
        Ok(ticket) => (StatusCode::CREATED, Json(ticket)).into_response(),
        Err(e) => map_err(e),
    }
}

#[derive(Deserialize)]
struct PlacesQuery {
    filed_by: Option<String>,
}

async fn list_ticket_places(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiQuery(q): ApiQuery<PlacesQuery>,
) -> Response {
    let caller = match store::resolve_caller(&state.store, &auth.identity) {
        Ok(c) => c,
        Err(e) => return map_err(e),
    };
    match store::list_ticket_places(&state.store, &caller, q.filed_by) {
        Ok(places) => (StatusCode::OK, Json(TicketPlaceListResponse { places })).into_response(),
        Err(e) => map_err(e),
    }
}

async fn get_ticket(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiPath(ticket_id): ApiPath<i64>,
) -> Response {
    if let Err(e) = store::resolve_caller(&state.store, &auth.identity) {
        return map_err(e);
    }
    match store::get_ticket(&state.store, ticket_id) {
        Ok(view) => (StatusCode::OK, Json(view)).into_response(),
        Err(e) => map_err(e),
    }
}

async fn post_ticket_update(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiPath(ticket_id): ApiPath<i64>,
    ApiJson(req): ApiJson<PostTicketUpdateRequest>,
) -> Response {
    let caller = match store::resolve_caller(&state.store, &auth.identity) {
        Ok(c) => c,
        Err(e) => return map_err(e),
    };
    match store::post_ticket_update(&state.store, &state.events_tx, &caller, ticket_id, req) {
        Ok(resp) => (StatusCode::CREATED, Json(resp)).into_response(),
        Err(e) => map_err(e),
    }
}

async fn release_all_tickets(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiJson(req): ApiJson<ReleaseAllTicketsRequest>,
) -> Response {
    let caller = match store::resolve_caller(&state.store, &auth.identity) {
        Ok(c) => c,
        Err(e) => return map_err(e),
    };
    match store::release_all_tickets(&state.store, &state.events_tx, &caller, req) {
        Ok(tickets) => {
            (StatusCode::OK, Json(ReleaseAllTicketsResponse { tickets })).into_response()
        }
        Err(e) => map_err(e),
    }
}

async fn update_ticket_metadata(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiPath(ticket_id): ApiPath<i64>,
    ApiJson(req): ApiJson<TicketMetadataUpdateRequest>,
) -> Response {
    let caller = match store::resolve_caller(&state.store, &auth.identity) {
        Ok(c) => c,
        Err(e) => return map_err(e),
    };
    match store::update_ticket_metadata(&state.store, &state.events_tx, &caller, ticket_id, req) {
        Ok(view) => (StatusCode::OK, Json(view)).into_response(),
        Err(e) => map_err(e),
    }
}

#[derive(Deserialize)]
struct AssignQuery {
    wait: Option<bool>,
}

pub(crate) async fn assign_ticket_op(
    state: &AppState,
    auth: &AuthUser,
    ticket_id: i64,
    req: AssignTicketRequest,
    wait: bool,
) -> Result<AssignTicketResponse, Response> {
    let caller = store::resolve_caller(&state.store, &auth.identity).map_err(map_err)?;
    let rec = store::record_assignment(
        &state.store,
        &state.events_tx,
        &caller,
        ticket_id,
        req,
        wait,
    )
    .map_err(map_err)?;
    if !rec.recorded {
        return Ok(AssignTicketResponse {
            recorded: false,
            sent_back: false,
            ticket: rec.ticket,
            delivery_id: None,
            delivery_outcome: None,
        });
    }

    let Some(tower_id) = rec.delivery_tower_id else {
        return Ok(AssignTicketResponse {
            recorded: true,
            sent_back: rec.sent_back,
            ticket: rec.ticket,
            delivery_id: None,
            delivery_outcome: None,
        });
    };

    let (recipient_agent_id, sender_kind, sender_agent_id) = state
        .store
        .with_conn(|conn| {
            use crate::agents::identities::store::controller_agent_id_conn;
            use rusqlite::OptionalExtension;
            let recipient: Option<String> = conn
                .query_row(
                    "SELECT a.id
                     FROM agents a
                     JOIN agent_state s ON s.agent_id = a.id
                     JOIN flights f ON f.id = a.flight_id
                     JOIN flight_state fs ON fs.flight_id = f.id
                     WHERE a.tower_id = ?1 AND a.kind = 'pilot' AND fs.status = 'open' AND s.terminal = ?2",
                    rusqlite::params![&tower_id, &rec.terminal_key],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| crate::store::StoreError::Internal(e.to_string()))?;
            let recipient = recipient.ok_or_else(|| {
                crate::store::StoreError::NotFound(format!(
                    "pilot agent for terminal '{}' not found in tower '{tower_id}'",
                    rec.terminal_key
                ))
            })?;
            let (sk, sa) = if auth.identity.role == crate::auth::TokenRole::Human {
                (airport_protocol::DeliverySenderKind::Human, None)
            } else {
                let ctrl = controller_agent_id_conn(conn, &tower_id)?.ok_or_else(|| {
                    crate::store::StoreError::NotFound(format!(
                        "controller agent not found for tower '{tower_id}'"
                    ))
                })?;
                (airport_protocol::DeliverySenderKind::Controller, Some(ctrl))
            };
            Ok((airport_protocol::AgentId::new(recipient), sk, sa))
        })
        .map_err(map_err)?;

    let deliv_req = CreateDeliveryRequest {
        tower_id,
        recipient_agent_id,
        kind: DeliveryKind::Assignment,
        sender_kind,
        sender_agent_id,
        payload: json!({
            "ticket_id": ticket_id,
            "sent_back": rec.sent_back,
            "text": rec.text,
        }),
        ttl_ms: None,
        expect_report: Some(true),
    };
    struct RollbackAssignmentOnDrop<'a> {
        state: &'a AppState,
        caller: &'a CallerScope,
        ticket_id: i64,
        rb: AssignmentRollback,
        armed: bool,
    }

    impl Drop for RollbackAssignmentOnDrop<'_> {
        fn drop(&mut self) {
            if self.armed {
                let _ = store::rollback_assignment(
                    &self.state.store,
                    &self.state.events_tx,
                    self.caller,
                    self.ticket_id,
                    &self.rb,
                );
            }
        }
    }

    let mut rb_guard = rec.rollback.map(|rb| RollbackAssignmentOnDrop {
        state,
        caller: &caller,
        ticket_id,
        rb,
        armed: true,
    });

    let deliv_resp = create_delivery_op(state, deliv_req, wait).await?;

    if wait
        && matches!(
            deliv_resp.outcome,
            Some(WaitOutcome::Withdrawn | WaitOutcome::Failed)
        )
    {
        let rolled = if let Some(mut g) = rb_guard.take() {
            g.armed = false;
            store::rollback_assignment(&state.store, &state.events_tx, &caller, ticket_id, &g.rb)
                .map_err(map_err)?
        } else {
            rec.ticket
        };
        return Ok(AssignTicketResponse {
            recorded: false,
            sent_back: false,
            ticket: rolled,
            delivery_id: Some(deliv_resp.delivery.id),
            delivery_outcome: deliv_resp.outcome,
        });
    }

    if let Some(g) = rb_guard.as_mut() {
        g.armed = false;
    }
    let latest_ticket = store::get_ticket(&state.store, ticket_id)
        .map(|v| v.ticket)
        .unwrap_or(rec.ticket);
    Ok(AssignTicketResponse {
        recorded: true,
        sent_back: rec.sent_back,
        ticket: latest_ticket,
        delivery_id: Some(deliv_resp.delivery.id),
        delivery_outcome: deliv_resp.outcome,
    })
}

async fn assign_ticket(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiPath(ticket_id): ApiPath<i64>,
    ApiQuery(q): ApiQuery<AssignQuery>,
    ApiJson(req): ApiJson<AssignTicketRequest>,
) -> Response {
    match assign_ticket_op(&state, &auth, ticket_id, req, q.wait.unwrap_or(false)).await {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(resp) => resp,
    }
}

async fn withdraw_ticket_assignment(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiPath(ticket_id): ApiPath<i64>,
) -> Response {
    let caller = match store::resolve_caller(&state.store, &auth.identity) {
        Ok(c) => c,
        Err(e) => return map_err(e),
    };
    match store::withdraw_assignment(&state.store, &state.events_tx, &caller, ticket_id) {
        Ok(ticket) => (StatusCode::OK, Json(ticket)).into_response(),
        Err(e) => map_err(e),
    }
}

#[derive(Deserialize)]
struct ListLabelsQuery {
    place: Option<String>,
}

async fn list_labels(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiQuery(q): ApiQuery<ListLabelsQuery>,
) -> Response {
    let caller = match store::resolve_caller(&state.store, &auth.identity) {
        Ok(c) => c,
        Err(e) => return map_err(e),
    };
    match store::list_labels(&state.store, &caller, q.place) {
        Ok(labels) => (StatusCode::OK, Json(LabelListResponse { labels })).into_response(),
        Err(e) => map_err(e),
    }
}

async fn update_label_colour(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiPath(name): ApiPath<String>,
    ApiJson(req): ApiJson<UpdateLabelColourRequest>,
) -> Response {
    let caller = match store::resolve_caller(&state.store, &auth.identity) {
        Ok(c) => c,
        Err(e) => return map_err(e),
    };
    match store::update_label_colour(&state.store, &caller, &name, req.colour) {
        Ok(label) => (StatusCode::OK, Json(label)).into_response(),
        Err(e) => map_err(e),
    }
}
