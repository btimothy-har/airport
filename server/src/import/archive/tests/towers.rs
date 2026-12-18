use super::*;
use std::os::unix::fs::symlink;

#[test]
fn empty_spaces_and_dir_without_store_return_no_towers() {
    let tmp = TempDir::new("empty");
    fs::create_dir_all(tmp.spaces().join("no-store")).unwrap();
    let scan = towers(tmp.path()).unwrap();
    assert!(scan.towers.is_empty());
    assert_eq!(
        scan.skipped_tower_directories,
        vec![SkippedTowerDirectory {
            directory_position: 1,
            reason: SkippedTowerDirectoryReason::MissingStore,
        }]
    );
}

#[test]
fn parses_repo_and_folder_towers_drops_inbox_pane_and_allows_shared_place() {
    let tmp = TempDir::new("valid-towers");
    let mut west_two = tower_doc("west-two", "West Two");
    west_two["repo"] = json!({"key": "repo-west", "main": "/sample/main", "label": "West"});
    write_tower(tmp.path(), "west", west_repo_doc("West Label", true));
    write_tower(tmp.path(), "west-two", west_two);
    write_tower(tmp.path(), "east", tower_doc("east", "East"));

    let found = towers(tmp.path()).unwrap().towers;
    assert_eq!(found.len(), 3);
    let (east, west, west_two) = (&found[0], &found[1], &found[2]);

    assert_eq!(
        (east.id.as_str(), east.label.as_str(), east.folder.as_str()),
        ("east", "East", "/sample/east")
    );
    assert!(east.space_folder.is_none() && east.repo.is_none() && east.controller.is_none());

    assert_eq!(west.id, "west");
    assert_eq!(west.space_folder.as_deref(), Some("/sample/space-west"));
    let repo = west.repo.as_ref().unwrap();
    assert_eq!(
        (repo.key.as_str(), repo.main.as_str(), repo.label.as_str()),
        ("repo-west", "/sample/main", "West")
    );
    let ctrl = west.controller.as_ref().unwrap();
    assert_eq!(
        (
            ctrl.terminal.as_str(),
            ctrl.tab.as_str(),
            ctrl.since,
            ctrl.launched
        ),
        ("seat1", "tab1", 70, 80)
    );
    assert!(!serde_json::to_string(ctrl).unwrap().contains("inboxPane"));

    assert_eq!(west_two.id, "west-two");
    assert_eq!(west_two.repo.as_ref().unwrap().key, "repo-west");
}

#[test]
fn refuses_symlinks_and_hard_links_under_spaces() {
    let valid = tower_doc("west", "West").to_string();
    let outside = TempDir::new("outside");
    let out_store = outside.path().join("store.json");
    fs::write(&out_store, &valid).unwrap();

    let check = |label: &str, setup: &dyn Fn(&Path)| {
        let tmp = TempDir::new(label);
        setup(tmp.path());
        assert!(
            towers(tmp.path()).unwrap_err().contains("symlink"),
            "{label}"
        );
    };
    check("dir-link", &|p| {
        symlink(outside.path(), p.join("spaces/west")).unwrap()
    });
    check("backup-dir-link", &|p| {
        symlink(outside.path(), p.join("spaces/west.bak")).unwrap()
    });
    check("file-link", &|p| {
        fs::create_dir_all(p.join("spaces/west")).unwrap();
        symlink(&out_store, p.join("spaces/west/store.json")).unwrap();
    });
    check("broken-link", &|p| {
        fs::create_dir_all(p.join("spaces/west")).unwrap();
        symlink(
            outside.path().join("missing.json"),
            p.join("spaces/west/store.json"),
        )
        .unwrap();
    });
    check("nested-link", &|p| {
        write_store(p, "west", &valid);
        fs::create_dir_all(p.join("spaces/west/sessions")).unwrap();
        symlink(&out_store, p.join("spaces/west/sessions/link")).unwrap();
    });
    check("root-reports-link", &|p| {
        write_store(p, "west", &valid);
        symlink(&out_store, p.join("reports")).unwrap();
    });
    check("root-no-reports-link", &|p| {
        write_store(p, "west", &valid);
        symlink(&out_store, p.join("no-reports")).unwrap();
    });

    let hard_link = TempDir::new("hard-link");
    let store = write_store(hard_link.path(), "west", &valid);
    fs::hard_link(&store, hard_link.spaces().join("alias.json")).unwrap();
    assert!(
        towers(hard_link.path())
            .unwrap_err()
            .contains("regular file")
    );

    for (label, rel) in [
        ("root-marker-dir", "reports"),
        ("tower-marker-dir", "spaces/west/no-reports"),
    ] {
        let dir = TempDir::new(label);
        write_store(dir.path(), "west", &valid);
        fs::create_dir_all(dir.path().join(rel)).unwrap();
        assert!(
            towers(dir.path()).unwrap_err().contains("regular file"),
            "{label}"
        );
    }
}

