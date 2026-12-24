use super::*;

#[test]
fn keep_and_replace_server_mode_and_wrapper_server_home_cases() {
    let sb = Sandbox::new("herdr");
    let program = sb.home.join("airport");
    let herdr = FakeHerdr::new(&sb.home);
    let w = stub_which(None);
    let mut env = sb.base_env();
    let custom_srv = sb.root.join("srv-home");
    env.insert(SERVER_HOME_ENV.into(), custom_srv.to_string_lossy().into());
    let xdg_cfg = sb.root.join("xdg-cfg");
    env.insert("XDG_CONFIG_HOME".into(), xdg_cfg.to_string_lossy().into());

    let first = sb.run_default(&herdr, &env).unwrap();
    assert!(!first.kept_server && !first.replaced_server);
    assert_eq!(first.previous_server_url_file, None);
    let first_wrapper_bytes = fs::read(program.join("airport")).unwrap();
    let first_sver_bytes = fs::read(program.join("server-version")).unwrap();

    // Reinstall without --server keeps server mode, existing bin/airport-server, server-version,
    // and leaves the wrapper byte-equal while updating airport/version to the newer build.
    let v2_build = Build {
        version: "0.3.0".into(),
        commit: "fedcba9876543210".into(),
    };
    let keep_tools = InstallTools {
        binary: sb.cli_bin.clone(),
        which: &w,
        build: v2_build.clone(),
        bin: None,
        server: None,
        user_home: Some(sb.user_home.clone()),
    };
    // Run kept reinstall WITHOUT AIRPORT_SERVER_HOME in env to prove server home comes from earlier wrapper.
    let mut keep_env = sb.base_env();
    keep_env.insert("XDG_CONFIG_HOME".into(), xdg_cfg.to_string_lossy().into());
    let keep = install(
        &sb.home,
        &sb.source,
        &keep_tools,
        &herdr,
        &keep_env,
        &SystemClock,
        &sb.root,
    )
    .unwrap();
    assert!(keep.kept_server && !keep.replaced_server);
    assert_eq!(
        keep.previous_server_url_file,
        Some(custom_srv.join("server.url"))
    );
    assert_eq!(
        fs::read(program.join("airport")).unwrap(),
        first_wrapper_bytes
    );
    assert_eq!(crate::version::read_build(&program), Some(v2_build.clone()));
    assert_eq!(
        fs::read(program.join("server-version")).unwrap(),
        first_sver_bytes
    );
    assert_eq!(
        fs::read_to_string(program.join("bin/airport-server")).unwrap(),
        "#!/bin/sh\necho server\n"
    );

    // Reinstall with a new --server binary replaces bin/airport-server and updates server-version.
    let server_bin_v2 = sb.root.join("fake-server-v2");
    fs::write(&server_bin_v2, "#!/bin/sh\necho server-v2\n").unwrap();
    let rep_tools = InstallTools {
        binary: sb.cli_bin.clone(),
        which: &w,
        build: v2_build,
        bin: None,
        server: Some(server_bin_v2),
        user_home: Some(sb.user_home.clone()),
    };
    let rep = install(
        &sb.home,
        &sb.source,
        &rep_tools,
        &herdr,
        &env,
        &SystemClock,
        &sb.root,
    )
    .unwrap();
    assert!(!rep.kept_server && rep.replaced_server);
    let rep_sver = fs::read_to_string(program.join("server-version")).unwrap();
    assert_ne!(rep_sver.as_bytes(), first_sver_bytes.as_slice());
    assert!(rep_sver.contains("0.3.0") && rep_sver.contains("fedcba9876543210"));
    assert_eq!(
        fs::read_to_string(program.join("bin/airport-server")).unwrap(),
        "#!/bin/sh\necho server-v2\n"
    );

    // Default server home omits AIRPORT_SERVER_HOME; relative AIRPORT_SERVER_HOME resolves against cwd.
    let res_def = sb.run_default(&herdr, &sb.base_env()).unwrap();
    let default_url = sb.user_home.join(".local/state/airport-server/server.url");
    assert_eq!(res_def.server_url_file, default_url);
    assert_eq!(
        res_def.previous_server_url_file,
        Some(custom_srv.join("server.url"))
    );
    assert!(
        !fs::read_to_string(program.join("airport"))
            .unwrap()
            .contains("AIRPORT_SERVER_HOME=")
    );

    let mut rel_env = sb.base_env();
    rel_env.insert(SERVER_HOME_ENV.into(), "rel-srv".into());
    rel_env.insert("XDG_CONFIG_HOME".into(), xdg_cfg.to_string_lossy().into());
    let res_rel = sb.run_default(&herdr, &rel_env).unwrap();
    let expected_rel = sb.root.join("rel-srv");
    assert_eq!(res_rel.server_url_file, expected_rel.join("server.url"));
    assert!(
        fs::read_to_string(program.join("airport"))
            .unwrap()
            .contains(&format!("AIRPORT_SERVER_HOME='{}'", expected_rel.display()))
    );
}

