use crate::agents::require_tower_access;
use crate::agents::sessions::store as sessions_store;
use crate::agents::towers::inbox_store;
use crate::agents::towers::store::{self, ClaimOutcome};
use crate::agents::towers::{
    CreateTowerRequest, FolderClaimConflictResponse, FolderClaimListResponse, MarkInboxReadRequest,
    TowerViewListResponse, UpdateControllerStateRequest, UpdateTowerRequest,
};
use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::routes::{AppState, map_err};
use airport_machine::host::ProcessEnv;
use airport_machine::transcripts::{omp_sessions_folder, session_files};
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
        .route("/api/v1/folder-claims", get(list_folder_claims))
        .route("/api/v1/towers", get(list_towers).post(create_tower))
        .route(
            "/api/v1/towers/{tower_id}",
            get(get_tower).patch(update_tower),
        )
        .route("/api/v1/towers/{tower_id}/end", post(end_tower))
        .route(
            "/api/v1/towers/{tower_id}/claim",
            post(claim_folder).delete(release_folder_claim),
        )
        .route(
            "/api/v1/towers/{tower_id}/controller",
            get(get_controller_state).patch(update_controller_state),
        )
        .route("/api/v1/towers/{tower_id}/inbox", get(get_controller_inbox))
        .route(
            "/api/v1/towers/{tower_id}/inbox/read",
            post(mark_inbox_read),
        )
        .route("/api/v1/towers/{tower_id}/status", get(get_tower_status))
        .route(
            "/api/v1/towers/{tower_id}/scrub-context",
            get(get_scrub_context),
        )
}

#[derive(Deserialize)]
pub struct ControllerInboxQuery {
    #[serde(default)]
    include_status: Option<bool>,
}

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ListTowersQuery {
    place_key: Option<String>,
    workspace_id: Option<String>,
}

pub async fn list_towers(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<ListTowersQuery>,
) -> Response {
    match state
        .store
        .list_towers(query.place_key.as_deref(), query.workspace_id.as_deref())
    {
        Ok(mut towers) => {
            if auth.identity.role != TokenRole::Human {
                let own = auth.identity.tower_id.as_deref();
                towers.retain(|t| Some(t.id.as_str()) == own);
            }
            match sessions_store::attach_tower_presence(&state.store, towers) {
                Ok(views) => (
                    StatusCode::OK,
                    Json(TowerViewListResponse { towers: views }),
                )
                    .into_response(),
                Err(e) => map_err(e),
            }
        }
        Err(e) => map_err(e),
    }
}

pub async fn create_tower(
    State(state): State<AppState>,
    auth: AuthUser,
    payload: Result<Json<CreateTowerRequest>, JsonRejection>,
) -> Response {
    if auth.identity.role != TokenRole::Human {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "only human tokens can create towers",
        );
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match state.store.create_tower(req, &state.events_tx) {
        Ok(tower) => match sessions_store::attach_single_tower_presence(&state.store, tower) {
            Ok(view) => (StatusCode::CREATED, Json(view)).into_response(),
            Err(e) => map_err(e),
        },
        Err(e) => map_err(e),
    }
}

pub async fn get_tower(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
) -> Response {
    match state.store.get_tower(&tower_id) {
        Ok(Some(tower)) => {
            if let Err(resp) = require_tower_access(&auth, &tower_id, true) {
                return resp;
            }
            match sessions_store::attach_single_tower_presence(&state.store, tower) {
                Ok(view) => (StatusCode::OK, Json(view)).into_response(),
                Err(e) => map_err(e),
            }
        }
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("tower '{tower_id}' not found"),
        ),
        Err(e) => map_err(e),
    }
}

pub async fn update_tower(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<UpdateTowerRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    if req.reports_enabled.is_some() && auth.identity.role != TokenRole::Human {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "only human tokens can change reports_enabled",
        );
    }
    if req.workspace_id.is_some() && auth.identity.role != TokenRole::Human {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "only human tokens can change workspace_id",
        );
    }
    match store::update_tower(&state.store, &tower_id, req) {
        Ok(tower) => match sessions_store::attach_single_tower_presence(&state.store, tower) {
            Ok(view) => (StatusCode::OK, Json(view)).into_response(),
            Err(e) => map_err(e),
        },
        Err(e) => map_err(e),
    }
}

