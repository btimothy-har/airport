use super::*;
use std::os::unix::fs::{PermissionsExt, symlink};

struct Fixture {
    root: PathBuf,
    copy: PathBuf,
    target: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("airport-import-test-{}", random_hex(16).unwrap()));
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
        admit(&self.copy, &self.target, &[], None, None)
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
        let err = admit(&copy, &target, &forbidden, None, server_db.as_deref())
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
        let err = admit(&copy, &target, &forbidden, None, server_db.as_deref())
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
    for (in_server_home_db, expected) in [
        (
            false,
            "destination already exists: the destination already has a database; if it is an empty one a server created, move it aside",
        ),
        (
            true,
            "destination already exists: the server home already has a database; if it is an empty one a server created, move it aside",
        ),
    ] {
        let f = Fixture::new();
        let (stage, staging_dir) = f.stage();
        fs::write(stage.database(), b"our verified file").unwrap();
        fs::write(&f.target, b"keep").unwrap();

        let err = stage.publish(&f.target, in_server_home_db).unwrap_err();
        assert_eq!(err, expected);
        assert_eq!(fs::read(&f.target).unwrap(), b"keep");
        assert!(!staging_dir.exists());
    }
}

#[test]
fn a_late_target_sidecar_prevents_publication() {
    let f = Fixture::new();
    let (stage, staging_dir) = f.stage();
    let sidecar = f.target.with_file_name("server.db-wal");
    fs::write(&sidecar, b"keep").unwrap();

    let err = stage.publish(&f.target, false).unwrap_err();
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

        let err = stage.publish(&f.target, false).unwrap_err();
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

    assert!(stage.publish(&f.target, false).unwrap().is_empty());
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

    let result = stage.publish(&f.target, false);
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
    let warnings = stage.publish(&f.target, false).unwrap();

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

#[test]
fn admitting_into_server_home_holds_home_lock_until_inputs_drop_and_removes_created_lock() {
    let f = Fixture::new();
    let home = f.root.join("server-home");
    let inputs = admit(&f.copy, &home.join("airport.db"), &[], Some(&home), None).unwrap();

    assert_eq!(
        HomeLock::acquire(&home).err().as_deref(),
        Some("server already running for this home")
    );
    drop(inputs);
    assert!(!home.join("server.lock").exists());
}