#[test]
fn enforces_pre_mkdir_server_refusals_unreadable_wrapper_herdr_home_marker_and_is_inside_guards() {
    let sb = Sandbox::new("herdr");
    let w = stub_which(None);
    let herdr = FakeHerdr::new(&sb.home);
    let env = sb.base_env();
    let program = sb.home.join("airport");

    // Fresh install without --server is refused AND creates neither <home>/airport nor state folder.
    assert_eq!(
        sb.run_at(&sb.home, &w, None, &herdr, &env, &SystemClock)
            .unwrap_err()
            .message,
        "airport install: a server binary is needed: pass --server <path> (or run make airport SERVER=1)"
    );
    assert!(!program.exists() && !sb.state.exists());

    // Unreadable earlier wrapper stops install with the open error naming the wrapper path.
    fs::create_dir_all(&program).unwrap();
    let wrapper = program.join("airport");
    fs::write(&wrapper, "#!/bin/sh\n").unwrap();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o000)).unwrap();
    let err = sb.run_default(&herdr, &env).unwrap_err();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(err.message.contains("open") && err.message.contains(&wrapper.display().to_string()));

    // Install cleanly once, then verify every refusal leaves the earlier version file intact.
    sb.run_default(&herdr, &env).unwrap();
    assert!(program.join("version").exists());

    let missing = sb.root.join("no-server");
    assert_eq!(
        sb.run_at(
            &sb.home,
            &w,
            Some(missing.clone()),
            &herdr,
            &env,
            &SystemClock
        )
        .unwrap_err()
        .message,
        format!(
            "airport install: server binary not found: {}",
            missing.display()
        )
    );
    assert!(program.join("version").exists());

    let sym = sb.root.join("link-into-program");
    std::os::unix::fs::symlink(&program, &sym).unwrap();
    for bad_state in [program.join("state"), sym.join("sub")] {
        let env_bad = env_of(&[
            ("AIRPORT_HOME", bad_state.to_str().unwrap()),
            ("HOME", sb.user_home.to_str().unwrap()),
        ]);
        assert_eq!(
            sb.run_default(&herdr, &env_bad).unwrap_err().message,
            format!(
                "airport install: AIRPORT_HOME is inside {}: its files would be deleted",
                program.display()
            )
        );
        assert!(program.join("version").exists());
    }
    for bad_srv in [program.join("srv"), sym.join("srv")] {
        let mut env_bad = sb.base_env();
        env_bad.insert(SERVER_HOME_ENV.into(), bad_srv.to_string_lossy().into());
        assert_eq!(
            sb.run_default(&herdr, &env_bad).unwrap_err().message,
            format!(
                "airport install: AIRPORT_SERVER_HOME is inside {}: its files would be deleted",
                program.display()
            )
        );
        assert!(program.join("version").exists());
    }

    // Sibling folder whose name starts with "airport" is allowed; foreign herdr-home marker refuses without writing.
    let sib_state = sb.home.join("airport-state");
    let sib_env = env_of(&[
        ("AIRPORT_HOME", sib_state.to_str().unwrap()),
        ("HOME", sb.user_home.to_str().unwrap()),
    ]);
    sb.run_default(&herdr, &sib_env).unwrap();
    let other_home = sb.root.join("other-herdr");
    fs::create_dir_all(other_home.join("layouts")).unwrap();
    fs::write(other_home.join("layouts/main.json"), MAIN_LAYOUT).unwrap();
    let before_foreign = snapshot_tree(&sb.root);
    let other_herdr = FakeHerdr::new(&other_home);
    let err = sb
        .run_at(
            &other_home,
            &w,
            Some(sb.server_bin.clone()),
            &other_herdr,
            &sib_env,
            &SystemClock,
        )
        .unwrap_err();
    assert!(err.message.contains("belongs to the airport of"));
    assert_eq!(snapshot_tree(&sb.root), before_foreign);

    // Fresh-sandbox AIRPORT_SERVER_HOME inside not-yet-existing <home>/airport refuses without creating folders.
    let fresh = Sandbox::new("herdr");
    let fresh_program = fresh.home.join("airport");
    let mut fresh_srv_env = fresh.base_env();
    fresh_srv_env.insert(
        SERVER_HOME_ENV.into(),
        fresh_program.join("srv").to_string_lossy().into(),
    );
    let fresh_before = snapshot_tree(&fresh.root);
    assert_eq!(
        fresh
            .run_default(&FakeHerdr::new(&fresh.home), &fresh_srv_env)
            .unwrap_err()
            .message,
        format!(
            "airport install: AIRPORT_SERVER_HOME is inside {}: its files would be deleted",
            fresh_program.display()
        )
    );
    assert_eq!(snapshot_tree(&fresh.root), fresh_before);
}

