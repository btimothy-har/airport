use crate::contract::*;
use utoipa::{
    Modify, OpenApi,
    openapi::security::{ApiKey, ApiKeyValue, HttpAuthScheme, HttpBuilder, SecurityScheme},
};

#[allow(dead_code)]
mod paths {
    use super::*;

    #[utoipa::path(get, path = "/api/v1/health", responses((status = 200, body = HealthResponse)))]
    pub async fn health() {}

    #[utoipa::path(get, path = "/api/v1/towers", responses((status = 200, body = TowerListResponse)))]
    pub async fn list_towers() {}

    #[utoipa::path(post, path = "/api/v1/towers", request_body = CreateTowerRequest, responses((status = 201, body = Tower), (status = 400, body = ErrorResponse), (status = 409, body = ErrorResponse)))]
    pub async fn create_tower() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}", params(("tower_id" = String, Path)), responses((status = 200, body = Tower), (status = 404, body = ErrorResponse)))]
    pub async fn get_tower() {}

    #[utoipa::path(get, path = "/api/v1/events", params(("tower_id" = Option<String>, Query), ("scope" = Option<String>, Query)), responses((status = 200, body = ServerEvent, content_type = "text/event-stream")))]
    pub async fn stream_events() {}

    #[utoipa::path(get, path = "/auth", params(("t" = String, Query)), responses((status = 302), (status = 401, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn auth_cookie() {}

    #[utoipa::path(get, path = "/api/v1/auth/me", responses((status = 200, body = AuthIdentity), (status = 401, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn auth_me() {}

    #[utoipa::path(post, path = "/api/v1/auth/logout", responses((status = 204), (status = 501, body = ErrorResponse)))]
    pub async fn auth_logout() {}

    #[utoipa::path(get, path = "/api/v1/tokens", responses((status = 200, body = TokenListResponse), (status = 403, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn list_tokens() {}

    #[utoipa::path(post, path = "/api/v1/tokens", request_body = MintTokenRequest, responses((status = 201, body = MintTokenResponse), (status = 403, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn mint_token() {}

    #[utoipa::path(delete, path = "/api/v1/tokens/{token_id}", params(("token_id" = String, Path)), responses((status = 204), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn revoke_token() {}

    #[utoipa::path(get, path = "/api/v1/deliveries", params(("terminal_key" = String, Query), ("state" = Option<DeliveryState>, Query)), responses((status = 200, body = DeliveryListResponse), (status = 501, body = ErrorResponse)))]
    pub async fn list_deliveries() {}

    #[utoipa::path(post, path = "/api/v1/deliveries", params(("wait" = Option<bool>, Query)), request_body = CreateDeliveryRequest, responses((status = 201, body = CreateDeliveryResponse), (status = 200, body = CreateDeliveryResponse), (status = 501, body = ErrorResponse)))]
    pub async fn create_delivery() {}

    #[utoipa::path(get, path = "/api/v1/deliveries/{delivery_id}", params(("delivery_id" = i64, Path)), responses((status = 200, body = Delivery), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn get_delivery() {}

    #[utoipa::path(post, path = "/api/v1/deliveries/{delivery_id}/claim", params(("delivery_id" = i64, Path)), responses((status = 200, body = Delivery), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn claim_delivery() {}

    #[utoipa::path(post, path = "/api/v1/deliveries/{delivery_id}/ack", params(("delivery_id" = i64, Path)), request_body = AckDeliveryRequest, responses((status = 200, body = Delivery), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn ack_delivery() {}

    #[utoipa::path(post, path = "/api/v1/deliveries/{delivery_id}/withdraw", params(("delivery_id" = i64, Path)), responses((status = 200, body = Delivery), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn withdraw_delivery() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/workspace/channels", params(("tower_id" = String, Path), ("show" = Option<WorkspaceShowFilter>, Query), ("word" = Option<String>, Query), ("label" = Option<String>, Query)), responses((status = 200, body = WorkspaceChannelListResponse), (status = 501, body = ErrorResponse)))]
    pub async fn list_workspace_channels() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/workspace/channels", params(("tower_id" = String, Path)), request_body = CreateWorkspaceChannelRequest, responses((status = 201, body = WriteWorkspaceMessageResponse), (status = 400, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn create_workspace_channel() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}", params(("tower_id" = String, Path), ("channel_id" = i64, Path)), responses((status = 200, body = WorkspaceChannelView), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn get_workspace_channel() {}

    #[utoipa::path(patch, path = "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}", params(("tower_id" = String, Path), ("channel_id" = i64, Path)), request_body = UpdateWorkspaceChannelRequest, responses((status = 200, body = WorkspaceChannelView), (status = 400, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn update_workspace_channel() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}/messages", params(("tower_id" = String, Path), ("channel_id" = i64, Path)), request_body = PostWorkspaceMessageRequest, responses((status = 201, body = WriteWorkspaceMessageResponse), (status = 400, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn post_workspace_message() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}/archive", params(("tower_id" = String, Path), ("channel_id" = i64, Path)), responses((status = 200, body = ArchiveWorkspaceChannelResponse), (status = 400, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn archive_workspace_channel() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/workspace/messages/{message_id}/move", params(("tower_id" = String, Path), ("message_id" = i64, Path)), request_body = MoveWorkspaceMessageRequest, responses((status = 201, body = MoveWorkspaceMessageResponse), (status = 400, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn move_workspace_message() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/workspace/seen", params(("tower_id" = String, Path)), request_body = MarkWorkspaceSeenRequest, responses((status = 204), (status = 400, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn mark_workspace_seen() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/workspace/unread", params(("tower_id" = String, Path)), responses((status = 200, body = WorkspaceUnreadResponse), (status = 501, body = ErrorResponse)))]
    pub async fn get_workspace_unread() {}
}

