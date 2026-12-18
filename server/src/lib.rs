pub mod contract;
pub mod openapi;

use axum::{Router, routing::get};

pub fn contract_router() -> Router {
    Router::new()
        .route("/api/v1/health", get(contract::not_implemented))
        .route(
            "/api/v1/towers",
            get(contract::not_implemented).post(contract::not_implemented),
        )
        .route("/api/v1/towers/{tower_id}", get(contract::not_implemented))
        .route("/api/v1/events", get(contract::not_implemented))
        .merge(openapi::stub_routes())
}
