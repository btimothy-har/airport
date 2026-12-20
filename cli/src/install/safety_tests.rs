use super::tests::{FakeHerdr, Sandbox, snapshot_tree, stub_which};
use super::*;
use crate::SystemClock;
use crate::extras::lay_extras;
use crate::test_env::env_of;
use crate::version::{Build, read_build};
use std::collections::BTreeSet;
use std::os::unix::fs::symlink;
use std::sync::Mutex;

struct EnvCheckingHerdr {
    inner: FakeHerdr,
    expected_home: String,
    seen_homes: Mutex<Vec<Option<String>>>,
}

impl EnvCheckingHerdr {
    fn new(home: &Path) -> Self {
        Self {
            inner: FakeHerdr::new(home),
            expected_home: home.to_string_lossy().into_owned(),
            seen_homes: Mutex::new(Vec::new()),
        }
    }
}

impl CommandRunner for EnvCheckingHerdr {
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        if program == "herdr-app" {
            let val = options
                .env
                .iter()
                .find(|(k, _)| *k == "HERDR_APP_HOME")
                .map(|(_, v)| v.clone());
            self.seen_homes.lock().unwrap().push(val);
        }
        self.inner.run(program, args, options)
    }
}

fn top_entries(dir: &Path) -> BTreeSet<String> {
    fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect()
}

