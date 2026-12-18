use crate::auth::store::random_hex;
use rusqlite::{Connection, OpenFlags};
use std::fmt::Write as _;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const MARKER: &[u8] = b"airport-import-copy-v1\n";
const SIDECARS: [&str; 3] = ["-wal", "-shm", "-journal"];
const STAGING_PREFIX: &str = ".airport-import-";

fn quote_path(path: &Path) -> String {
    format!("{path:?}")
}

pub(super) struct Inputs {
    pub legacy: Connection,
    pub scratch: Connection,
    pub copy_root: PathBuf,
    pub target: PathBuf,
}

pub(super) fn admit(
    from: &Path,
    to: &Path,
    forbidden_dirs: &[PathBuf],
    server_db: Option<&Path>,
) -> Result<Inputs, String> {
    let copy = canonical_directory(from, "copy")?;
    let name =
        destination_filename(to).ok_or("unsafe destination: expected a database filename")?;
    let destination = canonical_directory(parent_or_dot(to), "destination parent")?;
    let target = destination.join(name);
    if exists(&target, "destination")? {
        return Err("destination already exists".into());
    }
    require_no_sidecars(&target, "unsafe destination", "destination database")?;
    if within(&destination, &copy)? {
        return Err(format!(
            "unsafe destination: inside the copy: {}",
            quote_path(&copy)
        ));
    }
    for forbidden in forbidden_dirs {
        let live = canonical_location(forbidden).map_err(|e| {
            format!(
                "unsafe copy or destination: resolve live directory {}: {e}",
                quote_path(forbidden)
            )
        })?;
        if within(&copy, &live)? || within(&live, &copy)? {
            return Err(format!(
                "unsafe copy: overlaps a live directory: {}",
                quote_path(forbidden)
            ));
        }
        if within(&destination, &live)? {
            return Err(format!(
                "unsafe destination: inside a live directory: {}",
                quote_path(forbidden)
            ));
        }
    }
    if let Some(db) = server_db {
        for path in [db, parent_or_dot(db)] {
            let resolved = canonical_location(path).map_err(|e| {
                format!(
                    "unsafe copy: resolve configured server database {}: {e}",
                    quote_path(db)
                )
            })?;
            if within(&resolved, &copy)? {
                return Err(format!(
                    "unsafe copy: contains the configured server database: {}",
                    quote_path(db)
                ));
            }
        }
    }

    let marker = copy.join(".airport-import-copy");
    regular_file(&marker)?;
    let mut bytes = Vec::with_capacity(MARKER.len() + 1);
    File::open(marker)
        .and_then(|file| file.take((MARKER.len() + 1) as u64).read_to_end(&mut bytes))
        .map_err(|e| format!("I/O failure reading .airport-import-copy: {e}"))?;
    if bytes != MARKER {
        return Err("unprepared copy: .airport-import-copy has the wrong contents".into());
    }

    if !fs::symlink_metadata(copy.join("spaces"))
        .map_err(|e| format!("unprepared copy: spaces: {e}"))?
        .is_dir()
    {
        return Err("unsafe copy: spaces must be a non-symlink directory".into());
    }
    for name in ["airport.db", "scratchpad.db"] {
        let path = copy.join(name);
        regular_file(&path)?;
        require_no_sidecars(&path, "unsafe copy", name)?;
        let mut header = [0; 20];
        File::open(&path)
            .and_then(|mut f| f.read_exact(&mut header))
            .map_err(|e| format!("I/O failure reading {name} SQLite header: {e}"))?;
        if &header[..16] != b"SQLite format 3\0" || header[18..20] != [1, 1] {
            return Err(format!(
                "unsafe copy: {name} is not a standalone rollback-journal SQLite backup"
            ));
        }
    }
    Ok(Inputs {
        legacy: open_backup(&copy, "airport.db", 3)?,
        scratch: open_backup(&copy, "scratchpad.db", 1)?,
        copy_root: copy,
        target,
    })
}

fn destination_filename(to: &Path) -> Option<&std::ffi::OsStr> {
    // Path::file_name normalizes trailing slashes and `/.`; don't silently retarget them.
    let tail = to
        .as_os_str()
        .as_encoded_bytes()
        .rsplit(|&b| b == b'/')
        .next();
    to.file_name()
        .filter(|_| !matches!(tail, Some(b"" | b"." | b"..")))
}

