use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::message_board::contract::{
    CreateMessageBoardTopicRequest, MessageBoardAuthorKind, MessageBoardTopicListResponse,
    PostMessageBoardMessageRequest,
};
use crate::message_board::store::{self, PostActor};
use crate::routes::{AppState, map_err};
use axum::{
    Json, Router,
    extract::{Path, Query, State, rejection::JsonRejection},
    http::StatusCode,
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

fn require_tower_read(auth: &AuthUser, tower_id: &str) -> Result<(), Response> {
    match auth.identity.role {
        TokenRole::Human => Ok(()),
        TokenRole::Controller | TokenRole::Pilot => {
            if auth.identity.tower_id.as_deref() == Some(tower_id) {
                Ok(())
            } else {
                Err(forbidden("token does not belong to this tower"))
            }
        }
    }
}

fn require_agent_actor(
    auth: &AuthUser,
) -> Result<(MessageBoardAuthorKind, String, String), Response> {
    match auth.identity.role {
        TokenRole::Human => Err(forbidden("humans may read the message board but not write")),
        TokenRole::Controller => {
            let tower_id = auth
                .identity
                .tower_id
                .clone()
                .ok_or_else(|| forbidden("controller token missing tower_id"))?;
            Ok((
                MessageBoardAuthorKind::Controller,
                "controller".into(),
                tower_id,
            ))
        }
        TokenRole::Pilot => {
            let tower_id = auth
                .identity
                .tower_id
                .clone()
                .ok_or_else(|| forbidden("pilot token missing tower_id"))?;
            let flight_id = auth
                .identity
                .flight_id
                .clone()
                .ok_or_else(|| forbidden("pilot token missing flight_id"))?;
            Ok((MessageBoardAuthorKind::Pilot, flight_id, tower_id))
        }
    }
}

async fn list_topics(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    Query(query): Query<ListTopicsQuery>,
) -> Response {
    if let Err(resp) = require_tower_read(&auth, &tower_id) {
        return resp;
    }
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
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<CreateMessageBoardTopicRequest>, JsonRejection>,
) -> Response {
    let (author_kind, author, actor_tower) = match require_agent_actor(&auth) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if actor_tower != tower_id {
        return forbidden("token does not belong to this tower");
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match store::create_topic(
        &state.store,
        &state.events_tx,
        &tower_id,
        PostActor {
            kind: author_kind,
            name: author,
            token_id: &auth.token_id,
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
    Path(topic_id): Path<i64>,
) -> Response {
    let expected_tower = match auth.identity.role {
        TokenRole::Human => None,
        TokenRole::Controller | TokenRole::Pilot => match auth.identity.tower_id.as_deref() {
            Some(tid) => Some(tid),
            None => return forbidden("token missing tower_id"),
        },
    };
    match store::get_topic(&state.store, topic_id, expected_tower) {
        Ok(view) => (StatusCode::OK, Json(view)).into_response(),
        Err(err) => map_err(err),
    }
}

async fn create_post(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(topic_id): Path<i64>,
    payload: Result<Json<PostMessageBoardMessageRequest>, JsonRejection>,
) -> Response {
    let (author_kind, author, actor_tower) = match require_agent_actor(&auth) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match store::create_post(
        &state.store,
        &state.events_tx,
        topic_id,
        Some(&actor_tower),
        PostActor {
            kind: author_kind,
            name: author,
            token_id: &auth.token_id,
        },
        req,
    ) {
        Ok(post) => (StatusCode::CREATED, Json(post)).into_response(),
        Err(err) => map_err(err),
    }
}

async fn subscribe_topic(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(topic_id): Path<i64>,
) -> Response {
    let (_author_kind, subscriber, actor_tower) = match require_agent_actor(&auth) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(terminal_key) = auth.identity.terminal_key.as_deref() else {
        return forbidden("token missing terminal_key");
    };
    match store::subscribe(
        &state.store,
        topic_id,
        Some(&actor_tower),
        &subscriber,
        terminal_key,
    ) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => map_err(err),
    }
}

async fn unsubscribe_topic(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(topic_id): Path<i64>,
) -> Response {
    let (_author_kind, subscriber, actor_tower) = match require_agent_actor(&auth) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match store::unsubscribe(&state.store, topic_id, Some(&actor_tower), &subscriber) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => map_err(err),
    }
}