pub async fn end_tower(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
) -> Response {
    if auth.identity.role != TokenRole::Human {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "only human tokens can end towers",
        );
    }
    let guard = state.machine.open_tower_lock().lock_owned().await;
    match super::end_store::end_tower(&state.store, &state.events_tx, &tower_id) {
        Ok(mut res) => {
            for (token_id, token_file) in res.revoked_tokens {
                state.connections.close_token(&token_id);
                if let Some(path) = token_file {
                    let _ = std::fs::remove_file(path);
                }
            }
            drop(guard);
            if let Some((repo, path)) = res.ended_checkout {
                let live_keep = res.controller_terminal.as_deref().and_then(|ctrl| {
                    match crate::machine::live::read_live_terminals(&state) {
                        Ok(live)
                            if crate::machine::live::controller_terminal(&live, &tower_id, ctrl)
                                .is_some_and(|t| t.state == airport_machine::TerminalState::Live) =>
                        {
                            Some(format!(
                                "Its working copy stays at {path}: the controller's terminal ({ctrl}) is still live"
                            ))
                        }
                        Err(_) if state.machine.herdr_socket.is_some() => Some(format!(
                            "Its working copy stays at {path}: cannot reach Herdr core to check whether the controller's terminal ({ctrl}) is still live"
                        )),
                        _ => None,
                    }
                });
                if let Some(keep_line) = live_keep {
                    res.response.checkout_line = Some(keep_line);
                } else {
                    let state_for_task = state.clone();
                    let tid = tower_id.clone();
                    // Finish saving the checkout even if the caller disconnects after the DB commit.
                    let removed = tokio::spawn(async move {
                        crate::machine::controller_checkout::remove_checkout(
                            &state_for_task,
                            &tid,
                            repo,
                            path.into(),
                        )
                        .await
                    })
                    .await
                    .unwrap_or_else(|e| {
                        airport_machine::copies::RemoveResult {
                            line: format!("Its working copy could not be removed: {e}"),
                            kept: true,
                            patch_path: None,
                        }
                    });
                    if !removed.kept
                        && let Ok(updated) = super::checkout_store::clear_controller_checkout_path(
                            &state.store,
                            &tower_id,
                        )
                    {
                        res.response.tower = updated;
                    }
                    res.response.checkout_line = Some(removed.line);
                    res.response.patch_path = removed.patch_path.map(|p| p.display().to_string());
                }
            }
            (StatusCode::OK, Json(res.response)).into_response()
        }
        Err(e) => map_err(e),
    }
}

