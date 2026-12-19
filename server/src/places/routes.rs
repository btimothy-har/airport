use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::extract::ApiQuery;
use crate::places::contract::{
    PatchPlaceSettingsRequest, PlaceSettingsListResponse, PutPlaceSettingsRequest,
    ResolvePlaceSettingsResponse,
};
use crate::places::store::{self, normalize_abs_folder};
use crate::routes::{AppState, map_err};
use axum::{
    Json, Router,
    extract::{State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Deserialize;

#[derive(Deserialize)]
pub struct FolderQuery {
    pub folder: String,
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/places",
            get(list_places)
                .put(put_place)
                .patch(patch_place)
                .delete(delete_place),
        )
        .route("/api/v1/places/resolve", get(resolve_place))
}

fn require_human(auth: &AuthUser, action: &str) -> Result<(), Response> {
    if auth.identity.role == TokenRole::Human {
        return Ok(());
    }
    Err(api_error(
        StatusCode::FORBIDDEN,
        "forbidden",
        format!("only human tokens can {action}"),
    ))
}

pub async fn list_places(State(state): State<AppState>, auth: AuthUser) -> Response {
    if let Err(resp) = require_human(&auth, "list place settings") {
        return resp;
    }
    match store::list_places(&state.store) {
        Ok(places) => (StatusCode::OK, Json(PlaceSettingsListResponse { places })).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn resolve_place(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiQuery(query): ApiQuery<FolderQuery>,
) -> Response {
    match auth.identity.role {
        TokenRole::Human => {}
        TokenRole::Pilot => {
            return api_error(
                StatusCode::FORBIDDEN,
                "forbidden",
                "pilots cannot read place settings",
            );
        }
        TokenRole::Controller => {
            let target = match normalize_abs_folder("folder", &query.folder) {
                Ok(f) => f,
                Err(e) => return map_err(e),
            };
            let Some(tower_id) = auth.identity.tower_id.as_deref() else {
                return api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "controller token missing tower_id",
                );
            };
            let tower = match state.store.get_tower(tower_id) {
                Ok(Some(t)) => t,
                Ok(None) => {
                    return api_error(
                        StatusCode::FORBIDDEN,
                        "forbidden",
                        "controllers can only resolve place settings for their own tower's folder",
                    );
                }
                Err(e) => return map_err(e),
            };
            let own_folder = tower.place_key.trim_end_matches('/');
            let own_folder = if own_folder.is_empty() {
                "/"
            } else {
                own_folder
            };
            if target != own_folder {
                return api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "controllers can only resolve place settings for their own tower's folder",
                );
            }
        }
    }
    match store::resolve_place(&state.store, &query.folder) {
        Ok(place) => (StatusCode::OK, Json(ResolvePlaceSettingsResponse { place })).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn put_place(
    State(state): State<AppState>,
    auth: AuthUser,
    payload: Result<Json<PutPlaceSettingsRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_human(&auth, "write place settings") {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match store::put_place(&state.store, req) {
        Ok(place) => (StatusCode::OK, Json(place)).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn patch_place(
    State(state): State<AppState>,
    auth: AuthUser,
    payload: Result<Json<PatchPlaceSettingsRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_human(&auth, "write place settings") {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match store::patch_place(&state.store, req) {
        Ok(place) => (StatusCode::OK, Json(place)).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn delete_place(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiQuery(query): ApiQuery<FolderQuery>,
) -> Response {
    if let Err(resp) = require_human(&auth, "delete place settings") {
        return resp;
    }
    match store::delete_place(&state.store, &query.folder) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => map_err(e),
    }
}
