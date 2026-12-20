//! Agent extras installer, matching `program/install/extras.ts` (and `tryLock` in
//! `core/store/store.ts`). Keep the note wording in sync with `program/install/extras.ts`.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::{AirportError, Clock, Env, SystemClock};

const EXTRAS_MANIFEST: &str = "airport-extras.json";
const EXTRAS_LOCK: &str = "airport-extras.lock";
const EXTRAS_LOCK_WAIT: Duration = Duration::from_secs(10);
// Longer than a run takes; a lock a killed install left is taken over after it.
const EXTRAS_LOCK_STALE: Duration = Duration::from_secs(60);
const EXTRAS_LOCK_POLL: Duration = Duration::from_millis(25);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtraFile {
    pub from: String,
    pub to: String,
}

#[derive(Serialize)]
struct Manifest<'a> {
    version: u64,
    files: &'a BTreeMap<String, Vec<String>>,
}

enum Look {
    Absent,
    Other,
    File(String),
}

pub(crate) struct LockGuard(PathBuf);
impl LockGuard {
    pub(crate) fn dir(&self) -> &Path {
        &self.0
    }
}
impl Drop for LockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn io_err(e: io::Error) -> AirportError {
    AirportError::new(e.to_string())
}

fn sibling_with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

fn is_laid(to: &str) -> bool {
    if to.split('/').any(|p| p.is_empty() || p == "." || p == "..") {
        return false;
    }
    if to == "WATCHDOG.yml" {
        return true;
    }
    match to.split_once('/') {
        Some(("rules" | "agents" | "commands", r)) => {
            !r.contains('/') && r.len() > 3 && r.ends_with(".md")
        }
        Some(("skills", r)) => r.split_once('/').is_some_and(|(s, f)| {
            !s.is_empty() && !f.is_empty() && !f.contains(['\n', '\r', '\u{2028}', '\u{2029}'])
        }),
        _ => false,
    }
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hex = String::with_capacity(64);
    for b in Sha256::digest(data) {
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn sorted_dir(dir: &Path) -> io::Result<Vec<fs::DirEntry>> {
    let mut entries: Vec<_> = fs::read_dir(dir)?.collect::<Result<_, _>>()?;
    entries.sort_by_key(|e| e.file_name());
    Ok(entries)
}

/// omp's agent folder: `PI_CODING_AGENT_DIR`, else `<HOME>/.omp/agent`;
/// `None` when `env` names neither (never reads the real home folder behind `env`'s back).
pub fn agent_folder(env: &dyn Env) -> Option<PathBuf> {
    if let Some(dir) = env.get("PI_CODING_AGENT_DIR").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    env.get("HOME")
        .filter(|v| !v.is_empty())
        .map(|h| PathBuf::from(h).join(".omp").join("agent"))
}

/// Lists the files `lay_extras` lays: `from` is below `source`, `to` is below the agent folder,
/// sorted by `to`. A name with a leading dot is never laid.
pub fn extra_files(source: &Path) -> Result<Vec<ExtraFile>, AirportError> {
    let units = match sorted_dir(&source.join("extras")) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(io_err(e)),
    };
    let mut found = BTreeMap::new();
    for unit in units {
        if unit.file_type().map_err(io_err)?.is_dir() {
            let name = unit.file_name().to_string_lossy().into_owned();
            walk_unit(&unit.path(), "", &name, &mut found)?;
        }
    }
    Ok(found
        .into_iter()
        .map(|(to, from)| ExtraFile { from, to })
        .collect())
}

fn walk_unit(
    dir: &Path,
    prefix: &str,
    unit: &str,
    found: &mut BTreeMap<String, String>,
) -> Result<(), AirportError> {
    for entry in sorted_dir(dir).map_err(io_err)? {
        let ft = entry.file_type().map_err(io_err)?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}/{name}")
        };
        if ft.is_dir() {
            walk_unit(&entry.path(), &rel, unit, found)?;
        } else if ft.is_file() && !rel.split('/').any(|p| p.starts_with('.')) && is_laid(&rel) {
            let from = format!("extras/{unit}/{rel}");
            if let Some(earlier) = found.insert(rel.clone(), from.clone()) {
                return Err(AirportError::new(format!(
                    "extras: {rel} is in both {earlier} and {from}"
                )));
            }
        }
    }
    Ok(())
}

type ManifestEntries = (BTreeMap<String, Vec<String>>, Vec<String>);

