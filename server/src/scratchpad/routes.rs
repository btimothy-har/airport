use crate::contract::not_implemented;
use axum::routing::{get, post};

pub fn stub_routes<S: Clone + Send + Sync + 'static>() -> axum::Router<S> {
    axum::Router::new()
        .route(
            "/api/v1/towers/{tower_id}/scratchpad",
            get(not_implemented).post(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/scratchpad/{entry_id}/strike",
            post(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/scratchpad/take-up",
            post(not_implemented),
        )
}
