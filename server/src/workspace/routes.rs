use crate::contract::not_implemented;
use axum::routing::{get, post};

pub fn stub_routes<S: Clone + Send + Sync + 'static>() -> axum::Router<S> {
    axum::Router::new()
        .route(
            "/api/v1/towers/{tower_id}/workspace/channels",
            get(not_implemented).post(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}",
            get(not_implemented).patch(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}/messages",
            post(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}/archive",
            post(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/workspace/messages/{message_id}/move",
            post(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/workspace/seen",
            post(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/workspace/unread",
            get(not_implemented),
        )
}
