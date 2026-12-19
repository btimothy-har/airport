use crate::places::contract::{PlaceSettings, PutPlaceSettingsRequest};
use crate::store::{Store, StoreError, internal, now_ms};
use rusqlite::params;
use std::collections::HashSet;

pub const PLACES_DDL: &str = "
CREATE TABLE IF NOT EXISTS place_settings (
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

pub fn list_places(store: &Store) -> Result<Vec<PlaceSettings>, StoreError> {
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT folder, worktree_folder, extra_paths_json, setup_command, updated_at
                 FROM place_settings ORDER BY folder ASC",
            )
            .map_err(internal)?;
        stmt.query_map([], row_to_place)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)
    })
}

fn matches_prefix(target: &str, prefix: &str) -> bool {
    target == prefix
        || prefix == "/"
        || (target.starts_with(prefix) && target.as_bytes().get(prefix.len()) == Some(&b'/'))
}

pub fn resolve_place(store: &Store, raw_folder: &str) -> Result<Option<PlaceSettings>, StoreError> {
    let target = normalize_abs_folder("folder", raw_folder)?;
    let all = list_places(store)?;
    Ok(all
        .into_iter()
        .filter(|place| matches_prefix(&target, &place.folder))
        .max_by_key(|place| place.folder.len()))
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
            "INSERT INTO place_settings (folder, worktree_folder, extra_paths_json, setup_command, updated_at)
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

pub fn delete_place(store: &Store, raw_folder: &str) -> Result<(), StoreError> {
    let folder = normalize_abs_folder("folder", raw_folder)?;
    store.with_conn(|conn| {
        let changed = conn
            .execute(
                "DELETE FROM place_settings WHERE folder = ?1",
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
