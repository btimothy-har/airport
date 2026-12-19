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

struct LockGuard(PathBuf);
impl Drop for LockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn io_err(e: io::Error) -> AirportError {
    AirportError::new(e.to_string())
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
    let mut staged = target.as_os_str().to_os_string();
    staged.push(format!(".new-{}", std::process::id()));
    let staged = PathBuf::from(staged);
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
        .and_then(|m| SystemTime::now().duration_since(m).ok())
        .unwrap_or(Duration::ZERO);
    if age < stale {
        return Ok(None);
    }
    // Two takers that both judged the lock stale can both win if the later rename moves the earlier one's fresh lock.
    let mut stale_os = dir.as_os_str().to_os_string();
    stale_os.push(format!(".{}.stale", std::process::id()));
    let stale_dir = PathBuf::from(stale_os);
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
            notes.push(format!(
                "extras: another install is laying extras into {}: run the install again when it ends",
                agent.display()
            ));
            return Ok(());
        };
        run(source, agent, &wanted, &mut notes).map_err(|e| e.to_string())
    })();
    if let Err(err) = res {
        notes.push(format!(
            "extras: could not use {}: {err}: extras were not laid",
            agent.display()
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
            notes.push(format!(
                "extras: {} cannot be read ({why}): nothing was laid or removed",
                manifest.display()
            ));
            return Ok(());
        }
    };
    for key in ignored {
        notes.push(format!(
            "extras: ignored {key} in {}: it is not an extras file",
            manifest.display()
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
        notes.push(format!(
            "Laid extras in {}: {lay_n} new, {ref_n} refreshed, {rem_n} removed.",
            agent.display()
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
mod tests {
    use super::*;
    use crate::test_env::env_of;
    use serde_json::json;
    use std::cell::{Cell, RefCell};
    use std::os::unix::fs::symlink;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Instant, UNIX_EPOCH};

    type SleepHook = Box<dyn FnMut(usize)>;

    struct Scratch(PathBuf);
    impl Scratch {
        fn new(label: &str) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let n = NEXT.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir()
                .join(format!("airport-extras-{}-{label}-{n}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const FIXTURE: &[(&str, &str)] = &[
        ("extras/a/skills/s/SKILL.md", "S1"),
        ("extras/a/skills/s/refs/x.md", "X1"),
        ("extras/a/skills/s/.DS_Store", "d"),
        ("extras/a/skills/loose.md", "l"),
        ("extras/a/README.md", "r"),
        ("extras/b/rules/r.md", "R1"),
        ("extras/b/rules/notes.txt", "n"),
        ("extras/b/rules/sub/deep.md", "m"),
        ("extras/b/rules/.hidden.md", "h"),
        ("extras/a/skills/s/.hidden/nested.md", "hd"),
        ("extras/b/agents/g.md", "G1"),
        ("extras/b/commands/c.md", "C1"),
        ("extras/w/WATCHDOG.yml", "W1"),
        ("extras/w/install.ts", "i"),
        ("extras/loose-top.md", "top"),
    ];

    const LAID: &[(&str, &str)] = &[
        ("WATCHDOG.yml", "W1"),
        ("agents/g.md", "G1"),
        ("commands/c.md", "C1"),
        ("rules/r.md", "R1"),
        ("skills/s/SKILL.md", "S1"),
        ("skills/s/refs/x.md", "X1"),
    ];

    fn sha(s: &str) -> String {
        format!("{:x}", Sha256::digest(s.as_bytes()))
    }
    fn yours(to: &str) -> String {
        format!("extras: {to} is yours: left as it is, the airport's copy is not laid")
    }
    fn changed(to: &str) -> String {
        format!("extras: {to} was changed by you: left as it is, and no longer the airport's")
    }
    fn read(root: &Path, rel: &str) -> String {
        fs::read_to_string(root.join(rel)).unwrap()
    }
    fn put(root: &Path, files: &[(&str, &str)]) {
        for (rel, body) in files {
            let p = root.join(rel);
            if let Some(parent) = p.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(p, body).unwrap();
        }
    }
    fn world(label: &str, files: &[(&str, &str)]) -> (Scratch, PathBuf, PathBuf) {
        let s = Scratch::new(label);
        let (src, agent) = (s.0.join("source"), s.0.join("agent"));
        fs::create_dir_all(&src).unwrap();
        put(&src, files);
        (s, src, agent)
    }
    fn walk_tree(root: &Path, dir: &Path, f: &mut impl FnMut(&Path, &str, &fs::Metadata)) {
        for entry in fs::read_dir(dir).unwrap() {
            let p = entry.unwrap().path();
            let rel = p.strip_prefix(root).unwrap().to_string_lossy();
            let meta = fs::symlink_metadata(&p).unwrap();
            f(&p, &rel, &meta);
            if meta.is_dir() {
                walk_tree(root, &p, f);
            }
        }
    }
    fn age_files(root: &Path) {
        let old = UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        walk_tree(root, root, &mut |p, _, m| {
            if m.is_file() {
                fs::File::open(p).unwrap().set_modified(old).unwrap();
            }
        });
    }
    fn snapshot(root: &Path) -> BTreeMap<String, String> {
        let mut seen = BTreeMap::new();
        walk_tree(root, root, &mut |p, rel, m| {
            let val = if m.file_type().is_symlink() {
                format!("link {}", fs::read_link(p).unwrap().display())
            } else if m.is_dir() {
                "dir".into()
            } else {
                let mtime = m.modified().unwrap().duration_since(UNIX_EPOCH).unwrap();
                format!("{} @{}", fs::read_to_string(p).unwrap(), mtime.as_nanos())
            };
            seen.insert(rel.into(), val);
        });
        seen
    }
    fn manifest_of(agent: &Path) -> Value {
        serde_json::from_str(&read(agent, EXTRAS_MANIFEST)).unwrap()
    }
    fn manifest_for(pairs: &[(&str, &str)], except: &[&str]) -> Value {
        let files: serde_json::Map<String, Value> = pairs
            .iter()
            .filter(|(to, _)| !except.contains(to))
            .map(|(to, body)| ((*to).into(), json!([sha(body)])))
            .collect();
        json!({ "version": 1, "files": files })
    }
    fn laid_line(agent: &Path, a: usize, r: usize, d: usize) -> String {
        let p = agent.display();
        format!("Laid extras in {p}: {a} new, {r} refreshed, {d} removed.")
    }

    struct FakeClock {
        now: Cell<Instant>,
        slept: Cell<Duration>,
        calls: Cell<usize>,
        hook: RefCell<Option<SleepHook>>,
    }
    impl FakeClock {
        fn new(hook: Option<SleepHook>) -> Self {
            Self {
                now: Cell::new(Instant::now()),
                slept: Cell::new(Duration::ZERO),
                calls: Cell::new(0),
                hook: RefCell::new(hook),
            }
        }
    }
    impl Clock for FakeClock {
        fn now(&self) -> Instant {
            self.now.get()
        }
        fn sleep(&self, d: Duration) {
            self.now.set(self.now.get() + d);
            self.slept.set(self.slept.get() + d);
            let n = self.calls.get() + 1;
            self.calls.set(n);
            if let Some(h) = self.hook.borrow_mut().as_mut() {
                h(n);
            }
        }
    }

    #[test]
    fn agent_folder_resolves_pi_coding_agent_dir_then_home_then_none() {
        type Case<'a> = (&'a [(&'a str, &'a str)], Option<&'a str>);
        let cases: &[Case<'_>] = &[
            (&[("PI_CODING_AGENT_DIR", "/a"), ("HOME", "/h")], Some("/a")),
            (
                &[("PI_CODING_AGENT_DIR", ""), ("HOME", "/h")],
                Some("/h/.omp/agent"),
            ),
            (&[("HOME", "/h")], Some("/h/.omp/agent")),
            (&[("HOME", "")], None),
            (&[("PI_CODING_AGENT_DIR", ""), ("HOME", "")], None),
            (&[], None),
        ];
        for (pairs, expected) in cases {
            assert_eq!(agent_folder(&env_of(pairs)), expected.map(PathBuf::from));
        }
    }

    #[test]
    fn first_install_and_idempotent_reinstall() {
        let (s, src, agent) = world("first", FIXTURE);
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        let outside = s.0.join("src-outside");
        put(
            &outside,
            &[
                ("ext.md", "EXT"),
                ("SKILL.md", "SYM"),
                ("agents/z.md", "Z1"),
            ],
        );
        put(&src, &[("extras/a/skills/s/Icon\r", "mac")]);
        symlink(outside.join("ext.md"), src.join("extras/b/rules/sym.md")).unwrap();
        symlink(&outside, src.join("extras/a/skills/sym-skill")).unwrap();
        symlink(&outside, src.join("extras/sym-unit")).unwrap();
        assert_eq!(lay_extras(&src, &agent), vec![laid_line(&agent, 6, 0, 0)]);
        let snap = snapshot(&agent);
        let actual: Vec<&str> = snap
            .iter()
            .filter(|(_, v)| *v != "dir")
            .map(|(k, _)| k.as_str())
            .collect();
        let mut want: Vec<&str> = LAID.iter().map(|(k, _)| *k).collect();
        want.push(EXTRAS_MANIFEST);
        want.sort();
        assert_eq!(actual, want);
        for (to, body) in LAID {
            assert_eq!(read(&agent, to), *body);
        }
        assert_eq!(manifest_of(&agent), manifest_for(LAID, &[]));
        let raw = read(&agent, EXTRAS_MANIFEST);
        assert!(raw.ends_with('\n'));
        assert!(raw.contains("  \"version\": 1,\n  \"files\": {\n    \"WATCHDOG.yml\": [\n"));

        age_files(&agent);
        let before = snapshot(&agent);
        assert!(lay_extras(&src, &agent).is_empty());
        assert_eq!(snapshot(&agent), before);
    }

    #[test]
    fn duplicate_target_across_units_is_refused() {
        let (_s, src, agent) = world(
            "dup",
            &[("extras/a/rules/r.md", "1"), ("extras/b/rules/r.md", "2")],
        );
        let msg = "extras: rules/r.md is in both extras/a/rules/r.md and extras/b/rules/r.md";
        assert_eq!(extra_files(&src).unwrap_err().message, msg);
        let p = agent.display();
        let want = format!("extras: could not use {p}: {msg}: extras were not laid");
        assert_eq!(lay_extras(&src, &agent), vec![want]);
        assert!(!agent.exists());
    }

    #[test]
    fn source_update_refreshes_owned_leaves_edited_and_relays_deleted() {
        let (_s, src, agent) = world("refresh", FIXTURE);
        lay_extras(&src, &agent);
        put(
            &src,
            &[
                ("extras/b/rules/r.md", "R2"),
                ("extras/b/agents/g.md", "G2"),
            ],
        );
        put(&agent, &[("agents/g.md", "MINE")]);
        fs::remove_file(agent.join("commands/c.md")).unwrap();
        age_files(&agent);
        let before = snapshot(&agent);
        let notes = lay_extras(&src, &agent);
        assert_eq!(
            notes,
            vec![changed("agents/g.md"), laid_line(&agent, 1, 1, 0)]
        );
        let after = snapshot(&agent);
        assert_eq!(read(&agent, "rules/r.md"), "R2");
        assert_eq!(read(&agent, "commands/c.md"), "C1");
        for f in [
            "WATCHDOG.yml",
            "agents/g.md",
            "skills/s/SKILL.md",
            "skills/s/refs/x.md",
        ] {
            assert_eq!(after[f], before[f], "{f}");
        }
        let kept = [
            ("WATCHDOG.yml", "W1"),
            ("commands/c.md", "C1"),
            ("rules/r.md", "R2"),
            ("skills/s/SKILL.md", "S1"),
            ("skills/s/refs/x.md", "X1"),
        ];
        assert_eq!(manifest_of(&agent), manifest_for(&kept, &[]));
        assert_eq!(lay_extras(&src, &agent), vec![yours("agents/g.md")]);
    }

    #[test]
    fn dropped_source_unit_removes_only_unchanged_owned_files() {
        let (_s, src, agent) = world("drop", FIXTURE);
        lay_extras(&src, &agent);
        fs::remove_dir_all(src.join("extras/b")).unwrap();
        put(&agent, &[("rules/r.md", "MINE")]);
        fs::remove_file(agent.join("agents/g.md")).unwrap();
        let notes = lay_extras(&src, &agent);
        assert_eq!(
            notes,
            vec![changed("rules/r.md"), laid_line(&agent, 0, 0, 1)]
        );
        assert_eq!(read(&agent, "rules/r.md"), "MINE");
        assert_eq!(fs::read_dir(agent.join("commands")).unwrap().count(), 0);
        let kept = [
            ("WATCHDOG.yml", "W1"),
            ("skills/s/SKILL.md", "S1"),
            ("skills/s/refs/x.md", "X1"),
        ];
        assert_eq!(manifest_of(&agent), manifest_for(&kept, &[]));
    }

    #[test]
    fn preexisting_user_file_is_left_untouched_and_unrecorded() {
        let targets = [
            "rules/r.md",
            "agents/g.md",
            "commands/c.md",
            "WATCHDOG.yml",
            "skills/s/SKILL.md",
        ];
        for t in targets {
            let (_s, src, agent) = world(&format!("user-{}", t.replace('/', "_")), FIXTURE);
            put(&agent, &[(t, "MINE")]);
            let want = vec![yours(t), laid_line(&agent, 5, 0, 0)];
            assert_eq!(lay_extras(&src, &agent), want, "{t}");
            assert_eq!(read(&agent, t), "MINE");
            assert_eq!(manifest_of(&agent), manifest_for(LAID, &[t]));
        }
    }

    #[test]
    fn non_extras_keys_in_manifest_are_ignored_untouched_and_dropped() {
        let (s, src, agent) = world("ignored", FIXTURE);
        put(&s.0, &[("outside", "X")]);
        put(
            &agent,
            &[
                ("notes.txt", "N"),
                ("rules/sub/x.md", "M"),
                ("skills/x.md", "D"),
            ],
        );
        let mf = agent.join(EXTRAS_MANIFEST);
        let bad = [
            ("../outside", "X"),
            ("notes.txt", "N"),
            ("rules/sub/x.md", "M"),
            ("skills/../../outside", "X"),
            ("skills/./x.md", "D"),
        ];
        let map: serde_json::Map<String, Value> = bad
            .iter()
            .map(|(k, v)| ((*k).into(), json!([sha(v)])))
            .collect();
        fs::write(&mf, json!({ "version": 1, "files": map }).to_string()).unwrap();

        let p = mf.display();
        let mut want: Vec<String> = bad
            .iter()
            .map(|(k, _)| format!("extras: ignored {k} in {p}: it is not an extras file"))
            .collect();
        want.push(laid_line(&agent, 6, 0, 0));
        assert_eq!(lay_extras(&src, &agent), want);
        assert_eq!(read(&s.0, "outside"), "X");
        assert_eq!(read(&agent, "notes.txt"), "N");
        assert_eq!(read(&agent, "rules/sub/x.md"), "M");
        assert_eq!(read(&agent, "skills/x.md"), "D");
        assert_eq!(manifest_of(&agent), manifest_for(LAID, &[]));
    }

    #[test]
    fn damaged_or_invalid_manifest_and_empty_source_stop_without_changes() {
        let cases = [
            ("{", "it is not valid JSON"),
            ("null", "its version is not 1"),
            ("[]", "its version is not 1"),
            (r#"{"version":2,"files":{}}"#, "its version is not 1"),
            (r#"{"version":1}"#, "it has no files map"),
            (
                r#"{"version":1,"files":{"rules/r.md":"abc"}}"#,
                "it has no files map",
            ),
        ];
        for (i, (text, why)) in cases.iter().enumerate() {
            let (_s, src, agent) = world(&format!("bad-{i}"), FIXTURE);
            put(&agent, &[(EXTRAS_MANIFEST, text), ("rules/r.md", "R1")]);
            age_files(&agent);
            let before = snapshot(&agent);
            let mf = agent.join(EXTRAS_MANIFEST);
            let p = mf.display();
            let want = format!("extras: {p} cannot be read ({why}): nothing was laid or removed");
            assert_eq!(lay_extras(&src, &agent), vec![want]);
            assert_eq!(snapshot(&agent), before);
        }

        let (s, src, agent) = world("manifest-dir", FIXTURE);
        fs::create_dir_all(agent.join(EXTRAS_MANIFEST)).unwrap();
        let notes = lay_extras(&src, &agent);
        assert_eq!(notes.len(), 1);
        assert!(notes[0].starts_with(&format!("extras: could not use {}:", agent.display())));
        assert!(!agent.join(EXTRAS_LOCK).exists());

        let (_s2, src2, agent2) = world("empty-src", FIXTURE);
        lay_extras(&src2, &agent2);
        age_files(&agent2);
        let before = snapshot(&agent2);
        let empty = s.0.join("empty");
        fs::create_dir_all(&empty).unwrap();
        let msg = "extras: this airport carries no extras: nothing was laid or removed";
        assert_eq!(lay_extras(&empty, &agent2), vec![msg]);
        assert_eq!(snapshot(&agent2), before);
    }

    #[test]
    fn symlinks_at_target_or_ancestor_are_treated_as_persons() {
        let places = [
            ("rules/r.md", "extras/b/rules/r.md", "rules/r.md", ""),
            ("rules/r.md", "extras/b/rules/r.md", "rules", "r.md"),
            (
                "skills/s/SKILL.md",
                "extras/a/skills/s/SKILL.md",
                "skills/s",
                "SKILL.md",
            ),
            (
                "skills/s/refs/x.md",
                "extras/a/skills/s/refs/x.md",
                "skills/s/refs",
                "x.md",
            ),
        ];
        for (target, from, link_at, inside) in places {
            for op in ["lay", "refresh", "remove"] {
                let files: Vec<_> = FIXTURE
                    .iter()
                    .copied()
                    .filter(|(f, _)| op != "remove" || *f != from)
                    .collect();
                let tag = format!("sym-{op}-{}", link_at.replace('/', "_"));
                let (s, src, agent) = world(&tag, &files);
                let out = s.0.join("outside");
                fs::create_dir_all(&out).unwrap();
                let inner = if inside.is_empty() { "file" } else { inside };
                if op != "lay" {
                    put(&out, &[(inner, "THEIRS")]);
                }
                let link_path = agent.join(link_at);
                fs::create_dir_all(link_path.parent().unwrap()).unwrap();
                let dest = if inside.is_empty() {
                    out.join("file")
                } else {
                    out.clone()
                };
                symlink(dest, &link_path).unwrap();
                if op != "lay" {
                    let mf = json!({ "version": 1, "files": { target: [sha("THEIRS")] } });
                    put(&agent, &[(EXTRAS_MANIFEST, &mf.to_string())]);
                }
                age_files(&out);
                let behind = snapshot(&out);
                let notes = lay_extras(&src, &agent);
                let want = if op == "lay" {
                    yours(target)
                } else {
                    changed(target)
                };
                assert!(notes.contains(&want), "{op} {link_at}: {notes:?}");
                assert_eq!(snapshot(&out), behind);
                assert!(
                    fs::symlink_metadata(&link_path)
                        .unwrap()
                        .file_type()
                        .is_symlink()
                );
            }
        }
    }

    #[test]
    fn lock_contention_waits_with_clock_releases_on_retry_and_takes_over_stale() {
        let (_s, src, agent) = world("lock-held", FIXTURE);
        fs::create_dir_all(agent.join(EXTRAS_LOCK)).unwrap();
        let clock = FakeClock::new(None);
        let p = agent.display();
        let busy = format!(
            "extras: another install is laying extras into {p}: run the install again when it ends"
        );
        assert_eq!(
            lay_extras_with_clock(&src, &agent, Duration::from_millis(100), &clock),
            vec![busy]
        );
        assert!(clock.slept.get() >= Duration::from_millis(100));
        assert!(!agent.join(EXTRAS_MANIFEST).exists());

        let (_s, src, agent) = world("lock-wait", FIXTURE);
        let lock = agent.join(EXTRAS_LOCK);
        fs::create_dir_all(&lock).unwrap();
        let lock_c = lock.clone();
        let hook = Box::new(move |n| {
            if n == 2 {
                fs::remove_dir(&lock_c).unwrap();
            }
        });
        let clock = FakeClock::new(Some(hook));
        assert_eq!(
            lay_extras_with_clock(&src, &agent, Duration::from_secs(5), &clock),
            vec![laid_line(&agent, 6, 0, 0)]
        );
        assert_eq!(clock.calls.get(), 2);
        assert!(!lock.exists());

        let (_s, src, agent) = world("lock-stale", FIXTURE);
        let lock = agent.join(EXTRAS_LOCK);
        fs::create_dir_all(&lock).unwrap();
        fs::File::open(&lock)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(120))
            .unwrap();
        let clock = FakeClock::new(None);
        assert_eq!(
            lay_extras_with_clock(&src, &agent, Duration::from_millis(100), &clock),
            vec![laid_line(&agent, 6, 0, 0)]
        );
        assert_eq!(clock.calls.get(), 0);
        assert!(!lock.exists());
        assert!(
            !agent
                .join(format!("{EXTRAS_LOCK}.{}.stale", std::process::id()))
                .exists()
        );
    }

    #[test]
    fn agent_file_error_failed_refresh_and_replace_cleanup() {
        let (_s, src, agent) = world("agent-file", FIXTURE);
        fs::write(&agent, "x").unwrap();
        let notes = lay_extras(&src, &agent);
        assert_eq!(notes.len(), 1);
        assert!(notes[0].starts_with(&format!("extras: could not use {}:", agent.display())));
        assert!(notes[0].ends_with(": extras were not laid"));

        let (_s, src, agent) = world("refresh-fail", FIXTURE);
        lay_extras(&src, &agent);
        put(&src, &[("extras/b/rules/r.md", "R2")]);
        let obstacle = agent.join(format!("rules/r.md.new-{}", std::process::id()));
        fs::create_dir(&obstacle).unwrap();
        let notes = lay_extras(&src, &agent);
        assert_eq!(notes.len(), 1);
        assert!(notes[0].starts_with("extras: could not lay rules/r.md: "));
        assert_eq!(read(&agent, "rules/r.md"), "R1");
        let mf = || manifest_of(&agent)["files"]["rules/r.md"].clone();
        assert_eq!(mf(), json!([sha("R1"), sha("R2")]));
        fs::remove_dir(&obstacle).unwrap();
        assert_eq!(lay_extras(&src, &agent), vec![laid_line(&agent, 0, 1, 0)]);
        assert_eq!(read(&agent, "rules/r.md"), "R2");
        assert_eq!(mf(), json!([sha("R2")]));

        let s = Scratch::new("replace-fail");
        let dir = s.0.join("target-is-dir");
        fs::create_dir(&dir).unwrap();
        assert!(replace(&dir, b"hello").is_err());
        let staged =
            s.0.join(format!("target-is-dir.new-{}", std::process::id()));
        assert!(!staged.exists());
    }

    #[test]
    fn manifest_is_written_before_lay_and_refresh_work_runs() {
        use std::os::unix::fs::PermissionsExt;
        let pairs = [
            ("extras/w/WATCHDOG.yml", "W1"),
            ("extras/b/rules/r.md", "R1"),
        ];
        let (_s, src, agent) = world("manifest-first", &pairs);
        let mf_block = agent.join(format!("{EXTRAS_MANIFEST}.new-{}", std::process::id()));
        let mf = || manifest_of(&agent)["files"]["WATCHDOG.yml"].clone();

        // Block manifest write before first lay: WATCHDOG.yml must not be created.
        fs::create_dir_all(&mf_block).unwrap();
        let notes = lay_extras(&src, &agent);
        fs::remove_dir(&mf_block).unwrap();
        assert!(notes.iter().any(|n| n.contains("could not use")));
        assert!(!agent.join("WATCHDOG.yml").exists());

        // Abort run on the second target before final write_manifest: WATCHDOG.yml is recorded.
        let rules_dir = agent.join("rules");
        fs::create_dir_all(&rules_dir).unwrap();
        let chmod = |m| fs::set_permissions(&rules_dir, fs::Permissions::from_mode(m)).unwrap();
        chmod(0o000);
        let notes = lay_extras(&src, &agent);
        chmod(0o755);
        assert!(notes.iter().any(|n| n.contains("could not use")));
        assert_eq!(read(&agent, "WATCHDOG.yml"), "W1");
        assert_eq!(mf(), json!([sha("W1")]));

        // Block manifest write before refresh: WATCHDOG.yml must keep W1 (not overwritten with W2).
        put(&src, &[("extras/w/WATCHDOG.yml", "W2")]);
        fs::create_dir(&mf_block).unwrap();
        let notes = lay_extras(&src, &agent);
        fs::remove_dir(&mf_block).unwrap();
        assert!(notes.iter().any(|n| n.contains("could not use")));
        assert_eq!(read(&agent, "WATCHDOG.yml"), "W1");
        assert_eq!(mf(), json!([sha("W1")]));
    }
}