fn read_manifest(file: &Path) -> io::Result<Result<ManifestEntries, &'static str>> {
    let text = match fs::read_to_string(file) {
        Ok(t) => t,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Ok((BTreeMap::new(), Vec::new()))),
        Err(e) => return Err(e),
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
        return Ok(Err("it is not valid JSON"));
    };
    if parsed.get("version").and_then(Value::as_u64) != Some(1) {
        return Ok(Err("its version is not 1"));
    }
    let Some(files) = parsed.get("files").and_then(Value::as_object) else {
        return Ok(Err("it has no files map"));
    };
    let (mut entries, mut ignored) = (BTreeMap::new(), Vec::new());
    for (key, value) in files {
        if !is_laid(key) {
            ignored.push(key.clone());
            continue;
        }
        let Some(hashes) = value
            .as_array()
            .and_then(|a| a.iter().map(|v| v.as_str().map(str::to_string)).collect())
        else {
            return Ok(Err("it has no files map"));
        };
        entries.insert(key.clone(), hashes);
    }
    Ok(Ok((entries, ignored)))
}

/// Replaces `target` with `data` by writing a staged sibling file and renaming it into place,
/// so nothing reads half a file; the staged file is removed whether write or rename fails.
pub fn replace(target: &Path, data: &[u8]) -> io::Result<()> {
    let staged = sibling_with_suffix(target, &format!(".new-{}", std::process::id()));
    let result = fs::write(&staged, data).and_then(|()| fs::rename(&staged, target));
    if result.is_err() {
        let _ = fs::remove_file(&staged);
    }
    result
}

fn write_manifest(file: &Path, files: &BTreeMap<String, Vec<String>>) -> io::Result<()> {
    let mut text =
        serde_json::to_string_pretty(&Manifest { version: 1, files }).map_err(io::Error::other)?;
    text.push('\n');
    if fs::read(file).ok().as_deref() != Some(text.as_bytes()) {
        replace(file, text.as_bytes())?;
    }
    Ok(())
}

fn try_lock(dir: &Path, stale: Duration) -> io::Result<Option<LockGuard>> {
    try_lock_at(dir, stale, SystemTime::now())
}

pub(crate) fn try_lock_at(
    dir: &Path,
    stale: Duration,
    now: SystemTime,
) -> io::Result<Option<LockGuard>> {
    match fs::create_dir(dir) {
        Ok(()) => return Ok(Some(LockGuard(dir.to_path_buf()))),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    let meta = match fs::metadata(dir) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let age = meta
        .modified()
        .ok()
        .and_then(|m| now.duration_since(m).ok())
        .unwrap_or(Duration::ZERO);
    if age < stale {
        return Ok(None);
    }
    // Two takers that both judged the lock stale can both win if the later rename moves the earlier one's fresh lock.
    let stale_dir = sibling_with_suffix(dir, &format!(".{}.stale", std::process::id()));
    if let Err(e) = fs::rename(dir, &stale_dir) {
        return match e.kind() {
            ErrorKind::NotFound | ErrorKind::AlreadyExists => Ok(None),
            _ => Err(e),
        };
    }
    let _ = fs::remove_dir_all(&stale_dir);
    match fs::create_dir(dir) {
        Ok(()) => Ok(Some(LockGuard(dir.to_path_buf()))),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok(None),
        Err(e) => Err(e),
    }
}

/// A path is the airport's to touch only when each part below `agent` is a real folder and the
/// last a real file; a link anywhere in it makes it the person's.
fn look(agent: &Path, to: &str) -> io::Result<Look> {
    let parts: Vec<&str> = to.split('/').collect();
    let mut cur = agent.to_path_buf();
    for (i, part) in parts.iter().enumerate() {
        cur.push(part);
        let meta = match fs::symlink_metadata(&cur) {
            Ok(m) => m,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Look::Absent),
            Err(e) => return Err(e),
        };
        let last = i + 1 == parts.len();
        if (!last && !meta.is_dir()) || (last && !meta.is_file()) {
            return Ok(Look::Other);
        }
    }
    Ok(Look::File(sha256_hex(&fs::read(&cur)?)))
}

/// Lays, refreshes, and removes `extra_files(source)` below `agent`, tracked in
/// `<agent>/airport-extras.json`, and returns the notes for the install. Never fails.
pub fn lay_extras(source: &Path, agent: &Path) -> Vec<String> {
    lay_extras_with_clock(source, agent, EXTRAS_LOCK_WAIT, &SystemClock)
}