struct SecurityAddon;

impl Modify for SecurityAddon {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        let components = openapi.components.get_or_insert_with(Default::default);
        components.add_security_scheme(
            "bearerAuth",
            SecurityScheme::Http(HttpBuilder::new().scheme(HttpAuthScheme::Bearer).build()),
        );
        components.add_security_scheme(
            "cookieAuth",
            SecurityScheme::ApiKey(ApiKey::Cookie(ApiKeyValue::new("airport_session"))),
        );
    }
}

#[derive(OpenApi)]
#[openapi(
    info(title = "Airport Server API", version = "0.1.0"),
    modifiers(&SecurityAddon),
    paths(
        paths::health, paths::list_towers, paths::create_tower, paths::get_tower, paths::stream_events,
        paths::auth_cookie, paths::auth_me, paths::auth_logout, paths::list_tokens, paths::mint_token,
        paths::revoke_token, paths::list_deliveries, paths::create_delivery, paths::get_delivery,
        paths::claim_delivery, paths::ack_delivery, paths::withdraw_delivery,
        paths::list_workspace_channels, paths::create_workspace_channel, paths::get_workspace_channel,
        paths::update_workspace_channel, paths::post_workspace_message, paths::archive_workspace_channel,
        paths::move_workspace_message, paths::mark_workspace_seen, paths::get_workspace_unread,
    ),
    components(schemas(
        ErrorResponse, HealthResponse, Tower, CreateTowerRequest, TowerListResponse,
        EventType, ResyncReason, ResyncData, DeliveryCreatedData, DeliveryUpdatedData,
        WorkspaceMessageEventData, WorkspaceChannelUpdatedData, WorkspaceUnreadEventData,
        ServerEventData, ServerEvent, TokenRole, AuthIdentity, TokenRecord, TokenListResponse,
        MintTokenRequest, MintTokenResponse, DeliveryKind, DeliveryState, AckMode, WaitOutcome,
        Delivery, CreateDeliveryRequest, CreateDeliveryResponse, DeliveryListResponse,
        AckDeliveryRequest, WorkspaceAuthor, WorkspaceAsk, WorkspaceShowFilter,
        WorkspaceMovedFrom, WorkspaceMovedOut, WorkspaceMessage, WorkspaceLastMessage,
        WorkspaceChannelSummary, WorkspaceChannelListResponse, WorkspaceChannelView,
        CreateWorkspaceChannelRequest, PostWorkspaceMessageRequest, WriteWorkspaceMessageResponse,
        UpdateWorkspaceChannelRequest, ArchiveWorkspaceChannelResponse, MoveWorkspaceMessageRequest,
        MoveWorkspaceMessageResponse, MarkWorkspaceSeenRequest, WorkspaceUnseenItem,
        WorkspaceUnreadResponse,
    ))
)]
pub struct ApiDoc;

