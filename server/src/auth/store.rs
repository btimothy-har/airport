use crate::auth::contract::{
    AuthIdentity, MintTokenRequest, MintTokenResponse, TokenRecord, TokenRole,
};
use crate::auth::resolve::{
    TOKEN_IDENTITY_SELECT, identity_from_cols, resolve_mint_target, str_to_role,
};
use crate::store::{Store, StoreError, now_ms, set_mode};
use airport_protocol::FlightId;
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::Path;

pub const TOKENS_DDL: &str = "
CREATE TABLE IF NOT EXISTS tokens (
    token_id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('human', 'controller', 'pilot')),
    agent_id TEXT REFERENCES agents(id) ON DELETE RESTRICT,
    token_file TEXT,
    is_bootstrap INTEGER NOT NULL DEFAULT 0,
    is_session INTEGER NOT NULL DEFAULT 0,
    link_used_at INTEGER,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL,
    CHECK ((role = 'human' AND agent_id IS NULL) OR (role IN ('controller', 'pilot') AND agent_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_tokens_agent_id ON tokens (agent_id) WHERE agent_id IS NOT NULL;";
pub type RevokedTokens = Vec<(String, Option<String>)>;

#[derive(Debug, Clone)]
pub struct StoredAuth {
    pub token_id: String,
    pub identity: AuthIdentity,
}

#[derive(Debug)]
pub enum RevokeOutcome {
    Revoked,
    NotFound,
    BootstrapProtected,
    Forbidden,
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

fn internal(e: impl std::fmt::Display) -> StoreError {
    StoreError::Internal(e.to_string())
}

fn write_new_0600(path: &Path, data: &[u8]) -> Result<(), String> {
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
        .map_err(|e| format!("write {}: {e}", path.display()))
}

fn write_secret_file(path: &Path, secret: &str, atomic_replace: bool) -> Result<(), String> {
    let payload = format!("{secret}\n");
    if atomic_replace {
        let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
        write_new_0600(&tmp, payload.as_bytes())?;
        std::fs::rename(&tmp, path).map_err(|e| format!("rename {}: {e}", path.display()))
    } else {
        write_new_0600(path, payload.as_bytes())
    }
}

pub fn ensure_bootstrap_human_token(
    conn: &Connection,
    human_token_path: &Path,
    tighten_parent: bool,
) -> Result<(), String> {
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
    if let Some(parent) = human_token_path.parent()
        && !parent.as_os_str().is_empty()
    {
        let parent_existed = parent.exists();
        std::fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
        if tighten_parent || !parent_existed {
            crate::store::set_mode(parent, 0o700)?;
        }
    }
    let token_id = format!("tok_{}", random_hex(8)?);
    let raw = random_hex(32)?;
    if let Err(err) = write_secret_file(human_token_path, &raw, false) {
        if human_token_path.exists() {
            return Err(format!(
                "a person token already exists at {} for another database: move it aside or set AIRPORT_ADMIN_TOKEN_FILE",
                human_token_path.display()
            ));
        }
        return Err(err);
    }
    conn.execute(
        "INSERT INTO tokens (token_id, token_hash, role, token_file, is_bootstrap, is_session, created_at)
         VALUES (?1, ?2, 'human', ?3, 1, 0, ?4)",
        params![
            token_id,
            sha256_hex(&raw),
            human_token_path.to_string_lossy().to_string(),
            now_ms()
        ],
    )
    .map_err(|e| format!("insert bootstrap token: {e}"))?;
    Ok(())
}

pub fn lookup_token(store: &Store, raw: &str) -> Result<Option<StoredAuth>, StoreError> {
    let hash = sha256_hex(raw);
    let sql = format!(
        "{TOKEN_IDENTITY_SELECT} WHERE t.token_hash = ?1 AND t.revoked_at IS NULL AND (t.role != 'pilot' OR fs.status = 'open')"
    );
    store.with_conn(|conn| {
        conn.query_row(&sql, params![hash], |r| {
            let role = str_to_role(&r.get::<_, String>(1)?)?;
            Ok(StoredAuth {
                token_id: r.get(0)?,
                identity: identity_from_cols(
                    role,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ),
            })
        })
        .optional()
        .map_err(internal)
    })
}

pub fn token_is_active(store: &Store, token_id: &str) -> Result<bool, StoreError> {
    store.with_conn(|conn| {
        conn.query_row(
            "SELECT 1 FROM tokens WHERE token_id = ?1 AND revoked_at IS NULL",
            params![token_id],
            |_| Ok(()),
        )
        .optional()
        .map(|row| row.is_some())
        .map_err(internal)
    })
}

pub fn exchange_one_time_link(
    store: &Store,
    raw: &str,
) -> Result<Option<(String, Option<String>)>, StoreError> {
    let now = now_ms();
    let session_id = format!("tok_{}", random_hex(8).map_err(internal)?);
    let session_raw = random_hex(32).map_err(internal)?;
    let hash = sha256_hex(raw);
    let session_hash = sha256_hex(&session_raw);

    let consumed = store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let row: Option<(String, i64, Option<String>)> = tx
            .query_row(
                "UPDATE tokens
                 SET link_used_at = ?1, revoked_at = CASE WHEN is_bootstrap = 0 THEN ?1 ELSE revoked_at END
                 WHERE token_hash = ?2 AND role = 'human' AND revoked_at IS NULL AND link_used_at IS NULL
                 RETURNING token_id, is_bootstrap, token_file",
                params![now, hash],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(internal)?;
        let Some((consumed_id, is_bootstrap, consumed_file)) = row else {
            return Ok(None);
        };
        tx.execute(
            "INSERT INTO tokens (token_id, token_hash, role, is_bootstrap, is_session, link_used_at, created_at)
             VALUES (?1, ?2, 'human', 0, 1, ?3, ?3)",
            params![session_id, session_hash, now],
        )
        .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(Some((consumed_id, is_bootstrap, consumed_file)))
    })?;

    let Some((consumed_id, is_bootstrap, consumed_file)) = consumed else {
        return Ok(None);
    };
    let revoked_link_id = if is_bootstrap == 0 {
        if let Some(path) = consumed_file {
            let _ = std::fs::remove_file(path);
        }
        Some(consumed_id)
    } else {
        None
    };
    Ok(Some((session_raw, revoked_link_id)))
}

pub fn revoke_cookie_session(store: &Store, raw: &str) -> Option<String> {
    let hash = sha256_hex(raw);
    store
        .with_conn(|conn| {
            conn.query_row(
                "UPDATE tokens SET revoked_at = ?1
                 WHERE token_hash = ?2 AND is_session = 1 AND revoked_at IS NULL
                 RETURNING token_id",
                params![now_ms(), hash],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(internal)
        })
        .ok()
        .flatten()
}

pub fn list_tokens(store: &Store) -> Result<Vec<TokenRecord>, StoreError> {
    let sql = format!(
        "{TOKEN_IDENTITY_SELECT} WHERE t.revoked_at IS NULL AND t.is_session = 0 ORDER BY t.created_at ASC, t.token_id ASC"
    );
    store.with_conn(|conn| {
        let mut stmt = conn.prepare(&sql).map_err(internal)?;
        let rows = stmt
            .query_map([], |r| {
                let role = str_to_role(&r.get::<_, String>(1)?)?;
                let id =
                    identity_from_cols(role, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?);
                Ok(TokenRecord {
                    token_id: r.get(0)?,
                    role: id.role,
                    agent_id: id.agent_id,
                    tower_id: id.tower_id,
                    flight_id: id.flight_id,
                    flight_callsign: id.flight_callsign,
                    terminal_key: id.terminal_key,
                    created_at: r.get(7)?,
                })
            })
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(rows)
    })
}

pub fn mint_token(store: &Store, req: MintTokenRequest) -> Result<MintTokenResponse, StoreError> {
    mint_token_for_caller(store, req, None)
}

pub fn mint_token_for_caller(
    store: &Store,
    req: MintTokenRequest,
    caller_tower: Option<&str>,
) -> Result<MintTokenResponse, StoreError> {
    let target = store.with_conn(|conn| resolve_mint_target(conn, &req, caller_tower))?;

    let tokens_dir = store.home_dir().join("tokens");
    std::fs::create_dir_all(&tokens_dir).map_err(internal)?;
    set_mode(&tokens_dir, 0o700).map_err(internal)?;
    let token_id = format!("tok_{}", random_hex(8).map_err(internal)?);
    let raw = random_hex(32).map_err(internal)?;
    let file_path = tokens_dir.join(format!("{token_id}.tok"));
    write_secret_file(&file_path, &raw, false).map_err(internal)?;
    let file_str = file_path.to_string_lossy().to_string();

    if let Err(err) = store.with_conn(|conn| {
        let target = resolve_mint_target(conn, &req, caller_tower)?;
        conn.execute(
            "INSERT INTO tokens (token_id, token_hash, role, agent_id, token_file, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                token_id,
                sha256_hex(&raw),
                role_to_str(req.role),
                target
                    .agent_id
                    .as_ref()
                    .map(airport_protocol::AgentId::as_str),
                file_str,
                now_ms()
            ],
        )
        .map_err(internal)
    }) {
        let _ = std::fs::remove_file(&file_path);
        return Err(err);
    }

    Ok(MintTokenResponse {
        token_id,
        token_file: file_str,
        role: req.role,
        agent_id: target.agent_id,
        terminal_key: target.terminal_key,
    })
}

pub fn revoke_token(
    store: &Store,
    token_id: &str,
    caller: &AuthIdentity,
) -> Result<RevokeOutcome, StoreError> {
    let removed_file = store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let row: Option<(i64, String, Option<String>, Option<String>)> = tx
            .query_row(
                "SELECT t.is_bootstrap, t.role, a.tower_id, t.token_file
                 FROM tokens t
                 LEFT JOIN agents a ON a.id = t.agent_id
                 WHERE t.token_id = ?1 AND t.revoked_at IS NULL",
                params![token_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(internal)?;
        let Some((is_bootstrap, role, target_tower, token_file)) = row else {
            return Ok(Err(RevokeOutcome::NotFound));
        };
        if is_bootstrap != 0 {
            return Ok(Err(RevokeOutcome::BootstrapProtected));
        }
        if caller.role == TokenRole::Controller
            && (role != "pilot" || target_tower.as_deref() != caller.tower_id.as_deref())
        {
            return Ok(Err(RevokeOutcome::Forbidden));
        }
        tx.execute(
            "UPDATE tokens SET revoked_at = ?1 WHERE token_id = ?2",
            params![now_ms(), token_id],
        )
        .map_err(internal)?;
        tx.execute(
            "UPDATE tower_state SET workspace_id = NULL
             WHERE tower_id IN (SELECT tower_id FROM folder_claims WHERE token_id = ?1)",
            params![token_id],
        )
        .map_err(internal)?;
        tx.execute(
            "DELETE FROM folder_claims WHERE token_id = ?1",
            params![token_id],
        )
        .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(Ok(token_file))
    })?;

    match removed_file {
        Ok(file) => {
            if let Some(path) = file {
                let _ = std::fs::remove_file(path);
            }
            Ok(RevokeOutcome::Revoked)
        }
        Err(outcome) => Ok(outcome),
    }
}

/// Revokes every active pilot token minted for `flight_id` inside `tx` and returns
/// `(token_id, token_file)` pairs for post-commit stream shutdown and file unlinking.
pub(crate) fn revoke_flight_tokens_tx(
    tx: &rusqlite::Transaction<'_>,
    flight_id: &FlightId,
    now: i64,
) -> Result<Vec<(String, Option<String>)>, StoreError> {
    let mut stmt = tx
        .prepare(
            "UPDATE tokens SET revoked_at = ?1
             WHERE role = 'pilot'
               AND agent_id IN (SELECT id FROM agents WHERE flight_id = ?2 AND kind = 'pilot')
               AND revoked_at IS NULL
             RETURNING token_id, token_file",
        )
        .map_err(internal)?;
    let rows = stmt
        .query_map(params![now, flight_id.as_str()], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .map_err(internal)?
        .collect::<Result<Vec<(String, Option<String>)>, _>>()
        .map_err(internal)?;
    Ok(rows)
}

/// Revokes every active token minted for agents of `tower_id` inside `tx` and returns
/// `(token_id, token_file)` pairs for post-commit stream shutdown and file unlinking.
pub(crate) fn revoke_tower_tokens_tx(
    tx: &rusqlite::Transaction<'_>,
    tower_id: &str,
    now: i64,
) -> Result<Vec<(String, Option<String>)>, StoreError> {
    let mut stmt = tx
        .prepare(
            "UPDATE tokens SET revoked_at = ?1
             WHERE agent_id IN (SELECT id FROM agents WHERE tower_id = ?2)
               AND revoked_at IS NULL
             RETURNING token_id, token_file",
        )
        .map_err(internal)?;
    let rows = stmt
        .query_map(params![now, tower_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(internal)?
        .collect::<Result<Vec<(String, Option<String>)>, _>>()
        .map_err(internal)?;
    Ok(rows)
}