pub(super) fn inspectable_destination_dir(to: &Path) -> Option<PathBuf> {
    destination_filename(to)?;
    let dir = parent_or_dot(to).canonicalize().ok()?;
    dir.is_dir().then_some(dir)
}

fn canonical_directory(path: &Path, name: &str) -> Result<PathBuf, String> {
    let resolved = path
        .canonicalize()
        .map_err(|e| format!("unsafe {name}: {}: {e}", quote_path(path)))?;
    if !resolved.is_dir() {
        return Err(format!(
            "unsafe {name}: expected a directory: {}",
            quote_path(path)
        ));
    }
    Ok(resolved)
}

fn parent_or_dot(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

// A live path need not exist yet. Resolve the existing prefix for containment checks.
fn canonical_location(path: &Path) -> io::Result<PathBuf> {
    match path.canonicalize() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => match path.file_name() {
            Some(name) => Ok(canonical_location(parent_or_dot(path))?.join(name)),
            None => Err(e),
        },
        result => result,
    }
}

fn existing<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(entry) => Ok(Some(entry)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn within(path: &Path, root: &Path) -> Result<bool, String> {
    if path.starts_with(root) {
        return Ok(true);
    }
    // Inode comparison catches alternate case spellings on case-insensitive volumes.
    let id = |p: &Path| {
        existing(fs::metadata(p))
            .map(|m| m.map(|m| (m.dev(), m.ino())))
            .map_err(|e| format!("I/O failure checking path boundaries: {e}"))
    };
    let Some(root_id) = id(root)? else {
        return Ok(false);
    };
    for ancestor in path.ancestors() {
        if id(ancestor)? == Some(root_id) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(super) fn regular_file(path: &Path) -> Result<(), String> {
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("file");
    let meta = fs::symlink_metadata(path).map_err(|e| format!("unprepared copy: {name}: {e}"))?;
    if !meta.is_file() || meta.nlink() != 1 {
        return Err(format!(
            "unsafe copy: {name} must be a regular file without links"
        ));
    }
    Ok(())
}

fn open_backup(copy: &Path, name: &str, expected: i64) -> Result<Connection, String> {
    let path = copy.join(name);
    let raw = path
        .to_str()
        .ok_or("unsafe copy: SQLite paths must be UTF-8")?;
    let mut uri = String::from("file:");
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || b"/-._~".contains(&b) {
            uri.push(char::from(b));
        } else {
            let _ = write!(uri, "%{b:02X}");
        }
    }
    uri.push_str("?immutable=1");
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
        | OpenFlags::SQLITE_OPEN_URI
        | OpenFlags::SQLITE_OPEN_NOFOLLOW;
    // An SQLite diagnostic can carry the URI or text from a malformed schema.
    let sql_error =
        |e: rusqlite::Error| format!("SQL failure reading {name}: {:?}", e.sqlite_error_code());
    let conn = Connection::open_with_flags(uri, flags).map_err(sql_error)?;
    conn.execute_batch("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;")
        .map_err(sql_error)?;
    let actual: i64 = conn
        .query_row("PRAGMA main.user_version", [], |r| r.get(0))
        .map_err(sql_error)?;
    if actual != expected {
        return Err(format!(
            "unsupported source version: {name}: user_version {actual}, expected {expected}"
        ));
    }
    Ok(conn)
}

fn exists(path: &Path, label: &str) -> Result<bool, String> {
    Ok(existing(fs::symlink_metadata(path))
        .map_err(|e| format!("I/O failure checking {label}: {e}"))?
        .is_some())
}

fn require_no_sidecars(path: &Path, kind: &str, name: &str) -> Result<(), String> {
    for suffix in SIDECARS {
        let mut sidecar = path.as_os_str().to_os_string();
        sidecar.push(suffix);
        if exists(Path::new(&sidecar), &format!("{name}{suffix}"))? {
            return Err(format!("{kind}: {name}{suffix} sidecar exists"));
        }
    }
    Ok(())
}

pub(super) struct Staging {
    directory: Option<PathBuf>,
    database: PathBuf,
}

impl Staging {
    pub(super) fn new(target: &Path) -> Result<Self, String> {
        let directory = parent_or_dot(target).join(format!("{STAGING_PREFIX}{}", random_hex(16)?));
        DirBuilder::new()
            .mode(0o700)
            .create(&directory)
            .map_err(|e| format!("I/O failure creating private staging directory: {e}"))?;
        let staging = Self {
            database: directory.join("database"),
            directory: Some(directory),
        };
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(staging.database())
            .map_err(|e| format!("I/O failure creating staged database: {e}"))?;
        Ok(staging)
    }

    pub(super) fn database(&self) -> &Path {
        &self.database
    }

    /// Opens the staged database for read-write access with `PRAGMA foreign_keys = ON`.
    pub(super) fn open_database(&self) -> Result<Connection, String> {
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW;
        let conn = Connection::open_with_flags(&self.database, flags).map_err(|e| {
            format!(
                "SQL failure opening staged database: {:?}",
                e.sqlite_error_code()
            )
        })?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .map_err(|e| {
                format!(
                    "SQL failure configuring staged database: {:?}",
                    e.sqlite_error_code()
                )
            })?;
        Ok(conn)
    }

    pub(super) fn publish(mut self, target: &Path) -> Result<Vec<String>, String> {
        require_no_sidecars(&self.database, "unsafe staged database", "staged database")?;
        OpenOptions::new()
            .write(true)
            .open(&self.database)
            .and_then(|file| file.sync_all())
            .map_err(|e| format!("I/O failure syncing staged database: {e}"))?;
        if let Err(sidecar) =
            require_no_sidecars(target, "unsafe destination", "destination database")
        {
            if exists(target, "destination")? {
                return Err("destination already exists".into());
            }
            return Err(sidecar);
        }
        // The link itself arbitrates a concurrent creator and is the commit point.
        fs::hard_link(&self.database, target).map_err(|e| {
            if e.kind() == io::ErrorKind::AlreadyExists {
                "destination already exists".into()
            } else {
                format!("I/O failure publishing destination by hard link: {e}")
            }
        })?;

        let mut warnings = Vec::new();
        let staging_dir = self.directory.take().expect("staging directory present");
        if let Err(e) = existing(fs::remove_dir_all(&staging_dir)) {
            warnings.push(format!(
                "destination published; could not remove private staging {}: {e}; safe to remove only after confirming no importer is running, and never open its database in SQLite",
                quote_path(&staging_dir)
            ));
        }
        let target_dir = parent_or_dot(target);
        if let Err(e) = File::open(target_dir).and_then(|dir| dir.sync_all()) {
            warnings.push(format!(
                "destination published; could not sync destination directory: {e}"
            ));
        }
        warnings.extend(leftover_staging_warnings(target_dir, Some(&staging_dir)));
        Ok(warnings)
    }

    fn cleanup(&mut self) -> io::Result<()> {
        if let Some(directory) = self.directory.take() {
            existing(fs::remove_dir_all(directory))?;
        }
        Ok(())
    }
}

pub(super) fn leftover_staging_warnings(target_dir: &Path, own_dir: Option<&Path>) -> Vec<String> {
    match leftover_staging_dirs(target_dir, own_dir) {
        Ok(leftovers) => leftovers
            .into_iter()
            .map(|path| {
                format!(
                    "leftover staging directory beside destination: {}; safe to remove only after confirming no importer is running, and never open its database in SQLite",
                    quote_path(&path)
                )
            })
            .collect(),
        Err(e) => vec![format!("could not inspect destination directory for leftover staging directories: {e}")],
    }
}

fn leftover_staging_dirs(target_dir: &Path, own_dir: Option<&Path>) -> io::Result<Vec<PathBuf>> {
    let own_name = own_dir.and_then(Path::file_name);
    let mut leftovers = Vec::new();
    for entry in fs::read_dir(target_dir)? {
        let entry = entry?;
        let name = entry.file_name();
        if own_name == Some(name.as_os_str())
            || !name
                .as_encoded_bytes()
                .starts_with(STAGING_PREFIX.as_bytes())
        {
            continue;
        }
        if entry.file_type().is_ok_and(|ft| ft.is_dir()) {
            leftovers.push(entry.path());
        }
    }
    leftovers.sort();
    Ok(leftovers)
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = self.cleanup();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};

    struct Fixture {
        root: PathBuf,
        copy: PathBuf,
        target: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir()
                .join(format!("airport-import-test-{}", random_hex(16).unwrap()));
            DirBuilder::new().mode(0o700).create(&root).unwrap();
            let root = root.canonicalize().unwrap();
            let copy = root.join("copy %2f?# ü");
            let output = root.join("output");
            fs::create_dir_all(copy.join("spaces")).unwrap();
            fs::create_dir(&output).unwrap();
            fs::write(copy.join(".airport-import-copy"), MARKER).unwrap();
            for (name, version) in [("airport.db", 3), ("scratchpad.db", 1)] {
                Connection::open(copy.join(name))
                    .unwrap()
                    .pragma_update(None, "user_version", version)
                    .unwrap();
            }
            Self {
                root,
                copy,
                target: output.join("server.db"),
            }
        }

        fn admit(&self) -> Result<Inputs, String> {
            admit(&self.copy, &self.target, &[], None)
        }

        fn stage(&self) -> (Staging, PathBuf) {
            let stage = Staging::new(&self.target).unwrap();
            let dir = stage.database().parent().unwrap().to_path_buf();
            (stage, dir)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.root).unwrap();
        }
    }

    #[test]
    fn prepared_copy_with_uri_characters_opens_read_only() {
        let f = Fixture::new();
        let before = fs::read(f.copy.join("airport.db")).unwrap();
        let inputs = f.admit().unwrap();

        assert_eq!(inputs.copy_root, f.copy);
        assert_eq!(inputs.target, f.target);
        for conn in [&inputs.legacy, &inputs.scratch] {
            assert!(conn.is_readonly(rusqlite::DatabaseName::Main).unwrap());
        }
        assert!(
            inputs
                .legacy
                .execute_batch("CREATE TABLE forbidden (id INTEGER)")
                .is_err()
        );
        drop(inputs);
        assert_eq!(fs::read(f.copy.join("airport.db")).unwrap(), before);
        assert_eq!(fs::read_dir(&f.copy).unwrap().count(), 4);
        assert!(!f.target.exists());
    }

    #[test]
    fn an_unsafe_copy_layout_is_refused_before_any_stage() {
        type Damage = (&'static str, fn(&Fixture), &'static str);
        let cases: [Damage; 9] = [
            (
                "missing marker",
                |f| fs::remove_file(f.copy.join(".airport-import-copy")).unwrap(),
                ".airport-import-copy",
            ),
            (
                "wrong marker",
                |f| {
                    fs::write(
                        f.copy.join(".airport-import-copy"),
                        b"airport-import-copy-v1\n\n",
                    )
                    .unwrap()
                },
                ".airport-import-copy",
            ),
            (
                "missing database",
                |f| fs::remove_file(f.copy.join("scratchpad.db")).unwrap(),
                "scratchpad.db",
            ),
            (
                "missing spaces",
                |f| fs::remove_dir(f.copy.join("spaces")).unwrap(),
                "spaces",
            ),
            (
                "symlinked spaces",
                |f| {
                    fs::remove_dir(f.copy.join("spaces")).unwrap();
                    symlink(&f.root, f.copy.join("spaces")).unwrap();
                },
                "spaces",
            ),
            (
                "symlinked database",
                |f| {
                    fs::rename(f.copy.join("airport.db"), f.root.join("outside")).unwrap();
                    symlink(f.root.join("outside"), f.copy.join("airport.db")).unwrap();
                },
                "airport.db",
            ),
            (
                "hard-linked database",
                |f| {
                    fs::hard_link(f.copy.join("scratchpad.db"), f.root.join("outside")).unwrap();
                },
                "scratchpad.db",
            ),
            (
                "broken sidecar symlink",
                |f| {
                    symlink(f.root.join("absent"), f.copy.join("scratchpad.db-journal")).unwrap();
                },
                "scratchpad.db-journal",
            ),
            (
                "WAL header without companions",
                |f| {
                    let path = f.copy.join("airport.db");
                    let mut bytes = fs::read(&path).unwrap();
                    bytes[18..20].copy_from_slice(&[2, 2]);
                    fs::write(path, bytes).unwrap();
                },
                "rollback-journal",
            ),
        ];
        for (case, damage, diagnostic) in cases {
            let f = Fixture::new();
            damage(&f);
            let err = f.admit().err().expect(case);
            assert!(err.contains(diagnostic), "{case}: {err}");
            assert_eq!(
                fs::read_dir(f.target.parent().unwrap()).unwrap().count(),
                0,
                "{case}"
            );
        }
    }

    #[test]
    fn each_wrong_database_version_reports_its_observed_and_expected_version() {
        for (name, wrong, expected) in [("airport.db", 2, 3), ("scratchpad.db", 3, 1)] {
            let f = Fixture::new();
            let conn = Connection::open(f.copy.join(name)).unwrap();
            conn.pragma_update(None, "user_version", wrong).unwrap();
            drop(conn);

            let err = f.admit().err().unwrap();
            assert!(
                err.contains(&format!(
                    "{name}: user_version {wrong}, expected {expected}"
                )),
                "{err}"
            );
        }
    }

    #[test]
    fn canonical_aliases_do_not_evade_offline_location_checks() {
        let f = Fixture::new();
        let alias = f.root.join("alias");
        symlink(&f.copy, &alias).unwrap();
        let output = f.target.parent().unwrap().to_path_buf();
        let other_alias = f.root.join("other-alias");
        symlink(&output, &other_alias).unwrap();
        fs::create_dir(f.copy.join("nested-live-root")).unwrap();
        let nested = alias.join("nested-live-root");
        let configured_db = alias.join("airport.db");

        for (case, copy, target, forbidden, server_db, expected) in [
            (
                "source aliases a live root",
                alias.clone(),
                f.target.clone(),
                vec![f.copy.clone()],
                None,
                format!("unsafe copy: overlaps a live directory: {:?}", f.copy),
            ),
            (
                "source encloses a live root",
                f.copy.clone(),
                f.target.clone(),
                vec![nested.clone()],
                None,
                format!("unsafe copy: overlaps a live directory: {nested:?}"),
            ),
            (
                "source encloses a configured DB",
                f.copy.clone(),
                f.target.clone(),
                vec![],
                Some(configured_db.clone()),
                format!("unsafe copy: contains the configured server database: {configured_db:?}"),
            ),
            (
                "target parent aliases source",
                f.copy.clone(),
                alias.join("server.db"),
                vec![],
                None,
                format!("unsafe destination: inside the copy: {:?}", f.copy),
            ),
            (
                "target parent aliases a live root",
                f.copy.clone(),
                other_alias.join("server.db"),
                vec![output.clone()],
                None,
                format!("unsafe destination: inside a live directory: {output:?}"),
            ),
        ] {
            let err = admit(&copy, &target, &forbidden, server_db.as_deref())
                .err()
                .expect(case);
            assert_eq!(err, expected, "{case}");
        }
    }

    #[test]
    fn refusal_diagnostics_quote_and_escape_terminal_characters_in_refused_and_unresolved_paths() {
        let f = Fixture::new();
        let tricky_live = f.root.join("live-\x1b[31m\r\n\u{9b}\u{202e}dir");
        symlink(&f.copy, &tricky_live).unwrap();
        let missing_copy = f.root.join("missing-\x1b[31m\r\n\u{9b}\u{202e}copy");
        let file_copy = f.root.join("file-\x1b[31m\r\n\u{9b}\u{202e}copy");
        fs::write(&file_copy, b"not a dir").unwrap();
        let missing_dest_parent = f.root.join("missing-\x1b[31m\r\n\u{9b}\u{202e}dest");
        let loop_live = f.root.join("loop-\x1b[31m\r\n\u{9b}\u{202e}live");
        symlink(&loop_live, &loop_live).unwrap();
        let loop_db = f.root.join("loop-\x1b[31m\r\n\u{9b}\u{202e}db");
        symlink(&loop_db, &loop_db).unwrap();

        for (case, copy, target, forbidden, server_db, expected_prefix) in [
            (
                "live directory overlap",
                f.copy.clone(),
                f.target.clone(),
                vec![tricky_live.clone()],
                None,
                format!("unsafe copy: overlaps a live directory: {tricky_live:?}"),
            ),
            (
                "missing copy directory",
                missing_copy.clone(),
                f.target.clone(),
                vec![],
                None,
                format!("unsafe copy: {missing_copy:?}: "),
            ),
            (
                "non-directory copy path",
                file_copy.clone(),
                f.target.clone(),
                vec![],
                None,
                format!("unsafe copy: expected a directory: {file_copy:?}"),
            ),
            (
                "missing destination parent",
                f.copy.clone(),
                missing_dest_parent.join("server.db"),
                vec![],
                None,
                format!("unsafe destination parent: {missing_dest_parent:?}: "),
            ),
            (
                "unresolvable live directory",
                f.copy.clone(),
                f.target.clone(),
                vec![loop_live.clone()],
                None,
                format!("unsafe copy or destination: resolve live directory {loop_live:?}: "),
            ),
            (
                "unresolvable server database",
                f.copy.clone(),
                f.target.clone(),
                vec![],
                Some(loop_db.clone()),
                format!("unsafe copy: resolve configured server database {loop_db:?}: "),
            ),
        ] {
            let err = admit(&copy, &target, &forbidden, server_db.as_deref())
                .err()
                .expect(case);
            assert!(
                err.starts_with(&expected_prefix),
                "{case}: expected prefix {expected_prefix:?}, got {err:?}"
            );
            assert!(
                !err.chars().any(|c| {
                    c.is_control()
                        || matches!(
                            c,
                            '\u{2028}' | '\u{2029}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
                        )
                }),
                "{case}: raw terminal char in {err}"
            );
            assert!(
                err.contains(r"\u{1b}[31m\r\n\u{9b}\u{202e}"),
                "{case}: expected escaped terminal chars in {err}"
            );
        }
    }

    #[test]
    fn destination_entries_are_never_replaced() {
        type Occupied = (&'static str, fn(&Path));
        let cases: [Occupied; 3] = [
            ("file", |p| fs::write(p, b"keep").unwrap()),
            ("broken symlink", |p| symlink("missing", p).unwrap()),
            ("directory", |p| fs::create_dir(p).unwrap()),
        ];
        for (case, occupy) in cases {
            let f = Fixture::new();
            occupy(&f.target);
            let before = fs::symlink_metadata(&f.target).unwrap();
            let before_bytes = fs::read(&f.target).ok();

            let err = f.admit().err().expect(case);
            assert!(err.contains("destination already exists"), "{case}: {err}");
            let after = fs::symlink_metadata(&f.target).unwrap();
            assert_eq!(after.ino(), before.ino(), "{case}");
            assert_eq!(fs::read(&f.target).ok(), before_bytes, "{case}");
        }
    }

    #[test]
    fn a_target_created_after_staging_wins_publication() {
        let f = Fixture::new();
        let (stage, staging_dir) = f.stage();
        fs::write(stage.database(), b"our verified file").unwrap();
        fs::write(&f.target, b"keep").unwrap();

        let err = stage.publish(&f.target).unwrap_err();
        assert!(err.contains("destination already exists"), "{err}");
        assert_eq!(fs::read(&f.target).unwrap(), b"keep");
        assert!(!staging_dir.exists());
    }

    #[test]
    fn a_late_target_sidecar_prevents_publication() {
        let f = Fixture::new();
        let (stage, staging_dir) = f.stage();
        let sidecar = f.target.with_file_name("server.db-wal");
        fs::write(&sidecar, b"keep").unwrap();

        let err = stage.publish(&f.target).unwrap_err();
        assert!(err.contains("destination") && err.contains("-wal"), "{err}");
        assert_eq!(fs::read(sidecar).unwrap(), b"keep");
        assert!(!f.target.exists());
        assert!(!staging_dir.exists());
    }

    #[test]
    fn a_staged_sidecar_prevents_publication_and_cleans_up() {
        for (case, suffix) in [
            ("rollback journal", "-journal"),
            ("WAL", "-wal"),
            ("WAL shared memory", "-shm"),
        ] {
            let f = Fixture::new();
            let (stage, staging_dir) = f.stage();
            fs::write(stage.database(), b"staged output").unwrap();
            let mut sidecar = stage.database().as_os_str().to_os_string();
            sidecar.push(suffix);
            fs::write(&sidecar, b"unmerged").unwrap();

            let err = stage.publish(&f.target).unwrap_err();
            assert!(
                err.contains("staged database") && err.contains(suffix),
                "{case}: {err}"
            );
            assert!(!f.target.exists(), "{case}");
            assert!(!staging_dir.exists(), "{case}");
        }
    }

    #[test]
    fn staging_is_private_until_publication_then_only_the_target_remains() {
        let f = Fixture::new();
        let (stage, staging_dir) = f.stage();
        assert_eq!(fs::metadata(&staging_dir).unwrap().mode() & 0o777, 0o700);
        assert!(!f.target.exists());
        fs::write(stage.database(), b"verified output").unwrap();

        assert!(stage.publish(&f.target).unwrap().is_empty());
        assert_eq!(fs::read(&f.target).unwrap(), b"verified output");
        assert_eq!(fs::metadata(&f.target).unwrap().mode() & 0o777, 0o600);
        assert!(!staging_dir.exists());
    }

    #[test]
    fn opening_the_staged_database_enforces_foreign_keys() {
        let f = Fixture::new();
        let (stage, _staging_dir) = f.stage();
        let conn = stage.open_database().unwrap();
        conn.execute_batch(
            "CREATE TABLE parent (id INTEGER PRIMARY KEY);
             CREATE TABLE child (parent_id INTEGER NOT NULL REFERENCES parent(id));",
        )
        .unwrap();

        let err = conn
            .execute("INSERT INTO child (parent_id) VALUES (999)", [])
            .unwrap_err();
        assert_eq!(
            err.sqlite_error_code(),
            Some(rusqlite::ErrorCode::ConstraintViolation)
        );
        assert!(!f.target.exists());
    }

    #[test]
    fn dropping_staging_discards_the_unpublished_database_and_its_sidecars() {
        let f = Fixture::new();
        let (stage, staging_dir) = f.stage();
        fs::write(staging_dir.join("database-journal"), b"partial work").unwrap();

        drop(stage);
        assert_eq!(fs::read_dir(f.target.parent().unwrap()).unwrap().count(), 0);
    }

    #[test]
    fn post_link_cleanup_failure_warns_without_discarding_published_target() {
        let f = Fixture::new();
        let (stage, staging_dir) = f.stage();
        fs::write(stage.database(), b"verified output").unwrap();
        fs::set_permissions(&staging_dir, fs::Permissions::from_mode(0o500)).unwrap();

        let result = stage.publish(&f.target);
        fs::set_permissions(&staging_dir, fs::Permissions::from_mode(0o700)).unwrap();

        let warnings = result.unwrap();
        assert_eq!(warnings.len(), 1);
        assert!(
            warnings[0].starts_with(&format!(
                "destination published; could not remove private staging {staging_dir:?}: "
            )),
            "{warnings:?}"
        );
        assert!(
            warnings[0].contains("confirming no importer is running")
                && warnings[0].contains("never open its database in SQLite"),
            "{warnings:?}"
        );
        assert_eq!(fs::read(&f.target).unwrap(), b"verified output");
        assert!(staging_dir.exists());
    }

    #[test]
    fn staging_scan_failure_does_not_claim_publication() {
        let f = Fixture::new();
        let missing = f.root.join("missing-output");
        let warnings = leftover_staging_warnings(&missing, None);
        assert_eq!(warnings.len(), 1);
        assert!(
            warnings[0].starts_with(
                "could not inspect destination directory for leftover staging directories: "
            ),
            "{warnings:?}"
        );
    }

    #[test]
    fn publish_warns_about_leftover_staging_directories_beside_target_without_opening_them() {
        let f = Fixture::new();
        let dest_dir = f.target.parent().unwrap();
        let stale_a = dest_dir.join(".airport-import-aaa");
        let stale_b = dest_dir.join(".airport-import-b\x1b[31m");
        fs::create_dir(&stale_a).unwrap();
        fs::create_dir(&stale_b).unwrap();
        let stale_db = stale_a.join("database");
        fs::write(&stale_db, b"not-sqlite").unwrap();
        fs::write(dest_dir.join(".airport-import-file"), b"ignored").unwrap();
        symlink(&stale_a, dest_dir.join(".airport-import-link")).unwrap();
        fs::create_dir(dest_dir.join("other-dir")).unwrap();

        let (stage, staging_dir) = f.stage();
        fs::write(stage.database(), b"verified output").unwrap();
        let warnings = stage.publish(&f.target).unwrap();

        assert_eq!(
            warnings,
            vec![
                format!(
                    "leftover staging directory beside destination: {stale_a:?}; safe to remove only after confirming no importer is running, and never open its database in SQLite"
                ),
                format!(
                    "leftover staging directory beside destination: {stale_b:?}; safe to remove only after confirming no importer is running, and never open its database in SQLite"
                ),
            ]
        );
        assert!(!warnings[1].chars().any(char::is_control), "{warnings:?}");
        assert_eq!(fs::read(&f.target).unwrap(), b"verified output");
        assert_eq!(fs::read(&stale_db).unwrap(), b"not-sqlite");
        assert!(!staging_dir.exists());
    }
}
