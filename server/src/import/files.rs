use crate::auth::store::random_hex;
use crate::store::{HomeLock, set_mode};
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

fn destination_exists_error(in_server_home_db: bool) -> String {
    if in_server_home_db {
        "destination already exists: the server home already has a database; if it is an empty one a server created, move it aside".into()
    } else {
        "destination already exists: the destination already has a database; if it is an empty one a server created, move it aside".into()
    }
}

pub(super) struct Inputs {
    pub legacy: Connection,
    pub scratch: Connection,
    pub copy_root: PathBuf,
    pub target: PathBuf,
    pub target_is_server_home_db: bool,
    // Held until Inputs drops after publication.
    _home_lock: Option<HomeLock>,
}

pub(super) fn admit(
    from: &Path,
    to: &Path,
    legacy_dirs: &[PathBuf],
    server_home: Option<&Path>,
    server_db: Option<&Path>,
) -> Result<Inputs, String> {
    let copy = canonical_directory(from, "copy")?;
    let name =
        destination_filename(to).ok_or("unsafe destination: expected a database filename")?;
    let dest_parent = canonical_location(parent_or_dot(to)).map_err(|e| {
        format!(
            "unsafe destination parent: {}: {e}",
            quote_path(parent_or_dot(to))
        )
    })?;
    if within(&dest_parent, &copy)? {
        return Err(format!(
            "unsafe destination: inside the copy: {}",
            quote_path(&copy)
        ));
    }
    for forbidden in legacy_dirs {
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
        if within(&dest_parent, &live)? {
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

    let mut home_lock = None;
    let mut target_is_server_home_db = false;
    if let Some(home) = server_home {
        let live_home = canonical_location(home).map_err(|e| {
            format!(
                "unsafe copy or destination: resolve live directory {}: {e}",
                quote_path(home)
            )
        })?;
        if within(&copy, &live_home)? || within(&live_home, &copy)? {
            return Err(format!(
                "unsafe copy: overlaps a live directory: {}",
                quote_path(home)
            ));
        }
        if within(&dest_parent, &live_home)? {
            if dest_parent == live_home && !home.exists() {
                fs::create_dir_all(home).map_err(|e| format!("create AIRPORT_SERVER_HOME: {e}"))?;
                set_mode(home, 0o700)?;
            }
            home_lock = Some(HomeLock::acquire(home)?);
            // Check after taking server.lock so a starting serve cannot create airport.db in between.
            let home_db = live_home.join("airport.db");
            if home_db == dest_parent.join(name) {
                target_is_server_home_db = true;
            } else {
                if exists(&home_db, "server home database")? {
                    return Err("unsafe destination: the server home already has airport.db; if it is an empty one a server created, move it aside".into());
                }
                require_no_sidecars(&home_db, "unsafe destination", "server home database")?;
            }
        }
    }

    let destination = canonical_directory(parent_or_dot(to), "destination parent")?;
    let target = destination.join(name);
    if exists(&target, "destination")? {
        return Err(destination_exists_error(target_is_server_home_db));
    }
    require_no_sidecars(&target, "unsafe destination", "destination database")?;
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
        target_is_server_home_db,
        _home_lock: home_lock,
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

pub(super) fn inspectable_destination_dir(
    from: &Path,
    to: &Path,
    legacy_dirs: &[PathBuf],
) -> Option<PathBuf> {
    destination_filename(to)?;
    let destination = canonical_directory(parent_or_dot(to), "destination parent").ok()?;
    let copy = canonical_location(from).ok()?;
    if within(&destination, &copy).ok()? {
        return None;
    }
    for forbidden in legacy_dirs {
        let live = canonical_location(forbidden).ok()?;
        if within(&destination, &live).ok()? {
            return None;
        }
    }
    Some(destination)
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

    pub(super) fn publish(
        mut self,
        target: &Path,
        target_is_server_home_db: bool,
    ) -> Result<Vec<String>, String> {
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
                return Err(destination_exists_error(target_is_server_home_db));
            }
            return Err(sidecar);
        }
        // The link itself arbitrates a concurrent creator and is the commit point.
        fs::hard_link(&self.database, target).map_err(|e| {
            if e.kind() == io::ErrorKind::AlreadyExists {
                destination_exists_error(target_is_server_home_db)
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
mod tests;
