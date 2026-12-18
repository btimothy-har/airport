use crate::contract::{
    AuthIdentity, EventType, MintTokenRequest, MintTokenResponse, ServerEvent, ServerEventData,
    TokenListResponse, TokenRecord, TokenRole, api_error,
};
use crate::routes::AppState;
use crate::store::{now_ms, set_mode};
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
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::Path as FsPath;

pub const TOKENS_DDL: &str = "
CREATE TABLE IF NOT EXISTS tokens (
    token_id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('human', 'controller', 'pilot')),
    tower_id TEXT,
    flight_id TEXT,
    terminal_key TEXT,
    token_file TEXT,
    is_bootstrap INTEGER NOT NULL DEFAULT 0,
    is_session INTEGER NOT NULL DEFAULT 0,
    link_used_at INTEGER,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL
);";

#[derive(Debug, Clone)]
pub struct AuthUser {
    pub token_id: String,
    pub identity: AuthIdentity,
}

fn internal_err(e: impl std::fmt::Display) -> Response {
    api_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal_error",
        e.to_string(),
    )
}

fn forbidden(msg: &str) -> Response {
    api_error(StatusCode::FORBIDDEN, "forbidden", msg)
}

fn unauthorized(msg: &str) -> Response {
    api_error(StatusCode::UNAUTHORIZED, "unauthorized", msg)
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn random_hex(num_bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; num_bytes];
    getrandom::getrandom(&mut buf).map_err(|e| format!("csprng: {e}"))?;
    Ok(hex_encode(&buf))
}

pub fn sha256_hex(input: &str) -> String {
    hex_encode(&Sha256::digest(input.as_bytes()))
}

fn role_to_str(role: TokenRole) -> &'static str {
    match role {
        TokenRole::Human => "human",
        TokenRole::Controller => "controller",
        TokenRole::Pilot => "pilot",
    }
}

fn str_to_role(s: &str) -> rusqlite::Result<TokenRole> {
    match s {
        "human" => Ok(TokenRole::Human),
        "controller" => Ok(TokenRole::Controller),
        "pilot" => Ok(TokenRole::Pilot),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "role".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn write_new_0600(path: &FsPath, data: &[u8]) -> Result<(), String> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(path)
        .map_err(|e| format!("create {}: {e}", path.display()))?;
    f.write_all(data)
        .map_err(|e| format!("write {}: {e}", path.display()))?;
    set_mode(path, 0o600)
}

fn write_secret_file(path: &FsPath, secret: &str, atomic_replace: bool) -> Result<(), String> {
    let payload = format!("{secret}\n");
    if atomic_replace {
        let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
        write_new_0600(&tmp, payload.as_bytes())?;
        std::fs::rename(&tmp, path).map_err(|e| format!("rename {}: {e}", path.display()))
    } else {
        write_new_0600(path, payload.as_bytes())
    }
}

pub fn ensure_bootstrap_human_token(conn: &Connection, home_dir: &FsPath) -> Result<(), String> {
    let exists: Option<String> = conn
        .query_row(
            "SELECT token_id FROM tokens WHERE is_bootstrap = 1 AND revoked_at IS NULL LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("check bootstrap token: {e}"))?;
    if exists.is_some() {
        return Ok(());
    }
    let token_id = format!("tok_{}", random_hex(8)?);
    let raw = random_hex(32)?;
    let file_path = home_dir.join("human-token");
    write_secret_file(&file_path, &raw, true)?;
    conn.execute(
        "INSERT INTO tokens (token_id, token_hash, role, token_file, is_bootstrap, is_session, created_at)
         VALUES (?1, ?2, 'human', ?3, 1, 0, ?4)",
        params![token_id, sha256_hex(&raw), file_path.to_string_lossy().to_string(), now_ms()],
    )
    .map_err(|e| format!("insert bootstrap token: {e}"))?;
    Ok(())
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

fn lookup_token(state: &AppState, raw: &str) -> Result<Option<AuthUser>, Response> {
    let conn = state.store.conn.lock().map_err(internal_err)?;
    conn.query_row(
        "SELECT token_id, role, tower_id, flight_id, terminal_key
         FROM tokens WHERE token_hash = ?1 AND revoked_at IS NULL",
        params![sha256_hex(raw)],
        |r| {
            Ok(AuthUser {
                token_id: r.get(0)?,
                identity: AuthIdentity {
                    role: str_to_role(&r.get::<_, String>(1)?)?,
                    tower_id: r.get(2)?,
                    flight_id: r.get(3)?,
                    terminal_key: r.get(4)?,
                },
            })
        },
    )
    .optional()
    .map_err(internal_err)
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
            return lookup_token(state, raw)?.ok_or_else(|| unauthorized("invalid bearer token"));
        }
        if let Some(cookie_tok) = extract_cookie(&parts.headers, "airport_session") {
            if !matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS) {
                check_same_origin(&parts.headers)?;
            }
            return lookup_token(state, &cookie_tok)?
                .ok_or_else(|| unauthorized("invalid session cookie"));
        }
        Err(unauthorized("authentication required"))
    }
}

