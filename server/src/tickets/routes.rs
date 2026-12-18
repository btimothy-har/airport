use crate::auth::AuthUser;
use crate::contract::api_error;
use crate::deliveries::{CreateDeliveryRequest, DeliveryKind, WaitOutcome, create_delivery_op};
use crate::routes::{AppState, map_err};
use crate::tickets::contract::{
    AssignTicketRequest, AssignTicketResponse, CreateTicketRequest, LabelListResponse,
    PostTicketUpdateRequest, ReleaseAllTicketsRequest, ReleaseAllTicketsResponse,
    TicketListResponse, TicketMetadataUpdateRequest, TicketPlaceListResponse, TicketState,
    UpdateLabelColourRequest,
};
use crate::tickets::store::{self, ListTicketsFilter};
use axum::{
    Json, Router,
    extract::{
        FromRequest, FromRequestParts, Path, Query, RawQuery, Request, State,
        rejection::{JsonRejection, PathRejection, QueryRejection},
    },
    http::{StatusCode, request::Parts},
    response::{IntoResponse, Response},
    routing::{get, patch, post, put},
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::json;

struct ApiJson<T>(T);

impl<T, S> FromRequest<S> for ApiJson<T>
where
    T: DeserializeOwned,
    S: Send + Sync,
{
    type Rejection = Response;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        Json::<T>::from_request(req, state)
            .await
            .map(|Json(v)| Self(v))
            .map_err(|e: JsonRejection| {
                api_error(StatusCode::BAD_REQUEST, "bad_request", e.body_text())
            })
    }
}

struct ApiQuery<T>(T);

impl<T, S> FromRequestParts<S> for ApiQuery<T>
where
    T: DeserializeOwned + Send,
    S: Send + Sync,
{
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        Query::<T>::from_request_parts(parts, state)
            .await
            .map(|Query(v)| Self(v))
            .map_err(|e: QueryRejection| {
                api_error(StatusCode::BAD_REQUEST, "bad_request", e.body_text())
            })
    }
}

struct ApiPath<T>(T);

impl<T, S> FromRequestParts<S> for ApiPath<T>
where
    T: DeserializeOwned + Send,
    S: Send + Sync,
{
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        Path::<T>::from_request_parts(parts, state)
            .await
            .map(|Path(v)| Self(v))
            .map_err(|e: PathRejection| {
                api_error(StatusCode::BAD_REQUEST, "bad_request", e.body_text())
            })
    }
}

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

fn parse_state_param(s: &str) -> Result<TicketState, Response> {
    match s {
        "new" => Ok(TicketState::New),
        "ready" => Ok(TicketState::Ready),
        "claimed" => Ok(TicketState::Claimed),
        "blocked" => Ok(TicketState::Blocked),
        "done" => Ok(TicketState::Done),
        "closed" => Ok(TicketState::Closed),
        _ => Err(api_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!("invalid state '{s}'"),
        )),
    }
}

fn pct_decode(s: &str) -> Result<String, Response> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).map_err(|_| {
                    api_error(
                        StatusCode::BAD_REQUEST,
                        "bad_request",
                        "invalid query encoding",
                    )
                })?;
                let val = u8::from_str_radix(hex, 16).map_err(|_| {
                    api_error(
                        StatusCode::BAD_REQUEST,
                        "bad_request",
                        "invalid query encoding",
                    )
                })?;
                out.push(val);
                i += 3;
            }
            b'%' => {
                return Err(api_error(
                    StatusCode::BAD_REQUEST,
                    "bad_request",
                    "invalid query encoding",
                ));
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| {
        api_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "invalid UTF-8 in query",
        )
    })
}