#[test]
fn install_preserves_foreign_mods_sibling_state_bin_conflicts_and_refuses_symlinked_program_holding_state()
 {
    let sb = Sandbox::new("herdr");
    let foreign_mod = sb.home.join("mods/other/main.js");
    fs::create_dir_all(foreign_mod.parent().unwrap()).unwrap();
    fs::write(&foreign_mod, "// third-party mod\n").unwrap();

    let sibling_state = sb.home.join("airport-state");
    fs::create_dir_all(&sibling_state).unwrap();
    let sibling_file = sibling_state.join("keep.txt");
    fs::write(&sibling_file, "do not delete\n").unwrap();

    let stray_inside = sb.home.join("airport/stray-old.ts");
    fs::create_dir_all(stray_inside.parent().unwrap()).unwrap();
    fs::write(&stray_inside, "// old file\n").unwrap();

    let mut env = sb.base_env();
    env.insert(
        "AIRPORT_HOME".into(),
        sibling_state.to_string_lossy().into_owned(),
    );
    let root_before = top_entries(&sb.root);
    let herdr = EnvCheckingHerdr::new(&sb.home);
    let res = sb.run_default(&herdr, &env).unwrap();

    // Foreign mod and sibling state folder survive untouched; stray inside airport/ is swept.
    assert_eq!(
        fs::read_to_string(&foreign_mod).unwrap(),
        "// third-party mod\n"
    );
    assert_eq!(
        fs::read_to_string(&sibling_file).unwrap(),
        "do not delete\n"
    );
    assert!(!stray_inside.exists());
    // Real install lock (<home>/airport-install.lock) is freed after install.
    assert!(!sb.home.join("airport-install.lock").exists());
    // Every herdr-app call received HERDR_APP_HOME=<home>.
    {
        let seen = herdr.seen_homes.lock().unwrap();
        assert!(!seen.is_empty());
        assert!(
            seen.iter()
                .all(|v| v.as_deref() == Some(herdr.expected_home.as_str()))
        );
    }
    // bin: None produces no non-extras notes and creates no new entry under sb.root.
    assert_eq!(
        res.notes
            .iter()
            .filter(|n| !n.starts_with("extras:"))
            .count(),
        0,
        "unexpected non-extras notes: {:?}",
        res.notes
    );
    assert_eq!(top_entries(&sb.root), root_before);

    // P1: install with a bin folder over a foreign symlink and over a foreign plain file
    // leaves both untouched byte-for-byte.
    let bin_dir = sb.root.join("bin");
    fs::create_dir_all(&bin_dir).unwrap();
    let link = bin_dir.join("airport");
    let which = stub_which(None);
    let tools = InstallTools {
        bun: PathBuf::from("/opt/bun/bin/bun"),
        which: &which,
        build: Build {
            version: "dev".into(),
            commit: "abcdef1234567890".into(),
        },
        bin: Some(bin_dir.clone()),
        server: Some(sb.server_bin.clone()),
        user_home: Some(sb.user_home.clone()),
    };

    symlink("/somewhere/else", &link).unwrap();
    let res_link = install(
        &sb.home,
        &sb.source,
        &tools,
        &herdr,
        &env,
        &SystemClock,
        &sb.root,
    )
    .unwrap();
    assert!(res_link.notes.iter().any(|n| n.contains("left as it is")));
    assert_eq!(fs::read_link(&link).unwrap(), Path::new("/somewhere/else"));

    fs::remove_file(&link).unwrap();
    fs::write(&link, "mine").unwrap();
    let res_file = install(
        &sb.home,
        &sb.source,
        &tools,
        &herdr,
        &env,
        &SystemClock,
        &sb.root,
    )
    .unwrap();
    assert!(res_file.notes.iter().any(|n| n.contains("left as it is")));
    assert!(
        !fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert_eq!(fs::read_to_string(&link).unwrap(), "mine");

    // <home>/airport itself being a symlink whose target holds AIRPORT_HOME is refused with zero edits.
    let link_sb = Sandbox::new("herdr-link");
    let link_target = link_sb.root.join("external-target");
    let state_inside_target = link_target.join("nested-state");
    fs::create_dir_all(&state_inside_target).unwrap();
    symlink(&link_target, link_sb.home.join("airport")).unwrap();

    let mut link_env = link_sb.base_env();
    link_env.insert(
        "AIRPORT_HOME".into(),
        state_inside_target.to_string_lossy().into_owned(),
    );
    let before = snapshot_tree(&link_sb.root);
    let err = link_sb
        .run_default(&FakeHerdr::new(&link_sb.home), &link_env)
        .unwrap_err();
    assert!(
        err.message.contains("AIRPORT_HOME is inside")
            && err.message.contains("its files would be deleted"),
        "unexpected error: {}",
        err.message
    );
    assert_eq!(snapshot_tree(&link_sb.root), before);
}

#[test]
fn install_refuses_controller_only_missing_template_and_clone_failure_frees_lock_without_touching_keys()
 {
    let sb = Sandbox::new("herdr");
    fs::remove_file(sb.source.join(CONTROLLER_TEMPLATE)).unwrap();
    let before = snapshot_tree(&sb.root);
    let err = sb
        .run_default(&FakeHerdr::new(&sb.home), &sb.base_env())
        .unwrap_err();
    assert!(
        err.message.contains("CONTROLLER_TEMPLATE"),
        "got: {}",
        err.message
    );
    assert_eq!(snapshot_tree(&sb.root), before);

    // First-install layout.clone failure stops without writing keys.json or version and frees lock.
    let clone_sb = Sandbox::new("herdr-clone-fail");
    let keys_path = clone_sb.home.join("keys.json");
    fs::write(
        &keys_path,
        "{\n  \"global\": {\n    \"cmd-n\": \"space.new\"\n  }\n}\n",
    )
    .unwrap();
    let keys_before = fs::read_to_string(&keys_path).unwrap();

    let mut failing = FakeHerdr::new(&clone_sb.home);
    failing.fail_layout = true;
    let err = clone_sb
        .run_default(&failing, &clone_sb.base_env())
        .unwrap_err();
    assert!(
        err.message.contains("no such layout"),
        "got: {}",
        err.message
    );
    assert_eq!(fs::read_to_string(&keys_path).unwrap(), keys_before);
    assert!(!clone_sb.home.join("airport/version").exists());
    assert!(!clone_sb.home.join("airport-install.lock").exists());
}

#[test]
fn install_state_folder_comparisons_xdg_server_home_and_read_build_double_space() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);

    // First install: state_folder_changed is false, XDG_STATE_HOME sets server home.
    let xdg_state = sb.root.join("xdg-state");
    fs::create_dir_all(&xdg_state).unwrap();
    let mut env = sb.base_env();
    env.insert(
        "XDG_STATE_HOME".into(),
        xdg_state.to_string_lossy().into_owned(),
    );
    let first = sb.run_default(&herdr, &env).unwrap();
    assert!(!first.state_folder_changed);
    assert_eq!(
        first.server_url_file,
        xdg_state.join("airport-server/server.url")
    );

    // `..` segment with trailing slash resolves to same folder -> not changed.
    let dotdot_slash = format!("{}/../state/", sb.state.display());
    let mut env_dotdot = sb.base_env();
    env_dotdot.insert("AIRPORT_HOME".into(), dotdot_slash);
    let res_dotdot = sb.run_default(&herdr, &env_dotdot).unwrap();
    assert!(!res_dotdot.state_folder_changed);

    // Rewrite wrapper to record a trailing slash in AIRPORT_HOME; reinstall without slash -> not changed.
    let wrapper_path = sb.home.join("airport/airport");
    let wrapper_text = fs::read_to_string(&wrapper_path).unwrap();
    let state_str = sb.state.to_string_lossy();
    let rewritten = wrapper_text.replace(
        &format!("AIRPORT_HOME='{state_str}'"),
        &format!("AIRPORT_HOME='{state_str}/'"),
    );
    assert_ne!(
        rewritten, wrapper_text,
        "expected wrapper to contain AIRPORT_HOME"
    );
    fs::write(&wrapper_path, rewritten).unwrap();
    let res_slash = sb.run_default(&herdr, &sb.base_env()).unwrap();
    assert!(!res_slash.state_folder_changed);
    assert_eq!(
        res_slash.previous_state_folder.as_deref(),
        Some(Path::new(&format!("{state_str}/")))
    );

    // First install through a symlink, then reinstall through the real path -> not changed.
    let link_sb = Sandbox::new("herdr-link-first");
    let link_herdr = FakeHerdr::new(&link_sb.home);
    fs::create_dir_all(&link_sb.state).unwrap();
    let link_real = link_sb.root.join("state-link");
    symlink(&link_sb.state, &link_real).unwrap();
    let mut env_link = link_sb.base_env();
    env_link.insert(
        "AIRPORT_HOME".into(),
        link_real.to_string_lossy().into_owned(),
    );
    link_sb.run_default(&link_herdr, &env_link).unwrap();
    let res_real = link_sb
        .run_default(&link_herdr, &link_sb.base_env())
        .unwrap();
    assert!(!res_real.state_folder_changed);
    assert_eq!(
        res_real.previous_state_folder.as_deref(),
        Some(link_real.as_path())
    );
    assert_eq!(res_real.state_folder, link_sb.state);

    // Previous state was a symlink whose target was later removed (dangling) -> changed.
    let temp_target = sb.root.join("ephemeral-state");
    fs::create_dir_all(&temp_target).unwrap();
    let dangling = sb.root.join("dangling-state");
    symlink(&temp_target, &dangling).unwrap();
    let mut env_dangling = sb.base_env();
    env_dangling.insert(
        "AIRPORT_HOME".into(),
        dangling.to_string_lossy().into_owned(),
    );
    sb.run_default(&herdr, &env_dangling).unwrap();
    fs::remove_dir_all(&temp_target).unwrap();
    let res_after_dangling = sb.run_default(&herdr, &sb.base_env()).unwrap();
    assert!(res_after_dangling.state_folder_changed);

    // read_build accepts double-space separator between version and commit.
    let ver_dir = sb.root.join("ver-check");
    fs::create_dir_all(&ver_dir).unwrap();
    fs::write(ver_dir.join("version"), "0.13.0  deadbeef1234\n").unwrap();
    assert_eq!(
        read_build(&ver_dir),
        Some(Build {
            version: "0.13.0".into(),
            commit: "deadbeef1234".into(),
        })
    );
}

