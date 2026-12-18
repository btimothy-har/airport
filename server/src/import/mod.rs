mod archive;
mod files;
mod places;
mod proof;
mod tickets;
use crate::scratchpad::store::MAX_IMPORT_ID;
use crate::store::initialize_import_schema;
use rusqlite::Connection;
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub struct ImportReport {
    pub proof: String,
    pub warnings: Vec<String>,
}

#[derive(Debug)]
pub struct ImportError {
    pub message: String,
    pub warnings: Vec<String>,
}

pub fn migrate(
    mut args: impl Iterator<Item = OsString>,
    server_home: Option<PathBuf>,
) -> Result<ImportReport, ImportError> {
    const USAGE: &str = "usage: airport-server migrate --from <copy-dir> [--to <new-db-path>]";
    let usage = || ImportError {
        message: USAGE.into(),
        warnings: Vec::new(),
    };
    let (mut from, mut to) = (None, None);
    while let Some(flag) = args.next() {
        let slot = match flag.to_str() {
            Some("--from") if from.is_none() => &mut from,
            Some("--to") if to.is_none() => &mut to,
            _ => return Err(usage()),
        };
        let path = args
            .next()
            .filter(|arg| !arg.is_empty() && !arg.as_encoded_bytes().starts_with(b"--"))
            .ok_or_else(usage)?;
        *slot = Some(PathBuf::from(path));
    }
    let from = from.ok_or_else(usage)?;
    let to = match to {
        Some(path) => path,
        None => server_home
            .as_ref()
            .ok_or_else(|| ImportError {
                message: "AIRPORT_SERVER_HOME, XDG_STATE_HOME, or HOME must be set".into(),
                warnings: Vec::new(),
            })?
            .join("airport.db"),
    };
    let legacy_dirs = legacy_dirs();
    migrate_with(&from, &to, &legacy_dirs, server_home.as_deref())
}

fn migrate_with(
    from: &Path,
    to: &Path,
    legacy_dirs: &[PathBuf],
    server_home: Option<&Path>,
) -> Result<ImportReport, ImportError> {
    migrate_copy(from, to, legacy_dirs, server_home).map_err(|message| ImportError {
        message,
        warnings: files::inspectable_destination_dir(from, to, legacy_dirs)
            .map(|dir| files::leftover_staging_warnings(&dir, None))
            .unwrap_or_default(),
    })
}

