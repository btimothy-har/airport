use crate::auth::AuthUser;
use crate::contract::{api_error, not_implemented};
use crate::routes::{AppState, map_err};
use crate::tickets::contract::{
    CreateTicketRequest, PostTicketUpdateRequest, ReleaseAllTicketsRequest,
    ReleaseAllTicketsResponse, TicketListResponse, TicketPlaceListResponse, TicketState,
};
use crate::tickets::store::{self, ListTicketsFilter};
use axum::{
    Json, Router,
    extract::{
        FromRequest, FromRequestParts, Path, Query, Request, State,
        rejection::{JsonRejection, PathRejection, QueryRejection},
    },
    http::{StatusCode, request::Parts},
    response::{IntoResponse, Response},
    routing::{get, patch, post, put},
};
use serde::{Deserialize, de::DeserializeOwned};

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
            patch(not_implemented),
        )
        .route(
            "/api/v1/tickets/{ticket_id}/assignment",
            put(not_implemented).delete(not_implemented),
        )
        .route("/api/v1/labels", get(not_implemented))
        .route("/api/v1/labels/{name}", patch(not_implemented))
}

#[derive(Deserialize)]
struct ListTicketsQuery {
    place: Option<String>,
    tower_id: Option<String>,
    state: Option<TicketState>,
    holder: Option<String>,
    assigned_to: Option<String>,
    label: Option<String>,
}

async fn list_tickets(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiQuery(q): ApiQuery<ListTicketsQuery>,
) -> Response {
    let caller = match store::resolve_caller(&state.store, &auth.identity) {
        Ok(c) => c,
        Err(e) => return map_err(e),
    };
    let filter = ListTicketsFilter {
        place: q.place,
        tower_id: q.tower_id,
        state: q.state,
        holder: q.holder,
        assigned_to: q.assigned_to,
        label: q.label,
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