#[test]
fn reports_and_ignores_non_tower_backup_and_missing_store_directories() {
    let tmp = TempDir::new("dir-names");
    let max_len = "a".repeat(80);
    let too_long = "b".repeat(81);
    write_tower(tmp.path(), "a", tower_doc("a", "Short"));
    write_tower(tmp.path(), &max_len, tower_doc(&max_len, "Max"));
    for ignored in [
        "west.bak",
        "west.backup",
        "west.2026-12-18",
        ".backup",
        "not.an.id",
        "west backup",
        too_long.as_str(),
        "café",
    ] {
        write_store(tmp.path(), ignored, "{corrupt backup json");
    }
    symlink(tmp.path().join("x"), tmp.spaces().join("west.bak/link")).unwrap();
    write_store(tmp.path(), "backups/west", "{corrupt nested backup");
    fs::create_dir_all(tmp.spaces().join("a-missing")).unwrap();
    fs::write(tmp.spaces().join("0-not-a-directory"), "").unwrap();
    let scan = towers(tmp.path()).unwrap();
    let ids: Vec<&str> = scan.towers.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(ids, vec!["a", max_len.as_str()]);
    let summary = copy_scan(&target_db(), &legacy_db(), &scratch_db(), scan).unwrap();
    assert_eq!(
        serde_json::to_value(&summary.skipped_tower_directories).unwrap(),
        json!([
            {"directory_position": 1, "reason": "invalid_name"},
            {"directory_position": 3, "reason": "missing_store"},
            {"directory_position": 5, "reason": "missing_store"},
            {"directory_position": 6, "reason": "invalid_name"},
            {"directory_position": 7, "reason": "invalid_name"},
            {"directory_position": 8, "reason": "invalid_name"},
            {"directory_position": 9, "reason": "invalid_name"},
            {"directory_position": 10, "reason": "invalid_name"},
            {"directory_position": 11, "reason": "invalid_name"},
            {"directory_position": 12, "reason": "invalid_name"}
        ]),
    );
}

#[test]
fn preserves_reports_setting_with_legacy_marker_precedence() {
    let cases: &[(&str, &[&str], bool)] = &[
        ("no markers", &[], false),
        ("root reports only", &["reports"], true),
        ("tower reports only", &["spaces/west/reports"], true),
        ("both reports", &["reports", "spaces/west/reports"], true),
        (
            "root reports + tower no-reports",
            &["reports", "spaces/west/no-reports"],
            false,
        ),
        (
            "tower reports + root no-reports",
            &["no-reports", "spaces/west/reports"],
            false,
        ),
        (
            "root reports + root no-reports",
            &["reports", "no-reports"],
            false,
        ),
        (
            "tower reports + tower no-reports",
            &["spaces/west/reports", "spaces/west/no-reports"],
            false,
        ),
        ("root no-reports only", &["no-reports"], false),
    ];
    let tower_reports = |target: &Connection, id: &str| {
        let sql = format!("SELECT {TOWER_COLS} FROM towers WHERE id = ?1");
        target
            .query_row(&sql, [id], row_to_tower)
            .unwrap()
            .reports_enabled
    };
    for (label, markers, expected) in cases {
        let tmp = TempDir::new("reports-precedence");
        write_tower(tmp.path(), "west", tower_doc("west", "West"));
        for rel in *markers {
            fs::write(tmp.path().join(rel), "marker\n").unwrap();
        }
        let parsed = towers(tmp.path()).unwrap();
        let target = target_db();
        copy_scan(&target, &legacy_db(), &scratch_db(), parsed).unwrap();
        assert_eq!(tower_reports(&target, "west"), *expected, "case '{label}'");
    }

    let shared = TempDir::new("reports-shared-root");
    fs::write(shared.path().join("reports"), "").unwrap();
    write_tower(shared.path(), "east", tower_doc("east", "East"));
    write_tower(shared.path(), "west", tower_doc("west", "West"));
    fs::write(shared.spaces().join("west/no-reports"), "").unwrap();
    let parsed = towers(shared.path()).unwrap();
    let target = target_db();
    copy_scan(&target, &legacy_db(), &scratch_db(), parsed).unwrap();
    assert!(tower_reports(&target, "east"));
    assert!(!tower_reports(&target, "west"));
}