pub fn event_visible_to(ev: &ServerEvent, id: &AuthIdentity) -> bool {
    if ev.event_type == EventType::Resync {
        return true;
    }
    match id.role {
        TokenRole::Human => true,
        TokenRole::Controller => ev.tower_id.as_deref() == id.tower_id.as_deref(),
        TokenRole::Pilot => matches!(
            &ev.data,
            ServerEventData::DeliveryCreated(d)
                if Some(d.terminal_key.as_str()) == id.terminal_key.as_deref()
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
    auth_cookie_inner(&state, method, query).unwrap_or_else(|r| r)
}

fn auth_cookie_inner(
    state: &AppState,
    method: Method,
    query: AuthQuery,
) -> Result<Response, Response> {
    if method == Method::HEAD {
        return Err(api_error(
            StatusCode::METHOD_NOT_ALLOWED,
            "method_not_allowed",
            "HEAD is not allowed on /auth",
        ));
    }
    let raw = query
        .t
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| unauthorized("missing token"))?;
    let now = now_ms();
    let session_id = format!("tok_{}", random_hex(8).map_err(internal_err)?);
    let session_raw = random_hex(32).map_err(internal_err)?;

    let mut conn = state.store.conn.lock().map_err(internal_err)?;
    let tx = conn.transaction().map_err(internal_err)?;
    let (consumed_id, is_bootstrap, consumed_file): (String, i64, Option<String>) = tx
        .query_row(
            "SELECT token_id, is_bootstrap, token_file FROM tokens
             WHERE token_hash = ?1 AND role = 'human' AND revoked_at IS NULL AND link_used_at IS NULL",
            params![sha256_hex(raw)],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(internal_err)?
        .ok_or_else(|| unauthorized("invalid or used sign-in link"))?;
    let changed = tx
        .execute(
            "UPDATE tokens SET link_used_at = ?1, revoked_at = CASE WHEN is_bootstrap = 0 THEN ?1 ELSE revoked_at END
             WHERE token_id = ?2 AND link_used_at IS NULL AND revoked_at IS NULL",
            params![now, consumed_id],
        )
        .map_err(internal_err)?;
    if changed != 1 {
        return Err(unauthorized("invalid or used sign-in link"));
    }
    tx.execute(
        "INSERT INTO tokens (token_id, token_hash, role, is_bootstrap, is_session, link_used_at, created_at)
         VALUES (?1, ?2, 'human', 0, 1, ?3, ?3)",
        params![session_id, sha256_hex(&session_raw), now],
    )
    .map_err(internal_err)?;
    tx.commit().map_err(internal_err)?;
    drop(conn);
    if is_bootstrap == 0
        && let Some(path) = consumed_file
    {
        let _ = std::fs::remove_file(path);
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
    Ok(resp)
}

pub async fn auth_me(auth: AuthUser) -> Response {
    (StatusCode::OK, Json(auth.identity)).into_response()
}

pub async fn auth_logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Some(cookie_tok) = extract_cookie(&headers, "airport_session") {
        if let Err(resp) = check_same_origin(&headers) {
            return resp;
        }
        if let Ok(conn) = state.store.conn.lock() {
            let _ = conn.execute(
                "UPDATE tokens SET revoked_at = ?1 WHERE token_hash = ?2 AND is_session = 1 AND revoked_at IS NULL",
                params![now_ms(), sha256_hex(&cookie_tok)],
            );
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
    list_tokens_inner(&state, &auth).unwrap_or_else(|r| r)
}

fn list_tokens_inner(state: &AppState, auth: &AuthUser) -> Result<Response, Response> {
    if auth.identity.role != TokenRole::Human {
        return Err(forbidden("human role required"));
    }
    let conn = state.store.conn.lock().map_err(internal_err)?;
    let mut stmt = conn
        .prepare(
            "SELECT token_id, role, tower_id, flight_id, terminal_key, created_at
             FROM tokens WHERE revoked_at IS NULL AND is_session = 0
             ORDER BY created_at ASC, token_id ASC",
        )
        .map_err(internal_err)?;
    let tokens = stmt
        .query_map([], |r| {
            Ok(TokenRecord {
                token_id: r.get(0)?,
                role: str_to_role(&r.get::<_, String>(1)?)?,
                tower_id: r.get(2)?,
                flight_id: r.get(3)?,
                terminal_key: r.get(4)?,
                created_at: r.get(5)?,
            })
        })
        .map_err(internal_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal_err)?;
    Ok((StatusCode::OK, Json(TokenListResponse { tokens })).into_response())
}

fn non_empty_opt(v: Option<String>) -> Option<String> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

pub async fn mint_token(
    State(state): State<AppState>,
    auth: AuthUser,
    payload: Result<Json<MintTokenRequest>, JsonRejection>,
) -> Response {
    mint_token_inner(&state, &auth, payload).unwrap_or_else(|r| r)
}

fn mint_token_inner(
    state: &AppState,
    auth: &AuthUser,
    payload: Result<Json<MintTokenRequest>, JsonRejection>,
) -> Result<Response, Response> {
    if auth.identity.role != TokenRole::Human {
        return Err(forbidden("human role required"));
    }
    let Json(req) = payload
        .map_err(|err| api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()))?;
    let tower_id = non_empty_opt(req.tower_id);
    let flight_id = non_empty_opt(req.flight_id);
    let terminal_key = non_empty_opt(req.terminal_key);
    match req.role {
        TokenRole::Human if tower_id.is_some() || flight_id.is_some() || terminal_key.is_some() => {
            return Err(api_error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                "human tokens must not set tower_id, flight_id, or terminal_key",
            ));
        }
        TokenRole::Controller | TokenRole::Pilot
            if tower_id.is_none() || terminal_key.is_none() =>
        {
            return Err(api_error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                "controller and pilot tokens require tower_id and terminal_key",
            ));
        }
        _ => {}
    }

    let tokens_dir = state.store.home_dir.join("tokens");
    std::fs::create_dir_all(&tokens_dir).map_err(internal_err)?;
    set_mode(&tokens_dir, 0o700).map_err(internal_err)?;
    let token_id = format!("tok_{}", random_hex(8).map_err(internal_err)?);
    let raw = random_hex(32).map_err(internal_err)?;
    let file_path = tokens_dir.join(format!("{token_id}.tok"));
    write_secret_file(&file_path, &raw, false).map_err(internal_err)?;
    let file_str = file_path.to_string_lossy().to_string();
    let conn = state.store.conn.lock().map_err(|e| {
        let _ = std::fs::remove_file(&file_path);
        internal_err(e)
    })?;
    conn.execute(
        "INSERT INTO tokens (token_id, token_hash, role, tower_id, flight_id, terminal_key, token_file, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![token_id, sha256_hex(&raw), role_to_str(req.role), tower_id, flight_id, terminal_key, file_str, now_ms()],
    )
    .map_err(|e| {
        let _ = std::fs::remove_file(&file_path);
        internal_err(e)
    })?;
    Ok((
        StatusCode::CREATED,
        Json(MintTokenResponse {
            token_id,
            token_file: file_str,
            role: req.role,
            terminal_key,
        }),
    )
        .into_response())
}

pub async fn revoke_token(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(token_id): Path<String>,
) -> Response {
    revoke_token_inner(&state, &auth, &token_id).unwrap_or_else(|r| r)
}

fn revoke_token_inner(
    state: &AppState,
    auth: &AuthUser,
    token_id: &str,
) -> Result<Response, Response> {
    if auth.identity.role != TokenRole::Human {
        return Err(forbidden("human role required"));
    }
    let conn = state.store.conn.lock().map_err(internal_err)?;
    let (is_bootstrap, token_file): (i64, Option<String>) = conn
        .query_row(
            "SELECT is_bootstrap, token_file FROM tokens WHERE token_id = ?1 AND revoked_at IS NULL",
            params![token_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(internal_err)?
        .ok_or_else(|| api_error(StatusCode::NOT_FOUND, "not_found", "token not found"))?;
    if is_bootstrap != 0 {
        return Err(forbidden("bootstrap human token cannot be revoked via API"));
    }
    conn.execute(
        "UPDATE tokens SET revoked_at = ?1 WHERE token_id = ?2",
        params![now_ms(), token_id],
    )
    .map_err(internal_err)?;
    drop(conn);
    if let Some(path) = token_file {
        let _ = std::fs::remove_file(path);
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}
