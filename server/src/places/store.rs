use crate::places::contract::{PatchPlaceSettingsRequest, PlaceSettings, PutPlaceSettingsRequest};
use crate::store::{Store, StoreError, internal, now_ms};
use rusqlite::{OptionalExtension, params};
use std::collections::HashSet;

pub const PLACES_DDL: &str = "
CREATE TABLE IF NOT EXISTS folder_settings (
    folder TEXT PRIMARY KEY,
    worktree_folder TEXT,
    extra_paths_json TEXT NOT NULL DEFAULT '[]',
    setup_command TEXT,
    updated_at INTEGER NOT NULL
);
";

const MAX_EXTRA_PATHS: usize = 64;
const MAX_SETUP_COMMAND_CHARS: usize = 4000;

fn has_control_or_line_sep(s: &str) -> bool {
    s.chars()
        .any(|c| c.is_control() || c == '\u{2028}' || c == '\u{2029}')
}

pub(crate) fn normalize_abs_folder(field: &str, raw: &str) -> Result<String, StoreError> {
    if raw.is_empty() || has_control_or_line_sep(raw) {
        return Err(StoreError::BadRequest(format!(
            "{field} must be a non-empty absolute path with no control characters"
        )));
    }
    if !raw.starts_with('/') {
        return Err(StoreError::BadRequest(format!(
            "{field} must be an absolute path"
        )));
    }
    let trimmed = raw.trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok("/".to_string());
    }
    for seg in trimmed[1..].split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(StoreError::BadRequest(format!(
                "{field} must be a normalized path without empty, '.' or '..' segments"
            )));
        }
    }
    Ok(trimmed.to_string())
}

fn normalize_worktree_folder(raw: Option<&str>) -> Result<Option<String>, StoreError> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let normalized = normalize_abs_folder("worktree_folder", s)?;
    if normalized == "/" {
        return Err(StoreError::BadRequest(
            "worktree_folder cannot be '/'".into(),
        ));
    }
    Ok(Some(normalized))
}

fn normalize_extra_paths(paths: &[String]) -> Result<Vec<String>, StoreError> {
    if paths.len() > MAX_EXTRA_PATHS {
        return Err(StoreError::BadRequest(format!(
            "extra_paths can contain at most {MAX_EXTRA_PATHS} entries"
        )));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(paths.len());
    for raw in paths {
        if raw.is_empty() || has_control_or_line_sep(raw) {
            return Err(StoreError::BadRequest(
                "each extra_paths entry must be non-empty with no control characters".into(),
            ));
        }
        if raw.starts_with('/') || raw.contains('\\') {
            return Err(StoreError::BadRequest(
                "each extra_paths entry must be a relative POSIX path".into(),
            ));
        }
        let trimmed = raw.trim_end_matches('/');
        if trimmed.is_empty() {
            return Err(StoreError::BadRequest(
                "each extra_paths entry must be a relative POSIX path".into(),
            ));
        }
        for seg in trimmed.split('/') {
            if seg.is_empty() || seg == "." || seg == ".." {
                return Err(StoreError::BadRequest(
                    "each extra_paths entry must not contain empty, '.' or '..' segments".into(),
                ));
            }
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    Ok(out)
}

fn normalize_setup_command(raw: Option<&str>) -> Result<Option<String>, StoreError> {
    let Some(s) = raw else {
        return Ok(None);
    };
    if s.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "setup_command must be non-empty when set (use null to clear)".into(),
        ));
    }
    if s.contains('\0') {
        return Err(StoreError::BadRequest(
            "setup_command must not contain NUL characters".into(),
        ));
    }
    if s.chars().count() > MAX_SETUP_COMMAND_CHARS {
        return Err(StoreError::BadRequest(format!(
            "setup_command must be at most {MAX_SETUP_COMMAND_CHARS} characters"
        )));
    }
    Ok(Some(s.to_string()))
}

fn row_to_place(r: &rusqlite::Row<'_>) -> rusqlite::Result<PlaceSettings> {
    let extra_json: String = r.get(2)?;
    let extra_paths: Vec<String> = serde_json::from_str(&extra_json).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(2, rusqlite::types::Type::Text, Box::new(e))
    })?;
    Ok(PlaceSettings {
        folder: r.get(0)?,
        worktree_folder: r.get(1)?,
        extra_paths,
        setup_command: r.get(3)?,
        updated_at: r.get(4)?,
    })
}

pub(crate) fn list_places_conn(
    conn: &rusqlite::Connection,
) -> Result<Vec<PlaceSettings>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT folder, worktree_folder, extra_paths_json, setup_command, updated_at
             FROM folder_settings ORDER BY folder ASC",
        )
        .map_err(internal)?;
    stmt.query_map([], row_to_place)
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)
}

pub fn list_places(store: &Store) -> Result<Vec<PlaceSettings>, StoreError> {
    store.with_conn(|conn| list_places_conn(conn))
}

fn matches_prefix(target: &str, prefix: &str) -> bool {
    target == prefix
        || prefix == "/"
        || (target.starts_with(prefix) && target.as_bytes().get(prefix.len()) == Some(&b'/'))
}

pub(crate) fn resolve_place_conn(
    conn: &rusqlite::Connection,
    raw_folder: &str,
) -> Result<Option<PlaceSettings>, StoreError> {
    let target = normalize_abs_folder("folder", raw_folder)?;
    let all = list_places_conn(conn)?;
    Ok(all
        .into_iter()
        .filter(|place| matches_prefix(&target, &place.folder))
        .max_by_key(|place| place.folder.len()))
}

