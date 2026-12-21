use crate::auth::contract::{
    AuthIdentity, MintTokenRequest, MintTokenResponse, TokenRecord, TokenRole,
};
use crate::store::{Store, StoreError, now_ms, set_mode};
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::Path;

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
    home_dir: &Path,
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
        if !human_token_path.exists() {
            let old_path = home_dir.join("human-token");
            if old_path != human_token_path && old_path.exists() {
                eprintln!(
                    "airport-server: person token file missing at {} (found old file at {}); run `airport install` to move it",
                    human_token_path.display(),
                    old_path.display()
                );
            } else {
                eprintln!(
                    "airport-server: person token file missing at {}; run `airport install` to move it from the server home",
                    human_token_path.display()
                );
            }
        }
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
    store.with_conn(|conn| {
        conn.query_row(
            "SELECT token_id, role, tower_id, flight_id, terminal_key
             FROM tokens WHERE token_hash = ?1 AND revoked_at IS NULL",
            params![hash],
            |r| {
                Ok(StoredAuth {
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
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT token_id, role, tower_id, flight_id, terminal_key, created_at
                 FROM tokens WHERE revoked_at IS NULL AND is_session = 0
                 ORDER BY created_at ASC, token_id ASC",
            )
            .map_err(internal)?;
        let rows = stmt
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
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(rows)
    })
}

fn non_empty_opt(v: Option<String>) -> Option<String> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

pub fn mint_token(store: &Store, req: MintTokenRequest) -> Result<MintTokenResponse, StoreError> {
    if let Some(raw) = req.tower_id.as_deref() {
        crate::identifiers::validate_tower_identifier("tower_id", raw)
            .map_err(StoreError::BadRequest)?;
    }
    if let Some(raw) = req.flight_id.as_deref() {
        crate::identifiers::validate_agent_identifier("flight_id", raw)
            .map_err(StoreError::BadRequest)?;
    }
    if let Some(raw) = req.terminal_key.as_deref() {
        crate::identifiers::validate_terminal_key("terminal_key", raw)
            .map_err(StoreError::BadRequest)?;
    }
    let tower_id = non_empty_opt(req.tower_id);
    let flight_id = non_empty_opt(req.flight_id);
    let terminal_key = non_empty_opt(req.terminal_key);
    match req.role {
        TokenRole::Human if tower_id.is_some() || flight_id.is_some() || terminal_key.is_some() => {
            return Err(StoreError::BadRequest(
                "human tokens must not set tower_id, flight_id, or terminal_key".into(),
            ));
        }
        TokenRole::Controller | TokenRole::Pilot
            if tower_id.is_none() || terminal_key.is_none() =>
        {
            return Err(StoreError::BadRequest(
                "controller and pilot tokens require tower_id and terminal_key".into(),
            ));
        }
        _ => {}
    }

    let tokens_dir = store.home_dir().join("tokens");
    std::fs::create_dir_all(&tokens_dir).map_err(internal)?;
    set_mode(&tokens_dir, 0o700).map_err(internal)?;
    let token_id = format!("tok_{}", random_hex(8).map_err(internal)?);
    let raw = random_hex(32).map_err(internal)?;
    let file_path = tokens_dir.join(format!("{token_id}.tok"));
    write_secret_file(&file_path, &raw, false).map_err(internal)?;
    let file_str = file_path.to_string_lossy().to_string();

    if let Err(err) = store.with_conn(|conn| {
        if let Some(tid) = tower_id.as_deref() {
            crate::agents::towers::store::require_tower_not_ended(conn, tid)?;
        }
        conn.execute(
            "INSERT INTO tokens (token_id, token_hash, role, tower_id, flight_id, terminal_key, token_file, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                token_id,
                sha256_hex(&raw),
                role_to_str(req.role),
                tower_id,
                flight_id,
                terminal_key,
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
        terminal_key,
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
                "SELECT is_bootstrap, role, tower_id, token_file FROM tokens WHERE token_id = ?1 AND revoked_at IS NULL",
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
            "UPDATE towers SET workspace_id = NULL
             WHERE id IN (SELECT tower_id FROM folder_claims WHERE token_id = ?1)",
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

/// Revokes every active pilot token minted for `(tower_id, flight_id)` and unlinks its token file.
pub fn revoke_flight_tokens(
    store: &Store,
    tower_id: &str,
    flight_id: &str,
) -> Result<usize, StoreError> {
    let files: Vec<Option<String>> = store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let mut stmt = tx
            .prepare(
                "SELECT token_file FROM tokens
                 WHERE role = 'pilot' AND tower_id = ?1 AND flight_id = ?2 AND revoked_at IS NULL",
            )
            .map_err(internal)?;
        let files = stmt
            .query_map(params![tower_id, flight_id], |r| r.get(0))
            .map_err(internal)?
            .collect::<Result<Vec<Option<String>>, _>>()
            .map_err(internal)?;
        drop(stmt);
        tx.execute(
            "UPDATE tokens SET revoked_at = ?1
             WHERE role = 'pilot' AND tower_id = ?2 AND flight_id = ?3 AND revoked_at IS NULL",
            params![now_ms(), tower_id, flight_id],
        )
        .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(files)
    })?;
    let count = files.len();
    for path in files.into_iter().flatten() {
        let _ = std::fs::remove_file(path);
    }
    Ok(count)
}
