use crate::auth::{AuthUser, TokenRole};
use crate::contract::{api_error, not_implemented};
use crate::routes::{AppState, map_err};
use crate::store::now_ms;
use crate::workspace::contract::{
    CreateWorkspaceChannelRequest, MarkWorkspaceSeenRequest, PostWorkspaceMessageRequest,
    WorkspaceAuthor, WorkspaceChannelListResponse, WorkspaceShowFilter,
    WriteWorkspaceMessageResponse,
};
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
        Ok(Self { tower_id, author })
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
            get(get_channel).patch(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}/messages",
            post(post_message),
        )
        .route(
            "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}/archive",
            post(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/workspace/messages/{message_id}/move",
            post(not_implemented),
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

async fn list_channels(
    State(state): State<AppState>,
    caller: WorkspaceCaller,
    ApiQuery(query): ApiQuery<ListQuery>,
) -> Result<Response, Response> {
    if query.label.is_some()
        || matches!(
            query.show,
            Some(WorkspaceShowFilter::Archived | WorkspaceShowFilter::All)
        )
    {
        return Ok(not_implemented().await);
    }
    let channels = state
        .store
        .workspace_list_channels(&caller.tower_id, query.word.as_deref())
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
    if req.ask == Some(true) || req.sent_now == Some(true) {
        return Ok(not_implemented().await);
    }
    let message = state
        .store
        .workspace_write_at(
            &caller.tower_id,
            None,
            Some(req.subject),
            req.ticket_id,
            caller.author,
            req.text,
            now_ms(),
            &state.events_tx,
        )
        .map_err(map_err)?;
    Ok((
        StatusCode::CREATED,
        Json(WriteWorkspaceMessageResponse {
            channel_id: message.channel_id,
            message,
            delivery_id: None,
            delivery_outcome: None,
        }),
    )
        .into_response())
}

async fn get_channel(
    State(state): State<AppState>,
    caller: WorkspaceCaller,
    ApiPath((_, channel_id)): ApiPath<(String, i64)>,
) -> Result<Response, Response> {
    let view = state
        .store
        .workspace_get_channel(&caller.tower_id, channel_id)
        .map_err(map_err)?;
    Ok((StatusCode::OK, Json(view)).into_response())
}

async fn post_message(
    State(state): State<AppState>,
    caller: WorkspaceCaller,
    ApiPath((_, channel_id)): ApiPath<(String, i64)>,
    ApiJson(req): ApiJson<PostWorkspaceMessageRequest>,
) -> Result<Response, Response> {
    if req.ask == Some(true) || req.sent_now == Some(true) {
        return Ok(not_implemented().await);
    }
    let message = state
        .store
        .workspace_write_at(
            &caller.tower_id,
            Some(channel_id),
            None,
            None,
            caller.author,
            req.text,
            now_ms(),
            &state.events_tx,
        )
        .map_err(map_err)?;
    Ok((
        StatusCode::CREATED,
        Json(WriteWorkspaceMessageResponse {
            channel_id: message.channel_id,
            message,
            delivery_id: None,
            delivery_outcome: None,
        }),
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
