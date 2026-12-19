use super::*;
use crate::test_env::env_of;
use serde_json::json;
use std::cell::{Cell, RefCell};
use std::os::unix::fs::{PermissionsExt, symlink};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Instant, UNIX_EPOCH};

type SleepHook = Box<dyn FnMut(usize)>;

struct Scratch(PathBuf);
impl Scratch {
    fn new(label: &str) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("airport-extras-{}-{label}-{n}", std::process::id()));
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
    ("extras/a/skills/s/.hidden/nested.md", "hd"),
    ("extras/a/skills/loose.md", "l"),
    ("extras/a/README.md", "r"),
    ("extras/b/rules/r.md", "R1"),
    ("extras/b/rules/notes.txt", "n"),
    ("extras/b/rules/sub/deep.md", "m"),
    ("extras/b/rules/.hidden.md", "h"),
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
fn scratch_agent(label: &str, files: &[(&str, &str)]) -> (Scratch, PathBuf, PathBuf) {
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
fn locked_agent(label: &str) -> (Scratch, PathBuf, PathBuf, PathBuf) {
    let (s, src, agent) = scratch_agent(label, FIXTURE);
    let lock = agent.join(EXTRAS_LOCK);
    fs::create_dir_all(&lock).unwrap();
    (s, src, agent, lock)
}

struct FakeClock {
    now: Cell<Instant>,
    slept: Cell<Duration>,
    calls: Cell<usize>,
    hook: RefCell<Option<SleepHook>>,
}
impl FakeClock {
    fn new(hook: Option<SleepHook>) -> Self {
        let (now, slept, calls) = (
            Cell::new(Instant::now()),
            Cell::new(Duration::ZERO),
            Cell::new(0),
        );
        Self {
            now,
            slept,
            calls,
            hook: RefCell::new(hook),
        }
    }
}
impl Clock for FakeClock {
    fn now(&self) -> Instant {
        self.now.get()
    }
    fn epoch_ms(&self) -> i64 {
        0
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
    let (s, src, agent) = scratch_agent("first", FIXTURE);
    assert_eq!(
        sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    let out = s.0.join("src-outside");
    put(
        &out,
        &[
            ("ext.md", "EXT"),
            ("SKILL.md", "SYM"),
            ("agents/z.md", "Z1"),
        ],
    );
    put(&src, &[("extras/a/skills/s/Icon\r", "mac")]);
    symlink(out.join("ext.md"), src.join("extras/b/rules/sym.md")).unwrap();
    symlink(&out, src.join("extras/a/skills/sym-skill")).unwrap();
    symlink(&out, src.join("extras/sym-unit")).unwrap();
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
    let (_s, src, agent) = scratch_agent(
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
    let (_s, src, agent) = scratch_agent("refresh", FIXTURE);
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
    let want = vec![changed("agents/g.md"), laid_line(&agent, 1, 1, 0)];
    assert_eq!(lay_extras(&src, &agent), want);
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
    let (_s, src, agent) = scratch_agent("drop", FIXTURE);
    lay_extras(&src, &agent);
    fs::remove_dir_all(src.join("extras/b")).unwrap();
    put(&agent, &[("rules/r.md", "MINE")]);
    fs::remove_file(agent.join("agents/g.md")).unwrap();
    let want = vec![changed("rules/r.md"), laid_line(&agent, 0, 0, 1)];
    assert_eq!(lay_extras(&src, &agent), want);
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
    for t in [
        "rules/r.md",
        "agents/g.md",
        "commands/c.md",
        "WATCHDOG.yml",
        "skills/s/SKILL.md",
    ] {
        let (_s, src, agent) = scratch_agent(&format!("user-{}", t.replace('/', "_")), FIXTURE);
        put(&agent, &[(t, "MINE")]);
        let want = vec![yours(t), laid_line(&agent, 5, 0, 0)];
        assert_eq!(lay_extras(&src, &agent), want, "{t}");
        assert_eq!(read(&agent, t), "MINE");
        assert_eq!(manifest_of(&agent), manifest_for(LAID, &[t]));
    }
}

#[test]
fn non_extras_keys_in_manifest_are_ignored_untouched_and_dropped() {
    let (s, src, agent) = scratch_agent("ignored", FIXTURE);
    let locals = [
        ("notes.txt", "N"),
        ("rules/sub/x.md", "M"),
        ("skills/x.md", "D"),
    ];
    put(&s.0, &[("outside", "X")]);
    put(&agent, &locals);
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
    for (k, v) in locals {
        assert_eq!(read(&agent, k), v);
    }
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
        let (_s, src, agent) = scratch_agent(&format!("bad-{i}"), FIXTURE);
        put(&agent, &[(EXTRAS_MANIFEST, text), ("rules/r.md", "R1")]);
        age_files(&agent);
        let before = snapshot(&agent);
        let p = agent.join(EXTRAS_MANIFEST);
        let want = format!(
            "extras: {} cannot be read ({why}): nothing was laid or removed",
            p.display()
        );
        assert_eq!(lay_extras(&src, &agent), vec![want]);
        assert_eq!(snapshot(&agent), before);
    }

    let (s, src, agent) = scratch_agent("manifest-dir", FIXTURE);
    fs::create_dir_all(agent.join(EXTRAS_MANIFEST)).unwrap();
    let notes = lay_extras(&src, &agent);
    assert_eq!(notes.len(), 1);
    assert!(notes[0].starts_with(&format!("extras: could not use {}:", agent.display())));
    assert!(!agent.join(EXTRAS_LOCK).exists());

    let (_s2, src2, agent2) = scratch_agent("empty-src", FIXTURE);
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
            let (s, src, agent) =
                scratch_agent(&format!("sym-{op}-{}", link_at.replace('/', "_")), &files);
            let out = s.0.join("outside");
            fs::create_dir_all(&out).unwrap();
            let inner = if inside.is_empty() { "file" } else { inside };
            if op != "lay" {
                put(&out, &[(inner, "THEIRS")]);
                let mf = json!({ "version": 1, "files": { target: [sha("THEIRS")] } });
                put(&agent, &[(EXTRAS_MANIFEST, &mf.to_string())]);
            }
            let link_path = agent.join(link_at);
            fs::create_dir_all(link_path.parent().unwrap()).unwrap();
            let dest = if inside.is_empty() {
                out.join("file")
            } else {
                out.clone()
            };
            symlink(dest, &link_path).unwrap();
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
    let (_s, src, agent, _lock) = locked_agent("lock-held");
    let clock = FakeClock::new(None);
    let p = agent.display();
    let busy = format!(
        "extras: another install is laying extras into {p}: run the install again when it ends"
    );
    let notes = lay_extras_with_clock(&src, &agent, Duration::from_millis(100), &clock);
    assert_eq!(notes, vec![busy]);
    assert!(clock.slept.get() >= Duration::from_millis(100));
    assert!(!agent.join(EXTRAS_MANIFEST).exists());

    let (_s, src, agent, lock) = locked_agent("lock-wait");
    let lock_c = lock.clone();
    let hook = Box::new(move |n| {
        if n == 2 {
            fs::remove_dir(&lock_c).unwrap();
        }
    });
    let clock = FakeClock::new(Some(hook));
    let notes = lay_extras_with_clock(&src, &agent, Duration::from_secs(5), &clock);
    assert_eq!(notes, vec![laid_line(&agent, 6, 0, 0)]);
    assert_eq!(clock.calls.get(), 2);
    assert!(!lock.exists());

    let (_s, src, agent, lock) = locked_agent("lock-stale");
    let old = SystemTime::now() - Duration::from_secs(120);
    fs::File::open(&lock).unwrap().set_modified(old).unwrap();
    let clock = FakeClock::new(None);
    let notes = lay_extras_with_clock(&src, &agent, Duration::from_millis(100), &clock);
    assert_eq!(notes, vec![laid_line(&agent, 6, 0, 0)]);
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
    let (_s, src, agent) = scratch_agent("agent-file", FIXTURE);
    fs::write(&agent, "x").unwrap();
    let notes = lay_extras(&src, &agent);
    assert_eq!(notes.len(), 1);
    assert!(notes[0].starts_with(&format!("extras: could not use {}:", agent.display())));
    assert!(notes[0].ends_with(": extras were not laid"));

    let (_s, src, agent) = scratch_agent("refresh-fail", FIXTURE);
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
    assert!(
        !s.0.join(format!("target-is-dir.new-{}", std::process::id()))
            .exists()
    );
}

#[test]
fn manifest_is_written_before_lay_and_refresh_work_runs() {
    let pairs = [
        ("extras/w/WATCHDOG.yml", "W1"),
        ("extras/b/rules/r.md", "R1"),
    ];
    let (_s, src, agent) = scratch_agent("manifest-first", &pairs);
    let mf_block = agent.join(format!("{EXTRAS_MANIFEST}.new-{}", std::process::id()));
    let mf = || manifest_of(&agent)["files"]["WATCHDOG.yml"].clone();
    let run_blocked = || {
        fs::create_dir_all(&mf_block).unwrap();
        let notes = lay_extras(&src, &agent);
        fs::remove_dir(&mf_block).unwrap();
        assert!(notes.iter().any(|n| n.contains("could not use")));
    };

    // Block manifest write before first lay: WATCHDOG.yml must not be created.
    run_blocked();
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
    run_blocked();
    assert_eq!(read(&agent, "WATCHDOG.yml"), "W1");
    assert_eq!(mf(), json!([sha("W1")]));
}
