use crate::auth::AuthUser;
use crate::contract::{
    CreateDeliveryRequest, CreateWorkspaceChannelRequest, DeliveryKind, MarkWorkspaceSeenRequest,
    MoveWorkspaceMessageRequest, MoveWorkspaceMessageResponse, PostWorkspaceMessageRequest,
    TokenRole, UpdateWorkspaceChannelRequest, WaitOutcome, WorkspaceAuthor,
    WorkspaceChannelListResponse, WorkspaceMessage, WorkspaceShowFilter,
    WriteWorkspaceMessageResponse, api_error,
};
use crate::routes::{AppState, map_err};
use crate::store::now_ms;
use crate::workspace::store::SendNowPlan;
use axum::{
    Json, Router,
    extract::{
        FromRequest, FromRequestParts, Path, Query, Request, State,
        rejection::{JsonRejection, PathRejection, QueryRejection},
    },
    http::{StatusCode, request::Parts},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, de::DeserializeOwned};

pub struct ApiJson<T>(pub T);

impl<T, S> FromRequest<S> for ApiJson<T>
where
    T: DeserializeOwned,
    S: Send + Sync,
{
    type Rejection = Response;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        Json::<T>::from_request(req, state)
            .await
            .map(|Json(v)| Self(v))
            .map_err(|e: JsonRejection| {
                api_error(StatusCode::BAD_REQUEST, "bad_request", e.body_text())
            })
    }
}

pub struct ApiQuery<T>(pub T);

impl<T, S> FromRequestParts<S> for ApiQuery<T>
where
    T: DeserializeOwned + Send,
    S: Send + Sync,
{
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        Query::<T>::from_request_parts(parts, state)
            .await
            .map(|Query(v)| Self(v))
            .map_err(|e: QueryRejection| {
                api_error(StatusCode::BAD_REQUEST, "bad_request", e.body_text())
            })
    }
}

pub struct ApiPath<T>(pub T);

impl<T, S> FromRequestParts<S> for ApiPath<T>
where
    T: DeserializeOwned + Send,
    S: Send + Sync,
{
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        Path::<T>::from_request_parts(parts, state)
            .await
            .map(|Path(v)| Self(v))
            .map_err(|e: PathRejection| {
                api_error(StatusCode::BAD_REQUEST, "bad_request", e.body_text())
            })
    }
}

#[derive(Deserialize)]
struct TowerParam {
    tower_id: String,
}

/// Runs before `ApiJson` so unauthenticated (`401`) and forbidden (`403`) callers are rejected
/// before body or query parsing.
pub struct WorkspaceCaller {
    pub token_id: String,
    pub tower_id: String,
    pub author: WorkspaceAuthor,
}

impl FromRequestParts<AppState> for WorkspaceCaller {
    type Rejection = Response;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let auth = AuthUser::from_request_parts(parts, state).await?;
        let ApiPath(TowerParam { tower_id }) = ApiPath::from_request_parts(parts, state).await?;
        let author = match auth.identity.role {
            TokenRole::Human => WorkspaceAuthor::Human,
            TokenRole::Controller
                if auth.identity.tower_id.as_deref() == Some(tower_id.as_str()) =>
            {
                WorkspaceAuthor::Controller
            }
            TokenRole::Controller => {
                return Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "controller token is scoped to another tower",
                ));
            }
            TokenRole::Pilot => {
                return Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "pilots cannot access workspace",
                ));
            }
        };
        Ok(Self {
            token_id: auth.token_id,
            tower_id,
            author,
        })
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/towers/{tower_id}/workspace/channels",
            get(list_channels).post(create_channel),
        )
        .route(
            "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}",
            get(get_channel).patch(update_channel),
        )
        .route(
            "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}/messages",
            post(post_message),
        )
        .route(
            "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}/archive",
            post(archive_channel),
        )
        .route(
            "/api/v1/towers/{tower_id}/workspace/messages/{message_id}/move",
            post(move_message),
        )
        .route("/api/v1/towers/{tower_id}/workspace/seen", post(mark_seen))
        .route("/api/v1/towers/{tower_id}/workspace/unread", get(unread))
}

#[derive(Deserialize)]
struct ListQuery {
    show: Option<WorkspaceShowFilter>,
    word: Option<String>,
    label: Option<String>,
}

async fn respond_with_send_now(
    state: &AppState,
    caller: &WorkspaceCaller,
    mut message: WorkspaceMessage,
    plan: Option<SendNowPlan>,
) -> Response {
    let (delivery_id, delivery_outcome) = match plan {
        Some(p) => {
            let req = CreateDeliveryRequest {
                tower_id: caller.tower_id.clone(),
                terminal_key: p.terminal_key,
                kind: DeliveryKind::WorkspaceSendNow,
                sender: "human".into(),
                payload: p.payload,
                ttl_ms: Some(5_000),
                expect_report: Some(false),
            };
            match crate::deliveries::create_delivery_op(state, Some(&caller.token_id), req, true)
                .await
            {
                Ok(resp) => {
                    if matches!(
                        resp.outcome,
                        Some(WaitOutcome::IdleStarted | WaitOutcome::QueuedAside)
                    ) {
                        message.seen = state
                            .store
                            .workspace_mark_seen(
                                &caller.tower_id,
                                WorkspaceAuthor::Controller,
                                &p.message_ids,
                                &state.events_tx,
                            )
                            .is_ok();
                    }
                    (Some(resp.delivery.id), resp.outcome)
                }
                Err(_) => (None, Some(WaitOutcome::Failed)),
            }
        }
        None => (None, None),
    };
    (
        StatusCode::CREATED,
        Json(WriteWorkspaceMessageResponse {
            channel_id: message.channel_id,
            message,
            delivery_id,
            delivery_outcome,
        }),
    )
        .into_response()
}

