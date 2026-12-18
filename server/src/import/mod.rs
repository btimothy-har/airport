mod archive;
mod files;
mod proof;
mod tickets;

use crate::scratchpad::store::MAX_IMPORT_ID;
use crate::store::initialize_import_schema;
use rusqlite::{Connection, OpenFlags};
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub struct ImportReport {
    pub proof: String,
    pub warnings: Vec<String>,
}

pub fn migrate(
    mut args: impl Iterator<Item = OsString>,
    server_home: Option<PathBuf>,
) -> Result<ImportReport, String> {
    const USAGE: &str = "usage: airport migrate --from <copy-dir> --to <new-db-path>";
    let (mut from, mut to) = (None, None);
    while let Some(flag) = args.next() {
        let slot = match flag.to_str() {
            Some("--from") if from.is_none() => &mut from,
            Some("--to") if to.is_none() => &mut to,
            _ => return Err(USAGE.into()),
        };
        let path = args
            .next()
            .filter(|arg| !arg.is_empty() && !arg.as_encoded_bytes().starts_with(b"--"))
            .ok_or(USAGE)?;
        *slot = Some(PathBuf::from(path));
    }
    let (from, to) = (from.ok_or(USAGE)?, to.ok_or(USAGE)?);
    let forbidden_dirs = [
        env_path("AIRPORT_HOME"),
        env_path("XDG_STATE_HOME").map(|p| p.join("airport")),
        env_path("HOME").map(|p| p.join(".local/state/airport")),
        server_home,
    ];
    let forbidden_dirs: Vec<_> = forbidden_dirs.into_iter().flatten().collect();
    let server_db = env_path("AIRPORT_SERVER_DB_PATH");
    let input = files::admit(&from, &to, &forbidden_dirs, server_db.as_deref())?;
    require_tables(
        &input.legacy,
        &[
            "tickets",
            "notes",
            "log",
            "labels",
            "tagged",
            "waits",
            "controllers",
            "flight_plans",
        ],
    )?;
    require_tables(&input.scratch, &["entries"])?;
    tickets::refuse_claims(&input.legacy)?;
    let copy_root = input
        .towers
        .parent()
        .ok_or_else(|| "unsafe copy: missing copy root".to_owned())?;
    let towers = archive::towers(copy_root)?;
    let tower_ids: Vec<&str> = towers.iter().map(archive::LegacyTower::id).collect();
    let expected = proof::expected(&input.legacy, &input.scratch, &tower_ids)?;
    let (report, warnings) = publish_verified(&input.target, |tx| {
        let summary = archive::copy(tx, &input.legacy, &input.scratch, &towers)?;
        tickets::copy(tx, &input.legacy)?;
        tx.execute_batch(
            "INSERT INTO controller_state (tower_id, log_cursor)
             SELECT id, (SELECT COALESCE(MAX(id), 0) FROM ticket_updates) FROM towers WHERE true
             ON CONFLICT(tower_id) DO UPDATE SET log_cursor = excluded.log_cursor;",
        )
        .map_err(|e| format!("seed controller news cursors: {e}"))?;
        proof::verify(tx, &expected, &summary)
    })?;
    Ok(ImportReport {
        proof: report,
        warnings,
    })
}

fn publish_verified(
    target: &Path,
    fill_and_verify: impl FnOnce(&Connection) -> Result<String, String>,
) -> Result<(String, Vec<String>), String> {
    let staging = files::Staging::new(target)?;
    let mut conn =
        Connection::open_with_flags(staging.database(), OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(|e| format!("open staged database: {e}"))?;
    conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA journal_mode = DELETE;")
        .map_err(|e| format!("configure staged database: {e}"))?;
    initialize_import_schema(&mut conn)?;
    let tx = conn
        .transaction()
        .map_err(|e| format!("begin import: {e}"))?;
    let report = fill_and_verify(&tx)?;
    tx.commit().map_err(|e| format!("commit import: {e}"))?;
    conn.close()
        .map_err(|(_, e)| format!("close staged database: {e}"))?;
    let warnings = staging.publish(target)?;
    Ok((report, warnings))
}

fn require_tables(conn: &Connection, names: &[&str]) -> Result<(), String> {
    let mut query = conn.prepare(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_list WHERE schema = 'main' AND name = ?1 AND type = 'table')",
    ).map_err(|_| "cannot inspect legacy schema".to_owned())?;
    for name in names {
        if !query
            .query_row([name], |row| row.get::<_, bool>(0))
            .unwrap_or(false)
        {
            return Err(format!("invalid legacy schema: missing table {name}"));
        }
    }
    Ok(())
}

fn env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
}

fn safe_id(id: i64, kind: &str) -> Result<(), String> {
    if (1..MAX_IMPORT_ID).contains(&id) {
        Ok(())
    } else {
        Err(format!(
            "invalid {kind} id {id}: no safe id or next-id headroom"
        ))
    }
}
