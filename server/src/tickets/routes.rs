use crate::contract::not_implemented;
use axum::routing::{get, patch, post, put};

pub fn stub_routes<S: Clone + Send + Sync + 'static>() -> axum::Router<S> {
    axum::Router::new()
        .route(
            "/api/v1/tickets",
            get(not_implemented).post(not_implemented),
        )
        .route("/api/v1/tickets/release-all", post(not_implemented))
        .route("/api/v1/tickets/places", get(not_implemented))
        .route("/api/v1/tickets/{ticket_id}", get(not_implemented))
        .route("/api/v1/tickets/{ticket_id}/updates", post(not_implemented))
        .route(
            "/api/v1/tickets/{ticket_id}/metadata",
            patch(not_implemented),
        )
        .route(
            "/api/v1/tickets/{ticket_id}/assignment",
            put(not_implemented).delete(not_implemented),
        )
        .route("/api/v1/labels", get(not_implemented))
        .route("/api/v1/labels/{name}", patch(not_implemented))
}
