use crate::agents::require_tower_access;
use crate::auth::{AuthUser, TokenRole};
use crate::contract::{api_error, not_implemented};
use crate::routes::AppState;
use axum::{
    Router,
    extract::Path,
    http::StatusCode,
    response::Response,
    routing::{get, post},
};

pub use airport_protocol::machine::*;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/machine/towers/open", post(open_tower))
        .route(
            "/api/v1/machine/towers/{tower_id}/reconcile",
            post(reconcile_tower),
        )
        .route(
            "/api/v1/machine/towers/{tower_id}/flights",
            post(new_flight),
        )
        .route(
            "/api/v1/machine/towers/{tower_id}/flights/{flight_id}/start",
            post(start_flight),
        )
        .route(
            "/api/v1/machine/towers/{tower_id}/flights/{flight_id}/close",
            post(close_flight),
        )
        .route(
            "/api/v1/machine/towers/{tower_id}/flights/{flight_id}/park",
            post(park_flight),
        )
        .route(
            "/api/v1/machine/towers/{tower_id}/sessions",
            get(list_sessions),
        )
        .route(
            "/api/v1/machine/towers/{tower_id}/messages",
            post(send_message),
        )
        .route(
            "/api/v1/machine/towers/{tower_id}/flights/{flight_id}/assign",
            post(assign_flight),
        )
        .route(
            "/api/v1/machine/towers/{tower_id}/flights/{flight_id}/plan-answer",
            post(answer_plan),
        )
}

fn require_human(auth: &AuthUser) -> Result<(), Response> {
    if auth.identity.role == TokenRole::Human {
        return Ok(());
    }
    Err(api_error(
        StatusCode::FORBIDDEN,
        "forbidden",
        "human token required",
    ))
}

fn require_human_or_own_flight(
    auth: &AuthUser,
    tower_id: &str,
    flight_id: &str,
) -> Result<(), Response> {
    match auth.identity.role {
        TokenRole::Human => Ok(()),
        TokenRole::Controller => Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "controllers cannot perform this action",
        )),
        TokenRole::Pilot => {
            if auth.identity.tower_id.as_deref() != Some(tower_id) {
                return Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot access another tower",
                ));
            }
            if auth.identity.flight_id.as_deref() != Some(flight_id) {
                return Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "pilots can only act on their own flight",
                ));
            }
            Ok(())
        }
    }
}

fn require_tower_session(auth: &AuthUser, tower_id: &str) -> Result<(), Response> {
    match auth.identity.role {
        TokenRole::Human => Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "a tower session token is required to send messages",
        )),
        TokenRole::Controller => {
            if auth.identity.tower_id.as_deref() != Some(tower_id) {
                return Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot access another tower",
                ));
            }
            Ok(())
        }
        TokenRole::Pilot => {
            if auth.identity.tower_id.as_deref() != Some(tower_id) {
                return Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot access another tower",
                ));
            }
            if auth.identity.flight_id.is_none() {
                return Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "pilot token missing flight_id",
                ));
            }
            Ok(())
        }
    }
}

pub async fn open_tower(auth: AuthUser) -> Response {
    if let Err(resp) = require_human(&auth) {
        return resp;
    }
    not_implemented().await
}

pub async fn reconcile_tower(auth: AuthUser, Path(tower_id): Path<String>) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    not_implemented().await
}

pub async fn new_flight(auth: AuthUser, Path(tower_id): Path<String>) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    not_implemented().await
}

pub async fn start_flight(
    auth: AuthUser,
    Path((tower_id, _flight_id)): Path<(String, String)>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    not_implemented().await
}

pub async fn close_flight(
    auth: AuthUser,
    Path((tower_id, _flight_id)): Path<(String, String)>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    not_implemented().await
}

pub async fn park_flight(
    auth: AuthUser,
    Path((tower_id, flight_id)): Path<(String, String)>,
) -> Response {
    if let Err(resp) = require_human_or_own_flight(&auth, &tower_id, &flight_id) {
        return resp;
    }
    not_implemented().await
}

pub async fn list_sessions(auth: AuthUser, Path(tower_id): Path<String>) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    not_implemented().await
}

pub async fn send_message(auth: AuthUser, Path(tower_id): Path<String>) -> Response {
    if let Err(resp) = require_tower_session(&auth, &tower_id) {
        return resp;
    }
    not_implemented().await
}

pub async fn assign_flight(
    auth: AuthUser,
    Path((tower_id, _flight_id)): Path<(String, String)>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    not_implemented().await
}

pub async fn answer_plan(
    auth: AuthUser,
    Path((tower_id, _flight_id)): Path<(String, String)>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    not_implemented().await
}
