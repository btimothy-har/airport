use crate::contract::not_implemented;
use axum::routing::{get, post};

pub fn stub_routes<S: Clone + Send + Sync + 'static>() -> axum::Router<S> {
    axum::Router::new()
        .route(
            "/api/v1/towers/{tower_id}/message-board/topics",
            get(not_implemented).post(not_implemented),
        )
        .route(
            "/api/v1/message-board/topics/{topic_id}",
            get(not_implemented),
        )
        .route(
            "/api/v1/message-board/topics/{topic_id}/posts",
            post(not_implemented),
        )
        .route(
            "/api/v1/message-board/topics/{topic_id}/subscribe",
            post(not_implemented).delete(not_implemented),
        )
}