fn parse_list_query(raw: Option<&str>) -> Result<ListTicketsFilter, Response> {
    let mut filter = ListTicketsFilter::default();
    let Some(qs) = raw else { return Ok(filter) };
    for part in qs.split('&').filter(|p| !p.is_empty()) {
        let (rk, rv) = part.split_once('=').unwrap_or((part, ""));
        let k = pct_decode(rk)?;
        let v = pct_decode(rv)?;
        match k.as_str() {
            "place" => {
                let s = v.trim();
                if !s.is_empty() {
                    filter.places.push(s.to_string());
                }
            }
            "tower_id" => filter.tower_id = Some(v),
            "state" => filter.states.push(parse_state_param(v.trim())?),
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
    RawQuery(raw): RawQuery,
) -> Response {
    let caller = match store::resolve_caller(&state.store, &auth.identity) {
        Ok(c) => c,
        Err(e) => return map_err(e),
    };
    let filter = match parse_list_query(raw.as_deref()) {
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
    let caller = match store::resolve_caller(&state.store, &auth.identity) {
        Ok(c) => c,
        Err(e) => return map_err(e),
    };
    match store::get_ticket(&state.store, &caller, ticket_id) {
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

async fn assign_ticket(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiPath(ticket_id): ApiPath<i64>,
    ApiQuery(q): ApiQuery<AssignQuery>,
    ApiJson(req): ApiJson<AssignTicketRequest>,
) -> Response {
    let caller = match store::resolve_caller(&state.store, &auth.identity) {
        Ok(c) => c,
        Err(e) => return map_err(e),
    };
    let wait = q.wait.unwrap_or(false);
    let rec = match store::record_assignment(
        &state.store,
        &state.events_tx,
        &caller,
        ticket_id,
        req,
        wait,
    ) {
        Ok(r) => r,
        Err(e) => return map_err(e),
    };
    if !rec.recorded {
        return (
            StatusCode::OK,
            Json(AssignTicketResponse {
                recorded: false,
                ticket: rec.ticket,
                delivery_id: None,
                delivery_outcome: None,
            }),
        )
            .into_response();
    }

    let Some(tower_id) = rec.delivery_tower_id else {
        return (
            StatusCode::OK,
            Json(AssignTicketResponse {
                recorded: true,
                ticket: rec.ticket,
                delivery_id: None,
                delivery_outcome: None,
            }),
        )
            .into_response();
    };

    let deliv_req = CreateDeliveryRequest {
        tower_id,
        terminal_key: rec.terminal_key.clone(),
        kind: DeliveryKind::Assignment,
        sender: caller.actor.clone(),
        payload: json!({
            "ticket_id": ticket_id,
            "sent_back": rec.sent_back,
            "text": rec.text,
        }),
        ttl_ms: None,
        expect_report: Some(true),
    };
    let deliv_resp = match create_delivery_op(&state, Some(&auth.token_id), deliv_req, wait).await {
        Ok(r) => r,
        Err(resp) => {
            let _ = store::rollback_assignment(
                &state.store,
                &state.events_tx,
                &caller,
                ticket_id,
                &rec.terminal_key,
            );
            return resp;
        }
    };

    if wait
        && matches!(
            deliv_resp.outcome,
            Some(WaitOutcome::Withdrawn | WaitOutcome::Failed)
        )
    {
        let rolled = match store::rollback_assignment(
            &state.store,
            &state.events_tx,
            &caller,
            ticket_id,
            &rec.terminal_key,
        ) {
            Ok(t) => t,
            Err(e) => return map_err(e),
        };
        return (
            StatusCode::OK,
            Json(AssignTicketResponse {
                recorded: false,
                ticket: rolled,
                delivery_id: Some(deliv_resp.delivery.id),
                delivery_outcome: deliv_resp.outcome,
            }),
        )
            .into_response();
    }

    let latest_ticket = store::get_ticket(&state.store, &caller, ticket_id)
        .map(|v| v.ticket)
        .unwrap_or(rec.ticket);
    (
        StatusCode::OK,
        Json(AssignTicketResponse {
            recorded: true,
            ticket: latest_ticket,
            delivery_id: Some(deliv_resp.delivery.id),
            delivery_outcome: deliv_resp.outcome,
        }),
    )
        .into_response()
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
