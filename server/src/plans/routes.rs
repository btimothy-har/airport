use crate::contract::not_implemented;
use axum::routing::{get, post};

pub fn stub_routes<S: Clone + Send + Sync + 'static>() -> axum::Router<S> {
    axum::Router::new()
        .route("/api/v1/plans", post(not_implemented))
        .route("/api/v1/plans/{plan_id}", get(not_implemented))
        .route(
            "/api/v1/plans/by-session/{omp_session_id}",
            get(not_implemented),
        )
        .route("/api/v1/plans/{plan_id}/act", post(not_implemented))
}
