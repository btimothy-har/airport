use crate::auth::contract::{AuthIdentity, MintTokenRequest, TokenListResponse, TokenRole};
use crate::auth::store::{self, RevokeOutcome};
use crate::contract::{EventType, ServerEvent, ServerEventData, api_error};
use crate::log::CallerSlot;
use crate::routes::AppState;
use crate::store::StoreError;
use axum::{
    Json,
    extract::{FromRequestParts, Path, Query, State, rejection::JsonRejection},
    http::{
        HeaderMap, Method, StatusCode,
        header::{self, HeaderValue},
        request::Parts,
    },
    response::{IntoResponse, Response},
};
use serde::Deserialize;

#[derive(Debug, Clone)]
pub struct AuthUser {
    pub token_id: String,
    pub identity: AuthIdentity,
}

fn map_store_err(err: StoreError) -> Response {
    crate::routes::map_err(err)
}

fn forbidden(msg: &str) -> Response {
    api_error(StatusCode::FORBIDDEN, "forbidden", msg)
}

fn unauthorized(msg: &str) -> Response {
    api_error(StatusCode::UNAUTHORIZED, "unauthorized", msg)
}

fn extract_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    for val in headers.get_all(header::COOKIE) {
        let Ok(raw) = val.to_str() else { continue };
        for part in raw.split(';') {
            if let Some((k, v)) = part.trim().split_once('=')
                && k.trim() == name
                && !v.trim().is_empty()
            {
                return Some(v.trim().to_string());
            }
        }
    }
    None
}

fn check_same_origin(headers: &HeaderMap) -> Result<(), Response> {
    if let Some(sfs) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok())
        && sfs.trim() != "same-origin"
    {
        return Err(forbidden("cross-site cookie mutation refused"));
    }
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let host = headers
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if origin.trim() != format!("http://{host}") {
            return Err(forbidden("cross-origin cookie mutation refused"));
        }
    }
    Ok(())
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Response> {
        if let Some(auth_hdr) = parts.headers.get(header::AUTHORIZATION) {
            let raw = auth_hdr
                .to_str()
                .ok()
                .and_then(|v| v.strip_prefix("Bearer "))
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| unauthorized("invalid bearer token"))?;
            let found = store::lookup_token(&state.store, raw)
                .map_err(map_store_err)?
                .ok_or_else(|| unauthorized("invalid bearer token"))?;
            if let Some(slot) = parts.extensions.get::<CallerSlot>() {
                let _ = slot.0.set(found.identity.clone());
            }
            return Ok(Self {
                token_id: found.token_id,
                identity: found.identity,
            });
        }
        if let Some(cookie_tok) = extract_cookie(&parts.headers, "airport_session") {
            if !matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS) {
                check_same_origin(&parts.headers)?;
            }
            let found = store::lookup_token(&state.store, &cookie_tok)
                .map_err(map_store_err)?
                .ok_or_else(|| unauthorized("invalid session cookie"))?;
            if let Some(slot) = parts.extensions.get::<CallerSlot>() {
                let _ = slot.0.set(found.identity.clone());
            }
            return Ok(Self {
                token_id: found.token_id,
                identity: found.identity,
            });
        }
        Err(unauthorized("authentication required"))
    }
}

pub fn event_visible_to(
    ev: &ServerEvent,
    id: &AuthIdentity,
    caller_agent_id: Option<&airport_protocol::AgentId>,
) -> bool {
    if ev.event_type == EventType::Resync {
        return true;
    }
    if ev.event_type == EventType::ControllerCheckoutUpdated {
        return id.role == TokenRole::Controller
            && ev.tower_id.as_deref() == id.tower_id.as_deref();
    }
    if ev.event_type == EventType::InboxUnreadUpdated {
        return match id.role {
            TokenRole::Human => true,
            TokenRole::Controller => ev.tower_id.as_deref() == id.tower_id.as_deref(),
            TokenRole::Pilot => false,
        };
    }
    match id.role {
        TokenRole::Human => true,
        TokenRole::Controller => ev.tower_id.as_deref() == id.tower_id.as_deref(),
        TokenRole::Pilot => matches!(
            &ev.data,
            ServerEventData::DeliveryCreated(d)
                if ev.tower_id.as_deref() == id.tower_id.as_deref()
                    && Some(&d.recipient_agent_id) == caller_agent_id
        ),
    }
}

#[derive(Deserialize)]
pub struct AuthQuery {
    t: Option<String>,
}

pub async fn auth_cookie(
    State(state): State<AppState>,
    method: Method,
    Query(query): Query<AuthQuery>,
) -> Response {
    if method == Method::HEAD {
        return api_error(
            StatusCode::METHOD_NOT_ALLOWED,
            "method_not_allowed",
            "HEAD is not allowed on /auth",
        );
    }
    let Some(raw) = query.t.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return unauthorized("missing token");
    };
    let (session_raw, revoked_link_id) = match store::exchange_one_time_link(&state.store, raw) {
        Ok(Some(res)) => res,
        Ok(None) => return unauthorized("invalid or used sign-in link"),
        Err(err) => return map_store_err(err),
    };
    if let Some(revoked_id) = revoked_link_id {
        state.connections.close_token(&revoked_id);
    }
    let cookie = format!("airport_session={session_raw}; HttpOnly; SameSite=Strict; Path=/");
    let mut resp = StatusCode::FOUND.into_response();
    let h = resp.headers_mut();
    h.insert(header::LOCATION, HeaderValue::from_static("/"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    if let Ok(v) = HeaderValue::from_str(&cookie) {
        h.insert(header::SET_COOKIE, v);
    }
    resp
}

pub async fn auth_me(auth: AuthUser) -> Response {
    (StatusCode::OK, Json(auth.identity)).into_response()
}

pub async fn auth_logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Some(cookie_tok) = extract_cookie(&headers, "airport_session") {
        if let Err(resp) = check_same_origin(&headers) {
            return resp;
        }
        if let Some(token_id) = store::revoke_cookie_session(&state.store, &cookie_tok) {
            state.connections.close_token(&token_id);
        }
    }
    let mut resp = StatusCode::NO_CONTENT.into_response();
    resp.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_static("airport_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"),
    );
    resp
}