fn migrate_copy(
    from: &Path,
    to: &Path,
    legacy_dirs: &[PathBuf],
    server_home: Option<&Path>,
) -> Result<ImportReport, String> {
    let server_db = env_path("AIRPORT_SERVER_DB_PATH");
    let mut input = files::admit(from, to, legacy_dirs, server_home, server_db.as_deref())?;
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
    let scan = archive::towers(&input.copy_root)?;
    let place_map = places::PlaceMap::build(&scan.towers, &input.legacy)?;
    let tower_ids: Vec<&str> = scan.towers.iter().map(archive::LegacyTower::id).collect();
    let expected = proof::expected(&input.legacy, &input.scratch, &tower_ids, &place_map)?;
    let (report, warnings) = publish_verified(&input.target, |tx| {
        let summary = archive::copy(tx, &input.legacy, &input.scratch, scan, &place_map)?;
        tickets::copy(tx, &input.legacy, &place_map)?;
        tx.execute_batch(
            "INSERT INTO controller_state (tower_id, log_cursor)
             SELECT id, (SELECT COALESCE(MAX(id), 0) FROM ticket_updates) FROM towers WHERE true
             ON CONFLICT(tower_id) DO UPDATE SET log_cursor = excluded.log_cursor;",
        )
        .map_err(|e| format!("seed controller news cursors: {e}"))?;
        proof::verify(tx, &expected, &summary)
    })?;
    if let Some(lock) = input.home_lock.as_mut() {
        lock.keep();
    }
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
    let mut conn = staging.open_database()?;
    conn.execute_batch("PRAGMA journal_mode = DELETE;")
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

fn legacy_dirs() -> Vec<PathBuf> {
    [
        env_path("AIRPORT_HOME"),
        env_path("XDG_STATE_HOME").map(|p| p.join("airport")),
        env_path("HOME").map(|p| p.join(".local/state/airport")),
    ]
    .into_iter()
    .flatten()
    .collect()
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::store::random_hex;
    use std::fs;
    use std::os::unix::fs::DirBuilderExt;

    struct RefusalFixture {
        root: PathBuf,
        copy: PathBuf,
        dest: PathBuf,
        target: PathBuf,
        stale: PathBuf,
    }

    impl RefusalFixture {
        fn new() -> Self {
            let root = std::env::temp_dir()
                .join(format!("airport-migrate-test-{}", random_hex(16).unwrap()));
            fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
            let root = root.canonicalize().unwrap();
            let copy = root.join("copy");
            let dest = root.join("dest");
            fs::create_dir_all(copy.join("spaces")).unwrap();
            fs::create_dir(&dest).unwrap();
            fs::write(
                copy.join(".airport-import-copy"),
                b"airport-import-copy-v1\n",
            )
            .unwrap();
            let legacy = Connection::open(copy.join("airport.db")).unwrap();
            legacy
                .execute_batch(
                    "PRAGMA user_version = 3;
                     CREATE TABLE tickets (
                         id INTEGER PRIMARY KEY, repo TEXT NOT NULL, repoLabel TEXT NOT NULL,
                         title TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'new',
                         rank INTEGER, filedBy TEXT NOT NULL, holder TEXT, claimedAt INTEGER,
                         branch TEXT, pull TEXT, closedAs TEXT, parent INTEGER,
                         noted INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL
                     );
                     CREATE TABLE notes (id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL);
                     CREATE TABLE log (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
                     CREATE TABLE labels (name TEXT PRIMARY KEY, colour TEXT NOT NULL);
                     CREATE TABLE tagged (ticket INTEGER NOT NULL, label TEXT NOT NULL, PRIMARY KEY (ticket, label));
                     CREATE TABLE waits (ticket INTEGER NOT NULL, waitsFor INTEGER NOT NULL, PRIMARY KEY (ticket, waitsFor));
                     CREATE TABLE controllers (space TEXT PRIMARY KEY, watch INTEGER, logCursor INTEGER, messageCursor INTEGER);
                     CREATE TABLE flight_plans (id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, state TEXT NOT NULL, holds INTEGER NOT NULL, doc TEXT NOT NULL);",
                )
                .unwrap();
            let scratch = Connection::open(copy.join("scratchpad.db")).unwrap();
            scratch
                .execute_batch(
                    "PRAGMA user_version = 1;
                     CREATE TABLE entries (
                         id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL,
                         text TEXT NOT NULL, at INTEGER NOT NULL,
                         standingRule INTEGER NOT NULL DEFAULT 0, struck INTEGER,
                         reason TEXT, evidence TEXT
                     );",
                )
                .unwrap();
            let stale = dest.join(".airport-import-stale");
            fs::create_dir(&stale).unwrap();
            fs::write(stale.join("database"), b"untouched").unwrap();
            Self {
                root,
                copy,
                target: dest.join("server.db"),
                dest,
                stale,
            }
        }

        fn run(&self) -> Result<ImportReport, ImportError> {
            self.run_with(&self.target, None)
        }

        fn run_with(
            &self,
            target: &Path,
            server_home: Option<PathBuf>,
        ) -> Result<ImportReport, ImportError> {
            let args = [
                OsString::from("--from"),
                self.copy.as_os_str().to_os_string(),
                OsString::from("--to"),
                target.as_os_str().to_os_string(),
            ];
            migrate(args.into_iter(), server_home)
        }
    }

    impl Drop for RefusalFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn refusals_warn_about_leftover_staging_dirs_without_touching_or_reporting_live_stage() {
        let expected_warning = |stale: &Path| {
            format!(
                "leftover staging directory beside destination: {stale:?}; safe to remove only after confirming no importer is running, and never open its database in SQLite"
            )
        };

        let post = RefusalFixture::new();
        let scratch = Connection::open(post.copy.join("scratchpad.db")).unwrap();
        scratch
            .execute(
                "INSERT INTO entries (id, space, text, at, standingRule) VALUES (1, 'west', 'bad', 10, 2)",
                [],
            )
            .unwrap();
        drop(scratch);
        let err = post
            .run()
            .err()
            .expect("invalid scratchpad flag refuses after staging");
        assert!(err.message.contains("standingRule"), "{}", err.message);
        assert_eq!(err.warnings, vec![expected_warning(&post.stale)]);
        assert_eq!(fs::read(post.stale.join("database")).unwrap(), b"untouched");
        assert_eq!(fs::read_dir(&post.dest).unwrap().count(), 1);
        assert!(!post.target.exists());
    }

    #[test]
    fn refused_live_or_copy_destination_does_not_scan_for_leftover_staging_dirs() {
        let live = RefusalFixture::new();
        let err = migrate_with(
            &live.copy,
            &live.target,
            std::slice::from_ref(&live.dest),
            None,
        )
        .err()
        .expect("destination inside live root must be refused");
        assert!(
            err.message
                .contains("unsafe destination: inside a live directory"),
            "{}",
            err.message
        );
        assert!(err.warnings.is_empty(), "{:?}", err.warnings);
        assert_eq!(fs::read(live.stale.join("database")).unwrap(), b"untouched");
        assert!(!live.target.exists());

        let inside_copy = RefusalFixture::new();
        let copy_stale = inside_copy.copy.join(".airport-import-stale");
        fs::create_dir(&copy_stale).unwrap();
        fs::write(copy_stale.join("database"), b"untouched").unwrap();
        let copy_target = inside_copy.copy.join("server.db");
        let err = inside_copy
            .run_with(&copy_target, None)
            .err()
            .expect("destination inside copy must be refused");
        assert!(
            err.message.contains("unsafe destination: inside the copy"),
            "{}",
            err.message
        );
        assert!(err.warnings.is_empty(), "{:?}", err.warnings);
        assert_eq!(fs::read(copy_stale.join("database")).unwrap(), b"untouched");
        assert!(!copy_target.exists());
    }
}