pub fn openapi_json() -> String {
    ApiDoc::openapi()
        .to_pretty_json()
        .expect("serialize OpenAPI spec")
        + "\n"
}

pub fn stub_routes<S: Clone + Send + Sync + 'static>() -> axum::Router<S> {
    use axum::routing::{delete, get, post};
    axum::Router::new()
        .route("/auth", get(not_implemented))
        .route("/api/v1/auth/me", get(not_implemented))
        .route("/api/v1/auth/logout", post(not_implemented))
        .route("/api/v1/tokens", get(not_implemented).post(not_implemented))
        .route("/api/v1/tokens/{token_id}", delete(not_implemented))
        .route(
            "/api/v1/deliveries",
            get(not_implemented).post(not_implemented),
        )
        .route("/api/v1/deliveries/{delivery_id}", get(not_implemented))
        .route(
            "/api/v1/deliveries/{delivery_id}/claim",
            post(not_implemented),
        )
        .route(
            "/api/v1/deliveries/{delivery_id}/ack",
            post(not_implemented),
        )
        .route(
            "/api/v1/deliveries/{delivery_id}/withdraw",
            post(not_implemented),
        )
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

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    #[test]
    fn checked_in_openapi_matches_generated_and_declares_schemes_and_events() {
        let generated = openapi_json();
        let checked_in = include_str!("../../openapi.json");
        assert_eq!(checked_in, generated, "checked-in openapi.json is stale");

        let doc: serde_json::Value = serde_json::from_str(&generated).expect("valid json");
        let schemes = doc["components"]["securitySchemes"]
            .as_object()
            .expect("securitySchemes");
        assert!(schemes.contains_key("bearerAuth"));
        assert!(schemes.contains_key("cookieAuth"));
        assert!(doc["components"]["schemas"]["ServerEvent"].is_object());
        let op_count: usize = doc["paths"]
            .as_object()
            .expect("paths")
            .values()
            .map(|item| item.as_object().expect("path item").len())
            .sum();
        assert_eq!(op_count, 26);
    }

    #[tokio::test]
    async fn every_unimplemented_stage1_operation_returns_501_in_stub_routes() {
        let doc: serde_json::Value = serde_json::from_str(&openapi_json()).expect("valid json");
        let router: axum::Router = stub_routes();
        let implemented = [
            "/api/v1/health",
            "/api/v1/towers",
            "/api/v1/towers/{tower_id}",
            "/api/v1/events",
        ];
        let mut tested = 0;
        for (template, item) in doc["paths"].as_object().expect("paths") {
            if implemented.contains(&template.as_str()) {
                continue;
            }
            let concrete = template
                .replace("{tower_id}", "t1")
                .replace("{token_id}", "tok1")
                .replace("{delivery_id}", "1")
                .replace("{channel_id}", "1")
                .replace("{message_id}", "1");
            for method_name in item.as_object().expect("path item").keys() {
                let method =
                    Method::from_bytes(method_name.to_uppercase().as_bytes()).expect("method");
                let req = Request::builder()
                    .method(method)
                    .uri(&concrete)
                    .body(Body::empty())
                    .unwrap();
                let resp = router.clone().oneshot(req).await.unwrap();
                assert_eq!(
                    resp.status(),
                    StatusCode::NOT_IMPLEMENTED,
                    "{method_name} {concrete}"
                );
                let bytes = resp.into_body().collect().await.unwrap().to_bytes();
                let err: ErrorResponse = serde_json::from_slice(&bytes).expect("error json");
                assert_eq!(err.error, "not_implemented");
                assert_eq!(err.message, "not implemented in this stage");
                tested += 1;
            }
        }
        assert_eq!(tested, 21);
    }
}
