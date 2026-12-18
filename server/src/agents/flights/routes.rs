use crate::contract::not_implemented;
use axum::routing::{get, put};

pub fn stub_routes<S: Clone + Send + Sync + 'static>() -> axum::Router<S> {
    axum::Router::new()
        .route("/api/v1/towers/{tower_id}/flights", get(not_implemented))
        .route(
            "/api/v1/towers/{tower_id}/flights/{flight_id}",
            put(not_implemented).delete(not_implemented),
        )
}
