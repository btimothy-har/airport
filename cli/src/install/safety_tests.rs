use super::tests::{FakeHerdr, Sandbox, snapshot_tree, stub_which};
use super::*;
use crate::extras::lay_extras;
use crate::server_agent::{ServerAgentAction, ServerAgentContext, server_agent};
use crate::test_env::env_of;
use crate::test_support::FakeClock;
use crate::upgrade::{FetchedScript, InteractiveRunner, ScriptFetcher, upgrade};
use crate::version::{Build, read_build};
use crate::{SystemClock, http};
use std::cell::RefCell;
use std::collections::HashMap;
use std::os::unix::fs::symlink;
use std::sync::Mutex;

fn default_tools<'a>(
    sb: &Sandbox,
    which: &'a dyn Fn(&str) -> Option<PathBuf>,
    bin: Option<PathBuf>,
) -> InstallTools<'a> {
    InstallTools {
        bun: PathBuf::from("/opt/bun/bin/bun"),
        which,
        build: Build {
            version: "dev".into(),
            commit: "abcdef1234567890".into(),
        },
        bin,
        server: Some(sb.server_bin.clone()),
        user_home: Some(sb.user_home.clone()),
    }
}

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

#[test]
fn install_preserves_foreign_mods_and_sibling_state_and_refuses_symlinked_program_dir_holding_state()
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
    let which = stub_which(None);
    let herdr = EnvCheckingHerdr::new(&sb.home);
    let res = install(
        &sb.home,
        &sb.source,
        &default_tools(&sb, &which, None),
        &herdr,
        &env,
        &SystemClock,
        &sb.root,
    )
    .unwrap();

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
    // Lock is freed after install.
    assert!(!sb.home.join("airport/.install.lock").exists());
    // Every herdr-app call received HERDR_APP_HOME=<home>.
    let seen = herdr.seen_homes.lock().unwrap();
    assert!(!seen.is_empty());
    assert!(
        seen.iter()
            .all(|v| v.as_deref() == Some(herdr.expected_home.as_str()))
    );
    // bin: None produced no bin link note.
    assert!(res.notes.iter().all(|n| !n.contains("PATH")));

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
    let err = install(
        &link_sb.home,
        &link_sb.source,
        &default_tools(&link_sb, &which, None),
        &FakeHerdr::new(&link_sb.home),
        &link_env,
        &SystemClock,
        &link_sb.root,
    )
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
    let which = stub_which(None);
    let before = snapshot_tree(&sb.root);
    let err = install(
        &sb.home,
        &sb.source,
        &default_tools(&sb, &which, None),
        &FakeHerdr::new(&sb.home),
        &sb.base_env(),
        &SystemClock,
        &sb.root,
    )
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

    struct FailingCloneHerdr;
    impl CommandRunner for FailingCloneHerdr {
        fn run(&self, program: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
            assert_eq!(program, "herdr-app");
            if args == ["status"] {
                return CommandOutput {
                    code: 0,
                    stdout: r#"{"layout":"main","space":null,"tab":null}"#.into(),
                    stderr: String::new(),
                };
            }
            CommandOutput {
                code: 0,
                stdout: r#"{"error":"clone refused"}"#.into(),
                stderr: String::new(),
            }
        }
    }

    let err = install(
        &clone_sb.home,
        &clone_sb.source,
        &default_tools(&clone_sb, &which, None),
        &FailingCloneHerdr,
        &clone_sb.base_env(),
        &SystemClock,
        &clone_sb.root,
    )
    .unwrap_err();
    assert!(
        err.message.contains("clone refused"),
        "got: {}",
        err.message
    );
    assert_eq!(fs::read_to_string(&keys_path).unwrap(), keys_before);
    assert!(!clone_sb.home.join("airport/version").exists());
    assert!(!clone_sb.home.join("airport/.install.lock").exists());
}