pub async fn get_controller_state(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    match inbox_store::get_controller_state(&state.store, &tower_id) {
        Ok(cs) => (StatusCode::OK, Json(cs)).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn update_controller_state(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<UpdateControllerStateRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match inbox_store::update_controller_state(&state.store, &tower_id, req) {
        Ok(cs) => {
            state.inbox_notifier.notify_tower(&tower_id);
            (StatusCode::OK, Json(cs)).into_response()
        }
        Err(e) => map_err(e),
    }
}

pub async fn get_controller_inbox(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    Query(query): Query<ControllerInboxQuery>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let include_status = query.include_status.unwrap_or(false);
    match store::get_controller_inbox(
        &state.store,
        &tower_id,
        state.clock,
        &state.herdr,
        include_status,
    ) {
        Ok(inbox) => (StatusCode::OK, Json(inbox)).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn get_tower_status(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, true) {
        return resp;
    }
    let not_pilot = auth.identity.role != TokenRole::Pilot;
    let pilot_flight_id = (auth.identity.role == TokenRole::Pilot)
        .then_some(auth.identity.flight_id.as_ref())
        .flatten();
    let mut status = match store::get_tower_status(
        &state.store,
        &tower_id,
        state.clock,
        &state.herdr,
        not_pilot,
        pilot_flight_id,
    ) {
        Ok(s) => s,
        Err(e) => return map_err(e),
    };
    if not_pilot {
        let omp_ids: Vec<String> = status
            .flights
            .iter()
            .filter_map(|f| f.omp_session_id.as_deref().filter(|s| !s.is_empty()))
            .map(ToOwned::to_owned)
            .collect();
        if !omp_ids.is_empty()
            && let Ok(files) = tokio::task::spawn_blocking(move || {
                let refs: Vec<&str> = omp_ids.iter().map(String::as_str).collect();
                omp_sessions_folder(&ProcessEnv, None)
                    .map(|root| session_files(&root, &refs))
                    .unwrap_or_default()
            })
            .await
        {
            for flight in &mut status.flights {
                flight.session_file = flight
                    .omp_session_id
                    .as_deref()
                    .and_then(|id| files.get(id))
                    .map(|p| p.to_string_lossy().into_owned());
            }
        }
    }
    (StatusCode::OK, Json(status)).into_response()
}

pub async fn mark_inbox_read(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<MarkInboxReadRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match inbox_store::mark_inbox_read(&state.store, &tower_id, state.clock, &state.herdr, req) {
        Ok(counts) => {
            state.inbox_notifier.notify_tower(&tower_id);
            (StatusCode::OK, Json(counts)).into_response()
        }
        Err(e) => map_err(e),
    }
}

pub async fn get_scrub_context(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, true) {
        return resp;
    }
    match store::get_scrub_context(&state.store, &tower_id) {
        Ok(ctx) => (StatusCode::OK, Json(ctx)).into_response(),
        Err(e) => map_err(e),
    }
}

#[derive(Deserialize)]
pub struct FolderClaimsQuery {
    place_key: Option<String>,
}

#[derive(Deserialize)]
pub struct ReleaseClaimQuery {
    expected_token_id: Option<String>,
}

pub async fn list_folder_claims(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<FolderClaimsQuery>,
) -> Response {
    if auth.identity.role != TokenRole::Human {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "only human tokens can list folder claims",
        );
    }
    match store::list_folder_claims(&state.store, query.place_key.as_deref()) {
        Ok(claims) => (StatusCode::OK, Json(FolderClaimListResponse { claims })).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn claim_folder(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
) -> Response {
    if auth.identity.role != TokenRole::Controller {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "only a controller token can claim a folder",
        );
    }
    if auth.identity.tower_id.as_deref() != Some(tower_id.as_str()) {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "cannot claim a folder for another tower",
        );
    }
    match store::claim_folder(&state.store, &tower_id, &auth.token_id) {
        Ok(ClaimOutcome::Claimed(claim)) => (StatusCode::OK, Json(claim)).into_response(),
        Ok(ClaimOutcome::Held(claim)) => (
            StatusCode::CONFLICT,
            Json(FolderClaimConflictResponse {
                error: "folder_claimed".into(),
                message: match claim.workspace_id.as_deref() {
                    Some(ws) => format!(
                        "folder '{}' is already held by tower '{}' (workspace {})",
                        claim.place_key, claim.tower_id, ws
                    ),
                    None => format!(
                        "folder '{}' is already held by tower '{}'",
                        claim.place_key, claim.tower_id
                    ),
                },
                claim,
            }),
        )
            .into_response(),
        Ok(ClaimOutcome::TokenRevoked) => api_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "invalid bearer token",
        ),
        Err(e) => map_err(e),
    }
}

pub async fn release_folder_claim(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    Query(query): Query<ReleaseClaimQuery>,
) -> Response {
    let expected = match auth.identity.role {
        TokenRole::Human => query.expected_token_id.as_deref(),
        TokenRole::Controller => {
            if auth.identity.tower_id.as_deref() != Some(tower_id.as_str()) {
                return api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot release a folder claim for another tower",
                );
            }
            Some(auth.token_id.as_str())
        }
        TokenRole::Pilot => {
            return api_error(
                StatusCode::FORBIDDEN,
                "forbidden",
                "pilots cannot release folder claims",
            );
        }
    };
    match store::release_folder_claim(&state.store, &tower_id, expected) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => map_err(e),
    }
}