pub fn resolve_place(store: &Store, raw_folder: &str) -> Result<Option<PlaceSettings>, StoreError> {
    store.with_conn(|conn| resolve_place_conn(conn, raw_folder))
}

pub fn put_place(store: &Store, req: PutPlaceSettingsRequest) -> Result<PlaceSettings, StoreError> {
    let folder = normalize_abs_folder("folder", &req.folder)?;
    let worktree_folder = normalize_worktree_folder(req.worktree_folder.as_deref())?;
    let extra_paths = normalize_extra_paths(&req.extra_paths)?;
    let setup_command = normalize_setup_command(req.setup_command.as_deref())?;
    if worktree_folder.is_none() && extra_paths.is_empty() && setup_command.is_none() {
        return Err(StoreError::BadRequest(
            "at least one of worktree_folder, extra_paths, or setup_command must be set".into(),
        ));
    }
    let extra_json = serde_json::to_string(&extra_paths).map_err(internal)?;
    let updated_at = now_ms();
    store.with_conn(|conn| {
        conn.execute(
            "INSERT INTO folder_settings (folder, worktree_folder, extra_paths_json, setup_command, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (folder) DO UPDATE SET
                 worktree_folder = excluded.worktree_folder,
                 extra_paths_json = excluded.extra_paths_json,
                 setup_command = excluded.setup_command,
                 updated_at = excluded.updated_at",
            params![folder, worktree_folder, extra_json, setup_command, updated_at],
        )
        .map_err(internal)?;
        Ok(PlaceSettings {
            folder,
            worktree_folder,
            extra_paths,
            setup_command,
            updated_at,
        })
    })
}

pub fn patch_place(
    store: &Store,
    req: PatchPlaceSettingsRequest,
) -> Result<PlaceSettings, StoreError> {
    let folder = normalize_abs_folder("folder", &req.folder)?;
    let clear_wt = req.clear_worktree_folder == Some(true);
    let clear_setup = req.clear_setup_command == Some(true);
    if req.worktree_folder.is_some() && clear_wt {
        return Err(StoreError::BadRequest(
            "cannot combine worktree_folder and clear_worktree_folder".into(),
        ));
    }
    if req.setup_command.is_some() && clear_setup {
        return Err(StoreError::BadRequest(
            "cannot combine setup_command and clear_setup_command".into(),
        ));
    }
    if req.worktree_folder.is_none()
        && !clear_wt
        && req.extra_paths.is_none()
        && req.setup_command.is_none()
        && !clear_setup
    {
        return Err(StoreError::BadRequest(
            "at least one setting change must be provided".into(),
        ));
    }
    let next_wt = match req.worktree_folder.as_deref() {
        Some(v) => Some(normalize_worktree_folder(Some(v))?),
        None if clear_wt => Some(None),
        None => None,
    };
    let next_extra = match req.extra_paths.as_deref() {
        Some(v) => Some(normalize_extra_paths(v)?),
        None => None,
    };
    let next_setup = match req.setup_command.as_deref() {
        Some(v) => Some(normalize_setup_command(Some(v))?),
        None if clear_setup => Some(None),
        None => None,
    };
    let updated_at = now_ms();
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let existing = tx
            .query_row(
                "SELECT folder, worktree_folder, extra_paths_json, setup_command, updated_at
                 FROM folder_settings WHERE folder = ?1",
                params![folder],
                row_to_place,
            )
            .optional()
            .map_err(internal)?;
        let had_existing = existing.is_some();
        let (cur_wt, cur_extra, cur_setup) = match existing {
            Some(p) => (p.worktree_folder, p.extra_paths, p.setup_command),
            None => (None, Vec::new(), None),
        };
        let worktree_folder = next_wt.unwrap_or(cur_wt);
        let extra_paths = next_extra.unwrap_or(cur_extra);
        let setup_command = next_setup.unwrap_or(cur_setup);
        if worktree_folder.is_none() && extra_paths.is_empty() && setup_command.is_none() {
            let msg = if had_existing {
                format!(
                    "no place settings would remain for {folder}; use `airport place remove {folder}` to remove them"
                )
            } else {
                format!(
                    "no place settings exist for {folder}; give at least one setting to save"
                )
            };
            return Err(StoreError::BadRequest(msg));
        }
        let extra_json = serde_json::to_string(&extra_paths).map_err(internal)?;
        tx.execute(
            "INSERT INTO folder_settings (folder, worktree_folder, extra_paths_json, setup_command, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (folder) DO UPDATE SET
                 worktree_folder = excluded.worktree_folder,
                 extra_paths_json = excluded.extra_paths_json,
                 setup_command = excluded.setup_command,
                 updated_at = excluded.updated_at",
            params![folder, worktree_folder, extra_json, setup_command, updated_at],
        )
        .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(PlaceSettings {
            folder,
            worktree_folder,
            extra_paths,
            setup_command,
            updated_at,
        })
    })
}

pub fn delete_place(store: &Store, raw_folder: &str) -> Result<(), StoreError> {
    let folder = normalize_abs_folder("folder", raw_folder)?;
    store.with_conn(|conn| {
        let changed = conn
            .execute(
                "DELETE FROM folder_settings WHERE folder = ?1",
                params![folder],
            )
            .map_err(internal)?;
        if changed == 0 {
            return Err(StoreError::NotFound(format!(
                "no place settings for '{folder}'"
            )));
        }
        Ok(())
    })
}