#[test]
fn refuses_unsupported_versions_and_invalid_tower_json() {
    let check_raw = |name: &str, dir: &str, json: &str, parts: &[&str]| {
        let tmp = TempDir::new("bad-json");
        write_store(tmp.path(), dir, json);
        let err = towers(tmp.path()).expect_err(name);
        verify_decode_error(name, err, parts, &["PRIVATE_VERSION"]);
    };
    let bad = |name: &str, f: fn(&mut Value), parts: &[&str]| {
        let mut v = tower_doc("west", "West");
        f(&mut v);
        check_raw(name, "west", &v.to_string(), parts);
    };
    fn rm(v: &mut Value, key: &str) {
        v.as_object_mut().unwrap().remove(key);
    }

    let w = "spaces/west/store.json";
    bad(
        "version 1",
        |v| v["version"] = json!(1),
        &[w, "1", "expected 2"],
    );
    bad(
        "private string version",
        |v| v["version"] = json!("PRIVATE_VERSION"),
        &[w, "version string", "expected 2"],
    );
    bad(
        "numeric string version",
        |v| v["version"] = json!("2"),
        &[w, "version string", "expected 2"],
    );
    bad(
        "float version",
        |v| v["version"] = json!(2.0),
        &[w, "2.0", "expected 2"],
    );
    bad(
        "missing version",
        |v| rm(v, "version"),
        &[w, "missing", "expected 2"],
    );
    check_raw("undecodable json", "west", "{not json", &[w]);
    let mut mismatch = tower_doc("south", "North");
    mismatch["folder"] = json!("/sample/north");
    check_raw(
        "space mismatch",
        "north",
        &mismatch.to_string(),
        &["spaces/north/store.json", "space"],
    );
    bad(
        "folder repo",
        |v| v["repo"] = json!({"key": "k", "main": "/m", "label": "L", "folder": true}),
        &[w, "folder"],
    );
    bad("blank label", |v| v["label"] = json!("   "), &[w]);
    bad("blank spaceFolder", |v| v["spaceFolder"] = json!(" "), &[w]);
    bad(
        "missing flights",
        |v| rm(v, "flights"),
        &[w, "invalid fields", "flights"],
    );
}

#[test]
fn tower_document_decode_errors_name_path_field_or_position_without_echoing_values() {
    let w = "spaces/west/store.json";
    let mut bad_ctrl = west_repo_doc("West", false);
    bad_ctrl["controller"]["since"] = json!("SECRET_SINCE_VAL");
    let mut missing_repo_main = west_repo_doc("West", false);
    missing_repo_main["repo"]
        .as_object_mut()
        .unwrap()
        .remove("main");
    for (name, raw, must, forbid) in [
        (
            "tower syntax",
            r#"{"version": 2, "secret": SECRET_SYNTAX_VAL}"#.into(),
            &[w, "line 1", "column"][..],
            &["SECRET_SYNTAX_VAL"][..],
        ),
        (
            "tower bad field",
            bad_ctrl.to_string(),
            &[w, "controller.since"][..],
            &["SECRET_SINCE_VAL"][..],
        ),
        (
            "tower missing field",
            missing_repo_main.to_string(),
            &[w, "repo.main"][..],
            &[][..],
        ),
    ] {
        let tmp = TempDir::new("tower-decode");
        write_store(tmp.path(), "west", &raw);
        verify_decode_error(name, towers(tmp.path()).expect_err(name), must, forbid);
    }
}

#[test]
fn rejects_invalid_json_space_in_an_admitted_directory_without_echoing_it() {
    for (dir, space) in [("west", "private/owner"), ("human", "human")] {
        let tmp = TempDir::new("invalid-json-space");
        fs::create_dir_all(tmp.spaces().join(".before")).unwrap();
        write_tower(tmp.path(), dir, tower_doc(space, "West"));

        let err = towers(tmp.path()).expect_err("invalid JSON space must be refused");
        assert!(
            err.contains("tower directory 2 store.json has invalid space"),
            "{err}"
        );
        assert!(!err.contains(space), "{err}");
    }
}