#[test]
fn install_extras_no_agent_note_written_boundary_and_damaged_manifest_clears_lock() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);

    // Neither PI_CODING_AGENT_DIR nor HOME set -> no-agent-folder note.
    let env_no_agent = env_of(&[("AIRPORT_HOME", sb.state.to_str().unwrap())]);
    let res_no_agent = sb.run_default(&herdr, &env_no_agent).unwrap();
    assert!(res_no_agent.notes.iter().any(|n| {
        n == "extras: no omp agent folder (set PI_CODING_AGENT_DIR or HOME): extras were not laid"
    }));

    // With extras/ present, manifest is written and `written` excludes agent-folder files.
    let extra_file = sb.source.join("extras/unit/rules/sample.md");
    fs::create_dir_all(extra_file.parent().unwrap()).unwrap();
    fs::write(&extra_file, "# rule\n").unwrap();
    let agent_dir = sb.root.join("omp-agent");
    let mut env_agent = sb.base_env();
    env_agent.insert(
        "PI_CODING_AGENT_DIR".into(),
        agent_dir.to_string_lossy().into_owned(),
    );
    let res_agent = sb.run_default(&herdr, &env_agent).unwrap();
    assert!(agent_dir.join("airport-extras.json").exists());
    assert!(agent_dir.join("rules/sample.md").exists());
    assert!(
        res_agent.written.iter().all(|p| !p.starts_with(&agent_dir)),
        "install result.written must exclude agent-folder files"
    );

    // Damaged '{' manifest refuses cleanly and leaves no lock behind.
    let bad_agent = sb.root.join("bad-agent");
    fs::create_dir_all(&bad_agent).unwrap();
    fs::write(bad_agent.join("airport-extras.json"), "{").unwrap();
    let notes = lay_extras(&sb.source, &bad_agent);
    assert!(notes.iter().any(|n| n.contains("it is not valid JSON")));
    assert!(!bad_agent.join("airport-extras.lock").exists());
}