#[test]
fn state_folder_change_comparison_handles_same_symlink_different_and_deleted_folders() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    sb.run_default(&herdr, &sb.base_env()).unwrap();
    assert!(
        !sb.run_default(&herdr, &sb.base_env())
            .unwrap()
            .state_folder_changed
    );

    let alias = sb.root.join("state-alias");
    std::os::unix::fs::symlink(&sb.state, &alias).unwrap();
    let alias_env = env_of(&[
        ("AIRPORT_HOME", alias.to_str().unwrap()),
        ("HOME", sb.user_home.to_str().unwrap()),
    ]);
    assert!(
        !sb.run_default(&herdr, &alias_env)
            .unwrap()
            .state_folder_changed
    );

    let other = sb.root.join("other-state");
    let other_env = env_of(&[
        ("AIRPORT_HOME", other.to_str().unwrap()),
        ("HOME", sb.user_home.to_str().unwrap()),
    ]);
    let moved = sb.run_default(&herdr, &other_env).unwrap();
    assert!(moved.state_folder_changed);
    assert_eq!(
        moved.previous_state_folder.as_deref(),
        Some(alias.as_path())
    );

    fs::remove_dir_all(&other).unwrap();
    let after_del = sb.run_default(&herdr, &sb.base_env()).unwrap();
    assert!(after_del.state_folder_changed);
    assert_eq!(
        after_del.previous_state_folder.as_deref(),
        Some(other.as_path())
    );
}

#[test]
fn sweep_removes_old_program_dir_and_never_follows_symlinks_outside_install() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    let program = sb.home.join("airport");
    let outside = sb.root.join("outside-secret");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("keep.txt"), "do not touch").unwrap();

    // 1. Real old program/ folder inside the install is completely removed (files and empty dirs).
    fs::create_dir_all(program.join("program/cli")).unwrap();
    fs::write(program.join("program/cli/cli.ts"), "// old ts cli\n").unwrap();
    sb.run_default(&herdr, &sb.base_env()).unwrap();
    assert!(!program.join("program").exists());
    assert!(program.join("bin/airport").is_file());

    // 2. Symlinked program/ entry inside install is unlinked without touching its outside target.
    std::os::unix::fs::symlink(&outside, program.join("program")).unwrap();
    sb.run_default(&herdr, &sb.base_env()).unwrap();
    assert!(fs::symlink_metadata(program.join("program")).is_err());
    assert_eq!(
        fs::read_to_string(outside.join("keep.txt")).unwrap(),
        "do not touch"
    );

    // 3. Nested symlink inside real program/ folder is unlinked without touching its outside target.
    fs::create_dir_all(program.join("program/nested")).unwrap();
    std::os::unix::fs::symlink(&outside, program.join("program/nested/escape")).unwrap();
    sb.run_default(&herdr, &sb.base_env()).unwrap();
    assert!(!program.join("program").exists());
    assert_eq!(
        fs::read_to_string(outside.join("keep.txt")).unwrap(),
        "do not touch"
    );
}

