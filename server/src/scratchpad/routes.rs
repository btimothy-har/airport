use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::routes::{AppState, map_store_error};
use crate::scratchpad::contract::{
    CreateScratchpadEntryRequest, StrikeScratchpadEntryRequest, TakeUpScratchpadRequest,
};
use crate::scratchpad::store::{self, DEFAULT_LIMIT, FindQuery, MAX_GET};
use axum::{
    Json, Router,
    extract::{
        Path, Query, State,
        rejection::{JsonRejection, QueryRejection},
    },
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/towers/{tower_id}/scratchpad",
            get(list_scratchpad).post(create_scratchpad_entry),
        )
        .route(
            "/api/v1/towers/{tower_id}/scratchpad/{entry_id}/strike",
            post(strike_scratchpad_entry),
        )
        .route(
            "/api/v1/towers/{tower_id}/scratchpad/take-up",
            post(take_up_scratchpad),
        )
}

fn require_tower_controller(auth: &AuthUser, tower_id: &str) -> Result<(), Response> {
    if auth.identity.role == TokenRole::Controller
        && auth.identity.tower_id.as_deref() == Some(tower_id)
    {
        Ok(())
    } else {
        Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "only this tower's controller may access its scratchpad",
        ))
    }
}

fn parse_ids(raw: &str) -> Result<Vec<i64>, Response> {
    let parts: Vec<&str> = raw.split(',').map(str::trim).collect();
    if raw.trim().is_empty() || parts.len() > MAX_GET {
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!("get takes 1 to {MAX_GET} entries"),
        ));
    }
    let mut ids = Vec::with_capacity(parts.len());
    for part in parts {
        let id = part.parse::<i64>().map_err(|_| {
            api_error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                format!("invalid entry id '{part}'"),
            )
        })?;
        if id < 1 {
            return Err(api_error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                "entry id must be a positive integer",
            ));
        }
        ids.push(id);
    }
    Ok(ids)
}

#[derive(Debug, Deserialize)]
struct ListScratchpadQuery {
    text: Option<String>,
    standing_rule: Option<bool>,
    struck: Option<bool>,
    all: Option<bool>,
    limit: Option<i64>,
    ids: Option<String>,
}

async fn list_scratchpad(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    query: Result<Query<ListScratchpadQuery>, QueryRejection>,
) -> Response {
    if let Err(resp) = require_tower_controller(&auth, &tower_id) {
        return resp;
    }
    let Query(q) = match query {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };

    if q.ids.is_some() && q.all == Some(true) {
        return api_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "cannot combine ids and all",
        );
    }

    let result = if let Some(raw_ids) = q.ids.as_deref() {
        let ids = match parse_ids(raw_ids) {
            Ok(v) => v,
            Err(resp) => return resp,
        };
        store::get_entries(&state.store, &tower_id, &ids)
    } else if q.all == Some(true) {
        store::all_entries(&state.store, &tower_id)
    } else {
        store::find_entries(
            &state.store,
            &tower_id,
            FindQuery {
                text: q.text.as_deref(),
                standing_rule: q.standing_rule.unwrap_or(false),
                struck: q.struck.unwrap_or(false),
                limit: q.limit.unwrap_or(DEFAULT_LIMIT),
            },
        )
    };

    match result {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(e) => map_store_error(e),
    }
}

async fn create_scratchpad_entry(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<CreateScratchpadEntryRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_controller(&auth, &tower_id) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match store::create_entry(&state.store, &state.events_tx, &tower_id, req) {
        Ok(entry) => (StatusCode::CREATED, Json(entry)).into_response(),
        Err(e) => map_store_error(e),
    }
}

async fn strike_scratchpad_entry(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((tower_id, raw_entry_id)): Path<(String, String)>,
    payload: Result<Json<StrikeScratchpadEntryRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_controller(&auth, &tower_id) {
        return resp;
    }
    let entry_id = match raw_entry_id.parse::<i64>() {
        Ok(v) => v,
        Err(_) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                format!("invalid entry id '{raw_entry_id}'"),
            );
        }
    };
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match store::strike_entry(
        &state.store,
        &state.events_tx,
        &tower_id,
        entry_id,
        &req.reason,
    ) {
        Ok(Some(entry)) => (StatusCode::OK, Json(entry)).into_response(),
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("no entry S{entry_id}"),
        ),
        Err(e) => map_store_error(e),
    }
}

async fn take_up_scratchpad(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<TakeUpScratchpadRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_controller(&auth, &tower_id) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match store::take_up(
        &state.store,
        &state.events_tx,
        &tower_id,
        &req.from_tower_id,
    ) {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(e) => map_store_error(e),
    }
}
