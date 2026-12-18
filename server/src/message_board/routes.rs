use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::message_board::contract::{
    CreateMessageBoardTopicRequest, MessageBoardAuthorKind, MessageBoardTopicListResponse,
    PostMessageBoardMessageRequest,
};
use crate::message_board::store::{self, PostActor};
use crate::routes::{AppState, map_err};
use crate::workspace::routes::{ApiJson, ApiPath, ApiQuery};
use axum::{
    Json, Router,
    extract::{FromRequestParts, State},
    http::{StatusCode, request::Parts},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/towers/{tower_id}/message-board/topics",
            get(list_topics).post(create_topic),
        )
        .route("/api/v1/message-board/topics/{topic_id}", get(get_topic))
        .route(
            "/api/v1/message-board/topics/{topic_id}/posts",
            post(create_post),
        )
        .route(
            "/api/v1/message-board/topics/{topic_id}/subscribe",
            post(subscribe_topic).delete(unsubscribe_topic),
        )
}

#[derive(Deserialize)]
struct ListTopicsQuery {
    ticket_id: Option<i64>,
}

fn forbidden(msg: &str) -> Response {
    api_error(StatusCode::FORBIDDEN, "forbidden", msg)
}

/// Runs before `ApiPath`/`ApiJson` so unauthenticated (`401`) and forbidden (`403`)
/// write callers (including humans) are rejected before path or body parsing.
struct BoardWriter {
    kind: MessageBoardAuthorKind,
    author: String,
    tower_id: String,
    token_id: String,
    terminal_key: Option<String>,
}

impl FromRequestParts<AppState> for BoardWriter {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Response> {
        let auth = AuthUser::from_request_parts(parts, state).await?;
        match auth.identity.role {
            TokenRole::Human => Err(forbidden("humans may read the message board but not write")),
            TokenRole::Controller => {
                let tower_id = auth
                    .identity
                    .tower_id
                    .ok_or_else(|| forbidden("controller token missing tower_id"))?;
                Ok(Self {
                    kind: MessageBoardAuthorKind::Controller,
                    author: "controller".into(),
                    tower_id,
                    token_id: auth.token_id,
                    terminal_key: auth.identity.terminal_key,
                })
            }
            TokenRole::Pilot => {
                let tower_id = auth
                    .identity
                    .tower_id
                    .ok_or_else(|| forbidden("pilot token missing tower_id"))?;
                let flight_id = auth
                    .identity
                    .flight_id
                    .ok_or_else(|| forbidden("pilot token missing flight_id"))?;
                Ok(Self {
                    kind: MessageBoardAuthorKind::Pilot,
                    author: flight_id,
                    tower_id,
                    token_id: auth.token_id,
                    terminal_key: auth.identity.terminal_key,
                })
            }
        }
    }
}

fn read_tower_scope(auth: &AuthUser) -> Result<Option<&str>, Response> {
    match auth.identity.role {
        TokenRole::Human => Ok(None),
        TokenRole::Controller | TokenRole::Pilot => auth
            .identity
            .tower_id
            .as_deref()
            .map(Some)
            .ok_or_else(|| forbidden("token missing tower_id")),
    }
}

async fn list_topics(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiPath(tower_id): ApiPath<String>,
    query: Result<ApiQuery<ListTopicsQuery>, Response>,
) -> Response {
    let scope = match read_tower_scope(&auth) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    if let Some(expected) = scope
        && expected != tower_id
    {
        return forbidden("token does not belong to this tower");
    }
    let ApiQuery(query) = match query {
        Ok(q) => q,
        Err(resp) => return resp,
    };
    match store::list_topics(&state.store, &tower_id, query.ticket_id) {
        Ok(topics) => (
            StatusCode::OK,
            Json(MessageBoardTopicListResponse { topics }),
        )
            .into_response(),
        Err(err) => map_err(err),
    }
}

async fn create_topic(
    State(state): State<AppState>,
    caller: BoardWriter,
    ApiPath(tower_id): ApiPath<String>,
    body: Result<ApiJson<CreateMessageBoardTopicRequest>, Response>,
) -> Response {
    if caller.tower_id != tower_id {
        return forbidden("token does not belong to this tower");
    }
    let ApiJson(req) = match body {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match store::create_topic(
        &state.store,
        &state.events_tx,
        &tower_id,
        PostActor {
            kind: caller.kind,
            author: caller.author,
            token_id: &caller.token_id,
        },
        req,
    ) {
        Ok(view) => (StatusCode::CREATED, Json(view)).into_response(),
        Err(err) => map_err(err),
    }
}

async fn get_topic(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiPath(topic_id): ApiPath<i64>,
) -> Response {
    let scope = match read_tower_scope(&auth) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    match store::get_topic(&state.store, topic_id, scope) {
        Ok(view) => (StatusCode::OK, Json(view)).into_response(),
        Err(err) => map_err(err),
    }
}

async fn create_post(
    State(state): State<AppState>,
    caller: BoardWriter,
    ApiPath(topic_id): ApiPath<i64>,
    body: Result<ApiJson<PostMessageBoardMessageRequest>, Response>,
) -> Response {
    if let Err(err) = store::require_topic_in_tower(&state.store, topic_id, &caller.tower_id) {
        return map_err(err);
    }
    let ApiJson(req) = match body {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match store::create_post(
        &state.store,
        &state.events_tx,
        topic_id,
        &caller.tower_id,
        PostActor {
            kind: caller.kind,
            author: caller.author,
            token_id: &caller.token_id,
        },
        req,
    ) {
        Ok(post) => (StatusCode::CREATED, Json(post)).into_response(),
        Err(err) => map_err(err),
    }
}

async fn subscribe_topic(
    State(state): State<AppState>,
    caller: BoardWriter,
    ApiPath(topic_id): ApiPath<i64>,
) -> Response {
    let Some(terminal_key) = caller.terminal_key.as_deref() else {
        return forbidden("token missing terminal_key");
    };
    match store::subscribe(
        &state.store,
        topic_id,
        &caller.tower_id,
        &caller.author,
        terminal_key,
    ) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => map_err(err),
    }
}

async fn unsubscribe_topic(
    State(state): State<AppState>,
    caller: BoardWriter,
    ApiPath(topic_id): ApiPath<i64>,
) -> Response {
    match store::unsubscribe(&state.store, topic_id, &caller.tower_id, &caller.author) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => map_err(err),
    }
}