#[test]
fn failed_binary_laydown_leaves_prior_install_and_wrapper_intact() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    let program = sb.home.join("airport");
    let old_entry = program.join("program/cli/cli.ts");
    let old_wrapper = program.join("airport");
    let old_version = program.join("version");
    fs::create_dir_all(old_entry.parent().unwrap()).unwrap();
    fs::write(&old_entry, "// old ts cli\n").unwrap();
    let wrapper_bytes = format!(
        "#!/bin/sh\nunset AIRPORT_SERVER_URL\nexport HERDR_APP_HOME='{}' AIRPORT_HOME='{}' AIRPORT_SERVER_URL_FILE='{}/server.url'\nPATH='/usr/bin':\"$PATH\" exec '/opt/bun/bin/bun' '{}' \"$@\"\n",
        sb.home.display(),
        sb.state.display(),
        sb.user_home.join(".local/state/airport-server").display(),
        old_entry.display()
    );
    fs::write(&old_wrapper, &wrapper_bytes).unwrap();
    fs::write(&old_version, "0.1.0 abcdef1\n").unwrap();

    // A non-empty directory at bin/airport forces stage_executable's rename to fail.
    fs::create_dir_all(program.join("bin/airport")).unwrap();
    fs::write(program.join("bin/airport/blocker"), "x").unwrap();

    assert!(sb.run_default(&herdr, &sb.base_env()).is_err());
    assert_eq!(fs::read_to_string(&old_wrapper).unwrap(), wrapper_bytes);
    assert_eq!(fs::read_to_string(&old_entry).unwrap(), "// old ts cli\n");
    assert!(!old_version.exists());
}

#[test]
fn fresh_install_creates_human_token_parent_dir_0700_without_token_file() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    let xdg = sb.root.join("xdg-fresh");
    let mut env = sb.base_env();
    env.insert("XDG_CONFIG_HOME".into(), xdg.to_string_lossy().into());

    sb.run_default(&herdr, &env).unwrap();

    let parent = xdg.join("airport");
    let target = parent.join("human-token");
    assert!(parent.is_dir());
    assert_eq!(
        fs::metadata(&parent).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert!(!target.exists());
}

#[test]
fn install_tightens_human_token_permissions_and_preflights_errors_without_touching_install() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    let xdg = sb.root.join("xdg-tighten");
    let parent = xdg.join("airport");
    let target = parent.join("human-token");
    fs::create_dir_all(&parent).unwrap();
    fs::write(&target, "tok-1\n").unwrap();
    fs::set_permissions(&parent, fs::Permissions::from_mode(0o755)).unwrap();
    fs::set_permissions(&target, fs::Permissions::from_mode(0o644)).unwrap();

    let mut env = sb.base_env();
    env.insert("XDG_CONFIG_HOME".into(), xdg.to_string_lossy().into());
    sb.run_default(&herdr, &env).unwrap();
    assert_eq!(
        fs::metadata(&parent).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(&target).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(fs::read_to_string(&target).unwrap(), "tok-1\n");

    let program = sb.home.join("airport");
    let version_path = program.join("version");
    let cli_bin_path = program.join("bin/airport");
    let version_before = fs::read(&version_path).unwrap();
    let bin_before = fs::read(&cli_bin_path).unwrap();

    // 1. Unwritable parent ancestor fails before deleting version or touching binaries.
    let ro_xdg = sb.root.join("xdg-readonly");
    fs::create_dir_all(&ro_xdg).unwrap();
    fs::set_permissions(&ro_xdg, fs::Permissions::from_mode(0o500)).unwrap();
    let mut ro_env = sb.base_env();
    ro_env.insert("XDG_CONFIG_HOME".into(), ro_xdg.to_string_lossy().into());
    let ro_res = sb.run_default(&herdr, &ro_env);
    fs::set_permissions(&ro_xdg, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(ro_res.is_err());
    assert_eq!(fs::read(&version_path).unwrap(), version_before);
    assert_eq!(fs::read(&cli_bin_path).unwrap(), bin_before);

    // 2. Directory at target path fails cleanly before touching the install.
    let dir_xdg = sb.root.join("xdg-target-dir");
    fs::create_dir_all(dir_xdg.join("airport/human-token")).unwrap();
    let mut dir_env = sb.base_env();
    dir_env.insert("XDG_CONFIG_HOME".into(), dir_xdg.to_string_lossy().into());
    assert!(sb.run_default(&herdr, &dir_env).is_err());
    assert_eq!(fs::read(&version_path).unwrap(), version_before);
    assert_eq!(fs::read(&cli_bin_path).unwrap(), bin_before);
}
#[test]
fn install_wrapper_exports_resolved_xdg_config_home_and_never_admin_token_file() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    let mut env = sb.base_env();
    env.insert("XDG_CONFIG_HOME".into(), "./rel-cfg".into());
    env.insert(
        "AIRPORT_ADMIN_TOKEN_FILE".into(),
        sb.root.join("explicit-tok").to_string_lossy().into(),
    );

    sb.run_default(&herdr, &env).unwrap();

    let wrapper = fs::read_to_string(sb.home.join("airport/airport")).unwrap();
    assert_eq!(
        support::read_wrapper_var(&wrapper, "XDG_CONFIG_HOME").as_deref(),
        Some(sb.root.join("rel-cfg").to_str().unwrap())
    );
    assert!(!wrapper.contains("AIRPORT_ADMIN_TOKEN_FILE"));

    // When XDG_CONFIG_HOME is unset, the wrapper omits it.
    sb.run_default(&herdr, &sb.base_env()).unwrap();
    let default_wrapper = fs::read_to_string(sb.home.join("airport/airport")).unwrap();
    assert!(!default_wrapper.contains("XDG_CONFIG_HOME"));
}

