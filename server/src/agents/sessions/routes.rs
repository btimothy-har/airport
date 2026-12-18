use crate::contract::not_implemented;
use axum::routing::{get, patch, post};

pub fn stub_routes<S: Clone + Send + Sync + 'static>() -> axum::Router<S> {
    axum::Router::new()
        .route(
            "/api/v1/towers/{tower_id}/sessions",
            get(not_implemented)
                .post(not_implemented)
                .delete(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/sessions/{session_key}",
            patch(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/controller/take-up",
            post(not_implemented),
        )
}