#[test]
fn install_state_folder_comparisons_xdg_server_home_and_read_build_double_space() {
    let sb = Sandbox::new("herdr");
    let which = stub_which(None);
    let herdr = FakeHerdr::new(&sb.home);

    // First install: state_folder_changed is false, XDG_STATE_HOME sets server home.
    let xdg_state = sb.root.join("xdg-state");
    fs::create_dir_all(&xdg_state).unwrap();
    let mut env = sb.base_env();
    env.insert(
        "XDG_STATE_HOME".into(),
        xdg_state.to_string_lossy().into_owned(),
    );
    let first = install(
        &sb.home,
        &sb.source,
        &default_tools(&sb, &which, None),
        &herdr,
        &env,
        &SystemClock,
        &sb.root,
    )
    .unwrap();
    assert!(!first.state_folder_changed);
    assert_eq!(
        first.server_url_file,
        xdg_state.join("airport-server/server.url")
    );

    // `..` segment with trailing slash resolves to same folder -> not changed.
    let dotdot_slash = format!("{}/../state/", sb.state.display());
    let mut env_dotdot = sb.base_env();
    env_dotdot.insert("AIRPORT_HOME".into(), dotdot_slash);
    let res_dotdot = install(
        &sb.home,
        &sb.source,
        &default_tools(&sb, &which, None),
        &herdr,
        &env_dotdot,
        &SystemClock,
        &sb.root,
    )
    .unwrap();
    assert!(!res_dotdot.state_folder_changed);

    // Wrapper had trailing slash; reinstall without trailing slash -> not changed.
    let res_plain = install(
        &sb.home,
        &sb.source,
        &default_tools(&sb, &which, None),
        &herdr,
        &sb.base_env(),
        &SystemClock,
        &sb.root,
    )
    .unwrap();
    assert!(!res_plain.state_folder_changed);

    // Symlink to real state -> not changed.
    let link_real = sb.root.join("state-link");
    symlink(&sb.state, &link_real).unwrap();
    let mut env_link = sb.base_env();
    env_link.insert(
        "AIRPORT_HOME".into(),
        link_real.to_string_lossy().into_owned(),
    );
    let res_link = install(
        &sb.home,
        &sb.source,
        &default_tools(&sb, &which, None),
        &herdr,
        &env_link,
        &SystemClock,
        &sb.root,
    )
    .unwrap();
    assert!(!res_link.state_folder_changed);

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
    install(
        &sb.home,
        &sb.source,
        &default_tools(&sb, &which, None),
        &herdr,
        &env_dangling,
        &SystemClock,
        &sb.root,
    )
    .unwrap();
    fs::remove_dir_all(&temp_target).unwrap();
    let res_after_dangling = install(
        &sb.home,
        &sb.source,
        &default_tools(&sb, &which, None),
        &herdr,
        &sb.base_env(),
        &SystemClock,
        &sb.root,
    )
    .unwrap();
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
    let which = stub_which(None);
    let herdr = FakeHerdr::new(&sb.home);

    // Neither PI_CODING_AGENT_DIR nor HOME set -> no-agent-folder note.
    let env_no_agent = env_of(&[("AIRPORT_HOME", sb.state.to_str().unwrap())]);
    let res_no_agent = install(
        &sb.home,
        &sb.source,
        &default_tools(&sb, &which, None),
        &herdr,
        &env_no_agent,
        &SystemClock,
        &sb.root,
    )
    .unwrap();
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
    let res_agent = install(
        &sb.home,
        &sb.source,
        &default_tools(&sb, &which, None),
        &herdr,
        &env_agent,
        &SystemClock,
        &sb.root,
    )
    .unwrap();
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

#[test]
fn server_agent_partial_overrides_and_default_plist_path_and_upgrade_prerelease() {
    let sb = Sandbox::new("herdr");
    let inst = sb.home.join("airport");
    fs::create_dir_all(inst.join("bin")).unwrap();
    fs::write(inst.join("bin/airport-server"), "#!/bin/sh\n").unwrap();

    struct ForbidRunner;
    impl CommandRunner for ForbidRunner {
        fn run(&self, program: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
            panic!("must not invoke {program} {args:?}");
        }
    }

    struct FailNet;
    impl http::Transport for FailNet {
        fn send(
            &self,
            _: &str,
            _: &str,
            _: Option<&str>,
            _: Option<&str>,
        ) -> Result<http::RawResponse, http::TransportError> {
            Err(http::TransportError::Fatal(http::ClientError::new(
                0, "net", "down",
            )))
        }
    }

    // All 6 partial-override combinations of LABEL / DIR / LAUNCHCTL are refused before running.
    let agents_dir = sb.root.join("agents").to_string_lossy().into_owned();
    let overrides = [
        ("AIRPORT_SERVER_AGENT_LABEL", "com.example.test"),
        ("AIRPORT_SERVER_AGENT_DIR", agents_dir.as_str()),
        ("AIRPORT_SERVER_AGENT_LAUNCHCTL", "/bin/true"),
    ];
    let clock = FakeClock::new(0);
    for mask in 1u8..7u8 {
        let mut map: HashMap<String, String> = HashMap::new();
        map.insert("HOME".into(), sb.user_home.to_string_lossy().into_owned());
        for (bit, (k, v)) in overrides.iter().enumerate() {
            if (mask & (1 << bit)) != 0 {
                map.insert((*k).into(), (*v).into());
            }
        }
        let ctx = ServerAgentContext {
            install_dir: &inst,
            user_home: &sb.user_home,
            cwd: &sb.root,
            env: &map,
            runner: &ForbidRunner,
            transport: &FailNet,
            clock: &clock,
            is_macos: true,
            uid: 501,
        };
        let err = server_agent(ServerAgentAction::On, &ctx).unwrap_err();
        assert_eq!(
            err.message,
            "airport server-agent: AIRPORT_SERVER_AGENT_LABEL, AIRPORT_SERVER_AGENT_DIR, and AIRPORT_SERVER_AGENT_LAUNCHCTL must all be set together",
            "mask={mask}"
        );
    }

    // Default plist path lands under $HOME/Library/LaunchAgents/com.btimothy-har.airport.server.plist.
    struct RecordingLaunchctl(Mutex<Vec<Vec<String>>>);
    impl CommandRunner for RecordingLaunchctl {
        fn run(&self, program: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
            let mut row = vec![program.to_string()];
            row.extend(args.iter().map(|s| (*s).to_string()));
            self.0.lock().unwrap().push(row);
            if args.first() == Some(&"print") {
                return CommandOutput {
                    code: 113,
                    stdout: String::new(),
                    stderr: String::new(),
                };
            }
            CommandOutput {
                code: 0,
                stdout: String::new(),
                stderr: String::new(),
            }
        }
    }
    let lc = RecordingLaunchctl(Mutex::new(Vec::new()));
    let home_env = env_of(&[("HOME", sb.user_home.to_str().unwrap())]);
    let ctx = ServerAgentContext {
        install_dir: &inst,
        user_home: &sb.user_home,
        cwd: &sb.root,
        env: &home_env,
        runner: &lc,
        transport: &FailNet,
        clock: &clock,
        is_macos: true,
        uid: 501,
    };
    let status_out = server_agent(ServerAgentAction::Status, &ctx).unwrap();
    let expected_plist = sb
        .user_home
        .join("Library/LaunchAgents/com.btimothy-har.airport.server.plist");
    assert!(
        status_out.contains(&format!("absent ({})", expected_plist.display())),
        "got: {status_out}"
    );
    assert!(status_out.contains("not loaded"), "got: {status_out}");
    assert!(!sb.user_home.join("Library").exists());

    // Upgrade to a named pre-release fetches its tag install.sh and runs `sh -c <script> sh <home>`.
    fs::write(inst.join("airport"), "#!/bin/sh\n").unwrap();
    fs::write(inst.join("version"), "0.12.0 aaaaaaa\n").unwrap();
    struct PreFetcher(Mutex<Vec<String>>);
    impl ScriptFetcher for PreFetcher {
        fn fetch(&self, url: &str) -> Result<FetchedScript, AirportError> {
            self.0.lock().unwrap().push(url.to_string());
            Ok(FetchedScript {
                status: 200,
                body: "#!/bin/sh\nversion=0.13.0-rc.1\necho ok\n".into(),
            })
        }
    }
    struct RecordingSh(RefCell<Vec<(Vec<String>, PathBuf)>>);
    impl InteractiveRunner for RecordingSh {
        fn run(&self, prog: &str, args: &[&str], cwd: &Path) -> Result<u8, AirportError> {
            let mut cmd = vec![prog.to_string()];
            cmd.extend(args.iter().map(|s| (*s).to_string()));
            self.0.borrow_mut().push((cmd, cwd.to_path_buf()));
            Ok(0)
        }
    }
    let fetcher = PreFetcher(Mutex::new(Vec::new()));
    let sh = RecordingSh(RefCell::new(Vec::new()));
    let mut lines = Vec::new();
    let code = upgrade(
        Some(&inst),
        Some("0.13.0-rc.1"),
        false,
        &env_of(&[]),
        &fetcher,
        &sh,
        &mut |s| lines.push(s),
    )
    .unwrap();
    assert_eq!(code, 0);
    assert_eq!(
        fetcher.0.lock().unwrap().as_slice(),
        &[
            "https://github.com/btimothy-har/airport/releases/download/airport-v0.13.0-rc.1/install.sh"
        ]
    );
    let ran = sh.0.borrow();
    assert_eq!(ran.len(), 1);
    assert_eq!(ran[0].0[0], "sh");
    assert_eq!(ran[0].0[1], "-c");
    assert!(ran[0].0[2].contains("version=0.13.0-rc.1"));
    assert_eq!(ran[0].0[3], "sh");
    assert_eq!(ran[0].0[4], sb.home.to_string_lossy());
}