#[test]
fn install_refuses_custom_server_home_without_token_override_and_leaves_token_untouched() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    let custom_srv = sb.root.join("custom-srv");
    fs::create_dir_all(&custom_srv).unwrap();
    let old_token = custom_srv.join("human-token");
    fs::write(&old_token, "keep-me\n").unwrap();

    let mut env = sb.base_env();
    env.insert(SERVER_HOME_ENV.into(), custom_srv.to_string_lossy().into());
    let err = sb.run_default(&herdr, &env).unwrap_err();
    assert!(
        err.message.contains(&format!(
            "server home {} is not ~/.local/state/airport-server; set AIRPORT_ADMIN_TOKEN_FILE or XDG_CONFIG_HOME",
            custom_srv.display()
        )),
        "{}",
        err.message
    );
    assert_eq!(fs::read_to_string(&old_token).unwrap(), "keep-me\n");
    assert!(!sb.user_home.join(".config/airport/human-token").exists());
}

#[test]
fn install_twice_with_admin_token_file_in_server_home_keeps_token_and_mode() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    let custom_srv = sb.root.join("srv-same");
    fs::create_dir_all(&custom_srv).unwrap();
    let token = custom_srv.join("human-token");
    fs::write(&token, "same-path-token\n").unwrap();
    fs::set_permissions(&token, fs::Permissions::from_mode(0o644)).unwrap();

    let mut env = sb.base_env();
    env.insert(SERVER_HOME_ENV.into(), custom_srv.to_string_lossy().into());
    env.insert(
        "AIRPORT_ADMIN_TOKEN_FILE".into(),
        token.to_string_lossy().into(),
    );

    sb.run_default(&herdr, &env).unwrap();
    sb.run_default(&herdr, &env).unwrap();

    assert_eq!(fs::read_to_string(&token).unwrap(), "same-path-token\n");
    assert_eq!(
        fs::metadata(&token).unwrap().permissions().mode() & 0o777,
        0o600
    );
}

#[test]
fn install_with_target_symlink_to_server_home_token_keeps_token_intact() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    let custom_srv = sb.root.join("srv-symlink");
    fs::create_dir_all(&custom_srv).unwrap();
    let old_token = custom_srv.join("human-token");
    fs::write(&old_token, "symlink-token\n").unwrap();

    let xdg = sb.root.join("xdg-symlink");
    let target = xdg.join("airport/human-token");
    fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(&old_token, &target).unwrap();

    let mut env = sb.base_env();
    env.insert(SERVER_HOME_ENV.into(), custom_srv.to_string_lossy().into());
    env.insert("XDG_CONFIG_HOME".into(), xdg.to_string_lossy().into());

    sb.run_default(&herdr, &env).unwrap();

    assert_eq!(fs::read_to_string(&old_token).unwrap(), "symlink-token\n");
    assert_eq!(fs::read_to_string(&target).unwrap(), "symlink-token\n");
}

#[test]
fn install_with_explicit_admin_token_file_preserves_existing_parent_mode() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    let existing_dir = sb.root.join("existing-0755");
    fs::create_dir_all(&existing_dir).unwrap();
    fs::set_permissions(&existing_dir, fs::Permissions::from_mode(0o755)).unwrap();
    let target = existing_dir.join("my-token");
    fs::write(&target, "existing-token\n").unwrap();
    fs::set_permissions(&target, fs::Permissions::from_mode(0o644)).unwrap();

    let mut env = sb.base_env();
    env.insert(
        "AIRPORT_ADMIN_TOKEN_FILE".into(),
        target.to_string_lossy().into(),
    );

    sb.run_default(&herdr, &env).unwrap();

    assert_eq!(
        fs::metadata(&existing_dir).unwrap().permissions().mode() & 0o777,
        0o755
    );
    assert_eq!(
        fs::metadata(&target).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(fs::read_to_string(&target).unwrap(), "existing-token\n");
}