pub async fn list_tokens(State(state): State<AppState>, auth: AuthUser) -> Response {
    if auth.identity.role != TokenRole::Human {
        return forbidden("human role required");
    }
    match store::list_tokens(&state.store) {
        Ok(tokens) => (StatusCode::OK, Json(TokenListResponse { tokens })).into_response(),
        Err(err) => map_store_err(err),
    }
}

pub async fn mint_token(
    State(state): State<AppState>,
    auth: AuthUser,
    payload: Result<Json<MintTokenRequest>, JsonRejection>,
) -> Response {
    if auth.identity.role == TokenRole::Pilot {
        return forbidden("pilots cannot mint tokens");
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    let caller_tower = if auth.identity.role == TokenRole::Controller {
        if req.role != TokenRole::Pilot {
            return forbidden("controllers can only mint pilot tokens");
        }
        let own_tower = auth.identity.tower_id.as_deref();
        if req.agent_id.is_none() {
            let target_tower = req
                .tower_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if target_tower != own_tower {
                return forbidden("controllers can only mint pilot tokens for their own tower");
            }
            if req
                .flight_id
                .as_ref()
                .map(|f| f.as_str().trim())
                .filter(|s| !s.is_empty())
                .is_none()
            {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "bad_request",
                    "controller-minted pilot tokens require flight_id",
                );
            }
        } else if let Some(tid) = req
            .tower_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && Some(tid) != own_tower
        {
            return forbidden("controllers can only mint pilot tokens for their own tower");
        }
        own_tower
    } else {
        None
    };
    match store::mint_token_for_caller(&state.store, req, caller_tower) {
        Ok(resp) => (StatusCode::CREATED, Json(resp)).into_response(),
        Err(err) => map_store_err(err),
    }
}

pub fn revoke_and_close(
    store: &crate::store::Store,
    connections: &crate::connections::ConnectionRegistry,
    token_id: &str,
    actor: &crate::auth::AuthIdentity,
) -> Result<RevokeOutcome, crate::store::StoreError> {
    let outcome = store::revoke_token(store, token_id, actor)?;
    if matches!(outcome, RevokeOutcome::Revoked) {
        connections.close_token(token_id);
    }
    Ok(outcome)
}

pub async fn revoke_token(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(token_id): Path<String>,
) -> Response {
    if auth.identity.role == TokenRole::Pilot {
        return forbidden("pilots cannot revoke tokens");
    }
    match revoke_and_close(&state.store, &state.connections, &token_id, &auth.identity) {
        Ok(RevokeOutcome::Revoked) => StatusCode::NO_CONTENT.into_response(),
        Ok(RevokeOutcome::NotFound) => {
            api_error(StatusCode::NOT_FOUND, "not_found", "token not found")
        }
        Ok(RevokeOutcome::BootstrapProtected) => {
            forbidden("bootstrap human token cannot be revoked via API")
        }
        Ok(RevokeOutcome::Forbidden) => {
            forbidden("controllers can only revoke pilot tokens for their own tower")
        }
        Err(err) => map_store_err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::ControllerCheckoutUpdatedData;
    use airport_protocol::AgentId;

    #[test]
    fn controller_checkout_updated_visible_only_to_own_tower_controller() {
        let ev = ServerEvent {
            id: 0,
            event_type: EventType::ControllerCheckoutUpdated,
            tower_id: Some("tw_1".into()),
            at: 1,
            data: ServerEventData::ControllerCheckoutUpdated(ControllerCheckoutUpdatedData {
                tower_id: "tw_1".into(),
                checkout_path: "/wt/ctrl-1".into(),
                branch: Some("main".into()),
                head: Some("a".repeat(40)),
                target: Some("b".repeat(40)),
                ahead: 0,
                behind: 1,
                error_kind: None,
                seq: 1,
            }),
        };
        let id = |role: TokenRole, tower_id: Option<&str>| AuthIdentity {
            role,
            agent_id: None,
            tower_id: tower_id.map(Into::into),
            flight_id: None,
            flight_callsign: None,
            terminal_key: None,
        };
        let agent = AgentId::new("controller:tw_1");
        assert!(!event_visible_to(&ev, &id(TokenRole::Human, None), None));
        assert!(event_visible_to(
            &ev,
            &id(TokenRole::Controller, Some("tw_1")),
            Some(&agent)
        ));
        assert!(!event_visible_to(
            &ev,
            &id(TokenRole::Controller, Some("tw_2")),
            None
        ));
        assert!(!event_visible_to(
            &ev,
            &id(TokenRole::Pilot, Some("tw_1")),
            None
        ));
    }
}