async fn list_channels(
    State(state): State<AppState>,
    caller: WorkspaceCaller,
    ApiQuery(query): ApiQuery<ListQuery>,
) -> Result<Response, Response> {
    let channels = state
        .store
        .workspace_list_channels(
            &caller.tower_id,
            caller.author,
            query.show.unwrap_or(WorkspaceShowFilter::Inbox),
            query.word.as_deref(),
            query.label.as_deref(),
        )
        .map_err(map_err)?;
    Ok((
        StatusCode::OK,
        Json(WorkspaceChannelListResponse { channels }),
    )
        .into_response())
}

async fn create_channel(
    State(state): State<AppState>,
    caller: WorkspaceCaller,
    ApiJson(req): ApiJson<CreateWorkspaceChannelRequest>,
) -> Result<Response, Response> {
    let (msg, plan) = state
        .store
        .workspace_write_at(
            &caller.tower_id,
            None,
            Some(req.subject),
            req.ticket_id,
            caller.author,
            req.text,
            req.ask.unwrap_or(false),
            req.sent_now.unwrap_or(false),
            now_ms(),
            &state.events_tx,
        )
        .map_err(map_err)?;
    Ok(respond_with_send_now(&state, &caller, msg, plan).await)
}

async fn get_channel(
    State(state): State<AppState>,
    caller: WorkspaceCaller,
    ApiPath((_, channel_id)): ApiPath<(String, i64)>,
) -> Result<Response, Response> {
    let view = state
        .store
        .workspace_get_channel(&caller.tower_id, channel_id, caller.author)
        .map_err(map_err)?;
    Ok((StatusCode::OK, Json(view)).into_response())
}

async fn update_channel(
    State(state): State<AppState>,
    caller: WorkspaceCaller,
    ApiPath((_, channel_id)): ApiPath<(String, i64)>,
    ApiJson(req): ApiJson<UpdateWorkspaceChannelRequest>,
) -> Result<Response, Response> {
    let view = state
        .store
        .workspace_update_channel(
            &caller.tower_id,
            channel_id,
            caller.author,
            req,
            &state.events_tx,
        )
        .map_err(map_err)?;
    Ok((StatusCode::OK, Json(view)).into_response())
}

async fn post_message(
    State(state): State<AppState>,
    caller: WorkspaceCaller,
    ApiPath((_, channel_id)): ApiPath<(String, i64)>,
    ApiJson(req): ApiJson<PostWorkspaceMessageRequest>,
) -> Result<Response, Response> {
    let (msg, plan) = state
        .store
        .workspace_write_at(
            &caller.tower_id,
            Some(channel_id),
            None,
            None,
            caller.author,
            req.text,
            req.ask.unwrap_or(false),
            req.sent_now.unwrap_or(false),
            now_ms(),
            &state.events_tx,
        )
        .map_err(map_err)?;
    Ok(respond_with_send_now(&state, &caller, msg, plan).await)
}

async fn archive_channel(
    State(state): State<AppState>,
    caller: WorkspaceCaller,
    ApiPath((_, channel_id)): ApiPath<(String, i64)>,
) -> Result<Response, Response> {
    let resp = state
        .store
        .workspace_archive_channel(
            &caller.tower_id,
            channel_id,
            caller.author,
            &state.events_tx,
        )
        .map_err(map_err)?;
    Ok((StatusCode::OK, Json(resp)).into_response())
}

async fn move_message(
    State(state): State<AppState>,
    caller: WorkspaceCaller,
    ApiPath((_, message_id)): ApiPath<(String, i64)>,
    ApiJson(req): ApiJson<MoveWorkspaceMessageRequest>,
) -> Result<Response, Response> {
    let channel_id = state
        .store
        .workspace_move_message(
            &caller.tower_id,
            message_id,
            caller.author,
            &req.subject,
            &state.events_tx,
        )
        .map_err(map_err)?;
    Ok((
        StatusCode::CREATED,
        Json(MoveWorkspaceMessageResponse { channel_id }),
    )
        .into_response())
}

async fn mark_seen(
    State(state): State<AppState>,
    caller: WorkspaceCaller,
    ApiJson(req): ApiJson<MarkWorkspaceSeenRequest>,
) -> Result<Response, Response> {
    state
        .store
        .workspace_mark_seen(
            &caller.tower_id,
            caller.author,
            &req.message_ids,
            &state.events_tx,
        )
        .map_err(map_err)?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn unread(
    State(state): State<AppState>,
    caller: WorkspaceCaller,
) -> Result<Response, Response> {
    let resp = state
        .store
        .workspace_unread(&caller.tower_id, caller.author)
        .map_err(map_err)?;
    Ok((StatusCode::OK, Json(resp)).into_response())
}