/// Same as `lay_extras`, with an explicit lock wait duration and injected `Clock`.
/// `clock` paces only the lock wait; staleness compares lock mtime against `SystemTime::now()`.
pub fn lay_extras_with_clock(
    source: &Path,
    agent: &Path,
    lock_wait: Duration,
    clock: &dyn Clock,
) -> Vec<String> {
    let mut notes = Vec::new();
    let res: Result<(), String> = (|| {
        let wanted = extra_files(source).map_err(|e| e.message)?;
        if wanted.is_empty() {
            notes
                .push("extras: this airport carries no extras: nothing was laid or removed".into());
            return Ok(());
        }
        fs::create_dir_all(agent).map_err(|e| e.to_string())?;
        let lock = agent.join(EXTRAS_LOCK);
        let deadline = clock.now() + lock_wait;
        let mut guard = try_lock(&lock, EXTRAS_LOCK_STALE).map_err(|e| e.to_string())?;
        while guard.is_none() && clock.now() < deadline {
            clock.sleep(EXTRAS_LOCK_POLL);
            guard = try_lock(&lock, EXTRAS_LOCK_STALE).map_err(|e| e.to_string())?;
        }
        let Some(_guard) = guard else {
            let p = agent.display();
            notes.push(format!(
                "extras: another install is laying extras into {p}: run the install again when it ends"
            ));
            return Ok(());
        };
        run(source, agent, &wanted, &mut notes).map_err(|e| e.to_string())
    })();
    if let Err(err) = res {
        let p = agent.display();
        notes.push(format!(
            "extras: could not use {p}: {err}: extras were not laid"
        ));
    }
    notes
}

fn run(
    source: &Path,
    agent: &Path,
    wanted: &[ExtraFile],
    notes: &mut Vec<String>,
) -> io::Result<()> {
    let manifest = agent.join(EXTRAS_MANIFEST);
    let (mut files, ignored) = match read_manifest(&manifest)? {
        Ok(parsed) => parsed,
        Err(why) => {
            let p = manifest.display();
            notes.push(format!(
                "extras: {p} cannot be read ({why}): nothing was laid or removed"
            ));
            return Ok(());
        }
    };
    let mp = manifest.display();
    for key in ignored {
        notes.push(format!(
            "extras: ignored {key} in {mp}: it is not an extras file"
        ));
    }

    let (mut lay_n, mut ref_n, mut rem_n) = (0usize, 0usize, 0usize);
    for ExtraFile { from, to } in wanted {
        let data = fs::read(source.join(from))?;
        let hash = sha256_hex(&data);
        let target = agent.join(to);
        match look(agent, to)? {
            Look::Absent => {
                let prior = files.get(to).cloned().unwrap_or_default();
                if record_and_run(&manifest, &mut files, notes, to, prior, hash, || {
                    if let Some(p) = target.parent() {
                        fs::create_dir_all(p)?;
                    }
                    fs::write(&target, &data)
                })? {
                    lay_n += 1;
                }
            }
            Look::File(cur) if files.get(to).is_some_and(|h| h.contains(&cur)) => {
                if cur != hash
                    && record_and_run(&manifest, &mut files, notes, to, vec![cur], hash, || {
                        replace(&target, &data)
                    })?
                {
                    ref_n += 1;
                }
            }
            Look::Other | Look::File(_) => {
                // A recorded file no longer matching what the airport wrote is the person's now; an unrecorded one never was.
                let changed = files.remove(to).is_some();
                notes.push(if changed {
                    changed_note(to)
                } else {
                    yours_note(to)
                });
            }
        }
    }

    let wanted_set: BTreeSet<&str> = wanted.iter().map(|f| f.to.as_str()).collect();
    for to in files.keys().cloned().collect::<Vec<_>>() {
        if wanted_set.contains(to.as_str()) {
            continue;
        }
        match look(agent, &to)? {
            Look::File(cur) if files.get(&to).is_some_and(|h| h.contains(&cur)) => {
                fs::remove_file(agent.join(&to))?;
                rem_n += 1;
            }
            Look::Absent => {}
            Look::Other | Look::File(_) => notes.push(changed_note(&to)),
        }
        files.remove(&to);
    }

    write_manifest(&manifest, &files)?;
    if lay_n + ref_n + rem_n > 0 {
        let p = agent.display();
        notes.push(format!(
            "Laid extras in {p}: {lay_n} new, {ref_n} refreshed, {rem_n} removed."
        ));
    }
    Ok(())
}

/// Records the hashes a file may hold before doing the work, so a kill in between leaves it recorded.
fn record_and_run(
    manifest: &Path,
    files: &mut BTreeMap<String, Vec<String>>,
    notes: &mut Vec<String>,
    to: &str,
    mut hashes: Vec<String>,
    new_hash: String,
    work: impl FnOnce() -> io::Result<()>,
) -> io::Result<bool> {
    hashes.push(new_hash.clone());
    files.insert(to.to_string(), hashes);
    write_manifest(manifest, files)?;
    match work() {
        Ok(()) => {
            files.insert(to.to_string(), vec![new_hash]);
            Ok(true)
        }
        Err(err) => {
            notes.push(format!("extras: could not lay {to}: {err}"));
            Ok(false)
        }
    }
}

fn yours_note(to: &str) -> String {
    format!("extras: {to} is yours: left as it is, the airport's copy is not laid")
}

fn changed_note(to: &str) -> String {
    format!("extras: {to} was changed by you: left as it is, and no longer the airport's")
}

#[cfg(test)]
#[path = "extras_tests.rs"]
mod tests;
