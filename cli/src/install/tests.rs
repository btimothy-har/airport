use super::*;
use crate::test_env::env_of;
use crate::{Clock, SystemClock};
use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static SEQ: AtomicU64 = AtomicU64::new(0);

const MAIN_LAYOUT: &str =
    r#"{"id":"root","type":"row","children":[{"id":"work","type":"column","children":[]}]}"#;
const STOCK_KEYS: &str = "{\n  \"global\": {\n    \"cmd-n\": \"space.new\"\n  }\n}\n";

pub(crate) struct Sandbox {
    pub(crate) root: PathBuf,
    pub(crate) home: PathBuf,
    pub(crate) state: PathBuf,
    pub(crate) source: PathBuf,
    pub(crate) cli_bin: PathBuf,
    pub(crate) server_bin: PathBuf,
    pub(crate) user_home: PathBuf,
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

impl Sandbox {
    pub(crate) fn new(home_name: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "airport-install-unit-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&root).unwrap();
        let root = fs::canonicalize(&root).unwrap();
        let (home, state, source, user_home) = (
            root.join(home_name),
            root.join("state"),
            root.join("source"),
            root.join("user"),
        );
        fs::create_dir_all(home.join("layouts")).unwrap();
        fs::create_dir_all(&user_home).unwrap();
        fs::write(home.join("layouts/main.json"), MAIN_LAYOUT).unwrap();

        for rel in [
            "herdr-views/keeper/main.js",
            "herdr-views/keeper/mod.json",
            "herdr-views/board/main.js",
            "herdr-views/board/mod.json",
            "client/index.ts",
            "core/store/store.ts",
            "core/tests/store/store.test.ts",
            "core/store/notes.md",
            "program/cli/cli.ts",
            "program/cli/binary.ts",
            "program/install/payload.ts",
            "omp-session/controller/controller.sh",
            "omp-session/flight/index.ts",
            "omp-session/flight/flight.yml",
            "omp-session/tests/flight/index.test.ts",
            "prompts/commands/commands/away.md",
            "prompts/agents/flight-reviewer.md",
            "prompts/skills/piloting/SKILL.md",
            CONTROLLER_TEMPLATE,
            FLIGHT_TEMPLATE,
        ] {
            let p = source.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, format!("// {rel}\n")).unwrap();
        }
        let cli_bin = root.join("fake-airport");
        fs::write(&cli_bin, "#!/bin/sh\necho airport\n").unwrap();
        let server_bin = root.join("fake-server");
        fs::write(&server_bin, "#!/bin/sh\necho server\n").unwrap();
        Self {
            root,
            home,
            state,
            source,
            cli_bin,
            server_bin,
            user_home,
        }
    }

    pub(crate) fn base_env(&self) -> HashMap<String, String> {
        env_of(&[
            ("AIRPORT_HOME", self.state.to_str().unwrap()),
            ("HOME", self.user_home.to_str().unwrap()),
        ])
    }

    pub(crate) fn run_at(
        &self,
        home: &Path,
        which: &dyn Fn(&str) -> Option<PathBuf>,
        server: Option<PathBuf>,
        herdr: &dyn CommandRunner,
        env: &dyn Env,
        clock: &dyn Clock,
    ) -> Result<InstallResult, AirportError> {
        let tools = InstallTools {
            binary: self.cli_bin.clone(),
            which,
            build: default_build(),
            bin: None,
            server,
            user_home: Some(self.user_home.clone()),
        };
        install(home, &self.source, &tools, herdr, env, clock, &self.root)
    }

    pub(crate) fn run_default(
        &self,
        herdr: &dyn CommandRunner,
        env: &dyn Env,
    ) -> Result<InstallResult, AirportError> {
        let w = stub_which(None);
        self.run_at(
            &self.home,
            &w,
            Some(self.server_bin.clone()),
            herdr,
            env,
            &SystemClock,
        )
    }
}

pub(crate) struct FakeHerdr {
    home: PathBuf,
    running: bool,
    pub(crate) fail_layout: bool,
    calls: Mutex<Vec<String>>,
}

impl FakeHerdr {
    pub(crate) fn new(home: &Path) -> Self {
        Self {
            home: home.to_path_buf(),
            running: true,
            fail_layout: false,
            calls: Mutex::new(Vec::new()),
        }
    }

    fn cmds(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

impl CommandRunner for FakeHerdr {
    fn run(&self, program: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
        let mut parts = vec![program];
        parts.extend_from_slice(args);
        self.calls.lock().unwrap().push(parts.join(" "));
        if program != "herdr-app" {
            return CommandOutput {
                code: 0,
                stdout: String::new(),
                stderr: String::new(),
            };
        }
        if !self.running {
            return CommandOutput {
                code: 1,
                stdout: String::new(),
                stderr: "no Herdr window\n".into(),
            };
        }
        if args == ["status"] {
            return CommandOutput {
                code: 0,
                stdout: r#"{"layout":"main","space":null,"tab":null}"#.into(),
                stderr: String::new(),
            };
        }
        if args.first() == Some(&"do")
            && matches!(args.get(1), Some(&"layout.clone" | &"layout.switch"))
        {
            if self.fail_layout {
                return CommandOutput {
                    code: 0,
                    stdout: r#"{"error":"no such layout"}"#.into(),
                    stderr: String::new(),
                };
            }
            if args.get(1) == Some(&"layout.clone") {
                let cloned = format!(
                    "{},\"cloned_from\":{{\"name\":\"main\",\"version\":\"0.1.16\"}}}}",
                    MAIN_LAYOUT.strip_suffix('}').unwrap()
                );
                fs::write(self.home.join("layouts/airport.json"), cloned).unwrap();
            }
            return CommandOutput {
                code: 0,
                stdout: r#"{"ok":true}"#.into(),
                stderr: String::new(),
            };
        }
        panic!("unexpected command: {program} {args:?}");
    }
}

pub(crate) fn stub_which(missing: Option<&str>) -> impl Fn(&str) -> Option<PathBuf> + '_ {
    move |name| {
        if missing == Some(name) {
            return None;
        }
        match name {
            "hc" => Some(PathBuf::from("/opt/h/bin/hc")),
            "herdr-app" => Some(PathBuf::from("/opt/h/bin/herdr-app")),
            "git" => Some(PathBuf::from("/usr/bin/git")),
            "lazygit" => Some(PathBuf::from("/nix/p/bin/lazygit")),
            _ => None,
        }
    }
}

pub(crate) fn default_build() -> Build {
    Build {
        version: "0.2.0".into(),
        commit: "0123456789abcdef".into(),
    }
}

#[test]
fn refuses_missing_programs_templates_non_dir_home_and_stopped_herdr() {
    let sb = Sandbox::new("herdr");
    let env = sb.base_env();

    for name in ["hc", "herdr-app", "git"] {
        let (w, herdr) = (stub_which(Some(name)), FakeHerdr::new(&sb.home));
        let err = sb
            .run_at(
                &sb.home,
                &w,
                Some(sb.server_bin.clone()),
                &herdr,
                &env,
                &SystemClock,
            )
            .unwrap_err();
        assert_eq!(
            err.message,
            format!("airport install: {name} is not on PATH")
        );
        assert!(herdr.cmds().is_empty());
    }

    for (remove, named) in [
        (vec![FLIGHT_TEMPLATE], FLIGHT_TEMPLATE),
        (
            vec![CONTROLLER_TEMPLATE, FLIGHT_TEMPLATE],
            CONTROLLER_TEMPLATE,
        ),
    ] {
        let sb2 = Sandbox::new("herdr");
        for rel in remove {
            fs::remove_file(sb2.source.join(rel)).unwrap();
        }
        let herdr = FakeHerdr::new(&sb2.home);
        let err = sb2.run_default(&herdr, &sb2.base_env()).unwrap_err();
        assert_eq!(
            err.message,
            format!(
                "airport install: {} is missing: restore it from git or run make template to build it (a release carries it)",
                sb2.source.join(named).display()
            )
        );
        assert!(herdr.cmds().is_empty() && !sb2.state.exists());
    }

    let w = stub_which(None);
    let file_home = sb.root.join("file-home");
    fs::write(&file_home, "x").unwrap();
    for bad in [sb.root.join("absent"), file_home] {
        let before = snapshot_tree(&sb.root);
        let herdr = FakeHerdr::new(&bad);
        let err = sb
            .run_at(
                &bad,
                &w,
                Some(sb.server_bin.clone()),
                &herdr,
                &env,
                &SystemClock,
            )
            .unwrap_err();
        assert_eq!(
            err.message,
            format!(
                "airport install: Herdr is not running for {}: start it and run again",
                bad.display()
            )
        );
        assert!(herdr.cmds().is_empty() && snapshot_tree(&sb.root) == before);
    }

    let before_down = snapshot_tree(&sb.root);
    let mut down = FakeHerdr::new(&sb.home);
    down.running = false;
    let err = sb.run_default(&down, &env).unwrap_err();
    assert_eq!(
        err.message,
        format!(
            "airport install: Herdr is not running for {}: start it and run again",
            sb.home.display()
        )
    );
    assert_eq!(down.cmds(), vec!["herdr-app status"]);
    assert_eq!(snapshot_tree(&sb.root), before_down);
}

#[test]
fn lays_full_tree_wrapper_permissions_sweeps_strays_and_handles_lock_and_mid_failure() {
    let sb = Sandbox::new("her dr's");
    let program = sb.home.join("airport");
    fs::create_dir_all(program.join("old")).unwrap();
    let stray = program.join("old/stray.ts");
    fs::write(&stray, "old").unwrap();
    fs::write(sb.home.join("keys.json"), STOCK_KEYS).unwrap();
    fs::set_permissions(
        sb.source.join("client/index.ts"),
        fs::Permissions::from_mode(0o640),
    )
    .unwrap();

    let herdr = FakeHerdr::new(&sb.home);
    let mut env = sb.base_env();
    let custom_srv = sb.root.join("srv'home");
    env.insert("HC_SESSION".into(), "tbx".into());
    env.insert("HC_SOCKET".into(), String::new());
    env.insert(SERVER_HOME_ENV.into(), custom_srv.to_string_lossy().into());
    env.insert(
        "XDG_CONFIG_HOME".into(),
        sb.root.join("xdg-cfg").to_string_lossy().into(),
    );

    let res = sb.run_default(&herdr, &env).unwrap();
    assert!(!stray.exists() && !program.join("old").exists());
    assert_eq!(
        fs::metadata(program.join("client/index.ts"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o640
    );
    // Reinstall preserves the copied source file's mode.
    sb.run_default(&herdr, &env).unwrap();
    assert_eq!(
        fs::metadata(program.join("client/index.ts"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o640
    );
    for required in [
        "airport/airport",
        "airport/bin/airport",
        "airport/bin/airport-server",
        "airport/client/index.ts",
        "airport/core/store/store.ts",
        "airport/omp-session/controller/controller.sh",
        "airport/omp-session/flight/flight.yml",
        "airport/omp-session/flight/index.ts",
        "airport/prompts/agents/flight-reviewer.md",
        "airport/prompts/commands/commands/away.md",
        "airport/prompts/skills/piloting/SKILL.md",
        "airport/prompts/templates/CONTROLLER_TEMPLATE.md",
        "airport/prompts/templates/FLIGHT_TEMPLATE.md",
        "airport/server-version",
        "airport/version",
        "mods/airport/main.js",
        "mods/airport/mod.json",
        "mods/airport-tickets/main.js",
        "mods/airport-tickets/mod.json",
    ] {
        assert!(sb.home.join(required).is_file(), "missing {required}");
    }
    for forbidden in [
        "airport/core/tests",
        "airport/core/store/notes.md",
        "airport/omp-session/tests",
        "airport/program",
    ] {
        assert!(!sb.home.join(forbidden).exists(), "unexpected {forbidden}");
    }
    assert_eq!(
        fs::read_to_string(program.join("client/index.ts")).unwrap(),
        "// client/index.ts\n"
    );
    assert_eq!(
        fs::read_to_string(sb.home.join("mods/airport/main.js")).unwrap(),
        "// herdr-views/keeper/main.js\n"
    );
    assert_eq!(
        fs::metadata(program.join("omp-session/controller/controller.sh"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o755
    );
    assert_eq!(
        fs::metadata(program.join("bin/airport"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o755
    );
    assert_eq!(
        fs::metadata(program.join("bin/airport-server"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o755
    );
    assert_eq!(crate::version::read_build(&program), Some(default_build()));
    let server_ver = fs::read_to_string(program.join("server-version")).unwrap();
    assert!(server_ver.contains("0.2.0") && server_ver.contains("0123456789abcdef"));
    assert_eq!(res.written.last(), Some(&program.join("version")));
    assert_eq!(
        herdr.cmds(),
        vec![
            "herdr-app status",
            "herdr-app do layout.clone {\"name\":\"main\",\"as\":\"airport\"}",
            "herdr-app status",
            "herdr-app do layout.switch {\"name\":\"airport\"}"
        ]
    );

    let wrapper_text = fs::read_to_string(program.join("airport")).unwrap();
    assert!(wrapper_text.starts_with("#!/bin/sh\n"));
    assert!(wrapper_text.contains("unset AIRPORT_SERVER_URL"));
    assert_eq!(
        support::read_wrapper_var(&wrapper_text, "HERDR_APP_HOME").as_deref(),
        Some(sb.home.to_string_lossy().as_ref())
    );
    assert_eq!(
        support::read_wrapper_var(&wrapper_text, "AIRPORT_HOME").as_deref(),
        Some(sb.state.to_string_lossy().as_ref())
    );
    assert_eq!(
        support::read_wrapper_var(&wrapper_text, "HC_SESSION").as_deref(),
        Some("tbx")
    );
    assert_eq!(
        support::read_wrapper_var(&wrapper_text, SERVER_URL_FILE_ENV).as_deref(),
        Some(custom_srv.join("server.url").to_string_lossy().as_ref())
    );
    assert_eq!(
        support::read_wrapper_var(&wrapper_text, SERVER_HOME_ENV).as_deref(),
        Some(custom_srv.to_string_lossy().as_ref())
    );
    assert!(
        wrapper_text.contains("PATH='/opt/h/bin:/usr/bin:/nix/p/bin':\"$PATH\" exec ")
            && wrapper_text.contains("/airport/bin/airport' \"$@\"")
    );
    assert_eq!(
        fs::metadata(&sb.state).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(sb.state.join("herdr-home"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );

    // Mid-reinstall layout failure deletes the earlier version file and preserves keys.json.
    fs::write(sb.home.join("keys.json"), STOCK_KEYS).unwrap();
    let mut failing = FakeHerdr::new(&sb.home);
    failing.fail_layout = true;
    assert!(
        sb.run_default(&failing, &sb.base_env())
            .unwrap_err()
            .message
            .contains("layout.switch failed")
    );
    assert!(!program.join("version").exists() && !sb.home.join("airport-install.lock").exists());
    assert_eq!(
        fs::read_to_string(sb.home.join("keys.json")).unwrap(),
        STOCK_KEYS
    );

    // Install lock refuses 5-minute lock with exact message and takes over 11-minute stale lock.
    struct FixedClock(SystemTime);
    impl Clock for FixedClock {
        fn now(&self) -> Instant {
            Instant::now()
        }
        fn sleep(&self, _: Duration) {}
        fn epoch_ms(&self) -> i64 {
            self.0
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0)
        }
    }
    let w = stub_which(None);
    for (minutes, taken) in [(5u64, false), (11, true)] {
        let sb2 = Sandbox::new("herdr");
        let lock = sb2.home.join("airport-install.lock");
        fs::create_dir(&lock).unwrap();
        let before = snapshot_tree(&sb2.root);
        let herdr2 = FakeHerdr::new(&sb2.home);
        let future = FixedClock(SystemTime::now() + Duration::from_secs(minutes * 60));
        let res = sb2.run_at(
            &sb2.home,
            &w,
            Some(sb2.server_bin.clone()),
            &herdr2,
            &sb2.base_env(),
            &future,
        );
        if taken {
            assert!(res.is_ok(), "minutes={minutes}");
        } else {
            assert_eq!(
                res.unwrap_err().message,
                format!(
                    "airport install: another install is running for {} ({}): run it again when that one ends, or remove {} if none is running",
                    sb2.home.display(),
                    lock.display(),
                    lock.display()
                )
            );
            assert!(herdr2.cmds().is_empty() && snapshot_tree(&sb2.root) == before);
        }
        assert_eq!(lock.exists(), !taken, "minutes={minutes}");
    }
}

#[test]
fn guards_version_on_copy_failure_atomic_binary_symlink_safety_and_equality() {
    use std::io::Read;
    use std::os::unix::fs::MetadataExt;
    let sb = Sandbox::new("herdr");
    let program = sb.home.join("airport");
    let herdr = FakeHerdr::new(&sb.home);

    // Relative AIRPORT_HOME is written to the wrapper as an absolute path.
    let rel_env = env_of(&[
        ("AIRPORT_HOME", "rel-state"),
        ("HOME", sb.user_home.to_str().unwrap()),
    ]);
    sb.run_default(&herdr, &rel_env).unwrap();
    let wrap = fs::read_to_string(program.join("airport")).unwrap();
    assert!(wrap.contains(&format!(
        "AIRPORT_HOME='{}'",
        sb.root.join("rel-state").display()
    )));

    // Replacing bin/airport and bin/airport-server changes inodes and open handles on the old files still read old bytes.
    let cli_dst = program.join("bin/airport");
    let old_cli_ino = fs::metadata(&cli_dst).unwrap().ino();
    let mut open_old_cli = fs::File::open(&cli_dst).unwrap();
    fs::write(&sb.cli_bin, "#!/bin/sh\necho airport-new\n").unwrap();
    let srv_dst = program.join("bin/airport-server");
    let old_ino = fs::metadata(&srv_dst).unwrap().ino();
    let mut open_old = fs::File::open(&srv_dst).unwrap();
    fs::write(&sb.server_bin, "#!/bin/sh\necho server-new\n").unwrap();
    sb.run_default(&herdr, &rel_env).unwrap();
    assert_ne!(fs::metadata(&cli_dst).unwrap().ino(), old_cli_ino);
    let mut old_cli_bytes = String::new();
    open_old_cli.read_to_string(&mut old_cli_bytes).unwrap();
    assert_eq!(old_cli_bytes, "#!/bin/sh\necho airport\n");
    assert_ne!(fs::metadata(&srv_dst).unwrap().ino(), old_ino);
    let mut old_bytes = String::new();
    open_old.read_to_string(&mut old_bytes).unwrap();
    assert_eq!(old_bytes, "#!/bin/sh\necho server\n");
    // Fresh-sandbox AIRPORT_HOME inside not-yet-existing <home>/airport refuses without creating folders.
    let fresh = Sandbox::new("herdr");
    let fresh_program = fresh.home.join("airport");
    let fresh_bad_env = env_of(&[
        (
            "AIRPORT_HOME",
            fresh_program.join("state").to_str().unwrap(),
        ),
        ("HOME", fresh.user_home.to_str().unwrap()),
    ]);
    let fresh_before = snapshot_tree(&fresh.root);
    assert_eq!(
        fresh
            .run_default(&FakeHerdr::new(&fresh.home), &fresh_bad_env)
            .unwrap_err()
            .message,
        format!(
            "airport install: AIRPORT_HOME is inside {}: its files would be deleted",
            fresh_program.display()
        )
    );
    assert_eq!(snapshot_tree(&fresh.root), fresh_before);

    // Wrapper, bin/airport, copied file, server-version, and stray symlinked dir never touch outside files.
    let out_wrap = sb.root.join("outside-wrap.txt");
    let out_cli = sb.root.join("outside-cli.txt");
    let out_copy = sb.root.join("outside-copy.txt");
    let out_sver = sb.root.join("outside-sver.txt");
    for (p, dst) in [
        (&out_wrap, program.join("airport")),
        (&out_cli, program.join("bin/airport")),
        (&out_copy, program.join("client/index.ts")),
        (&out_sver, program.join("server-version")),
    ] {
        fs::write(p, "keep-me").unwrap();
        fs::remove_file(&dst).unwrap();
        std::os::unix::fs::symlink(p, &dst).unwrap();
    }
    let outside_dir = sb.root.join("outside-dir");
    fs::create_dir_all(&outside_dir).unwrap();
    fs::write(outside_dir.join("keep.txt"), "keep").unwrap();
    std::os::unix::fs::symlink(&outside_dir, program.join("linked-dir")).unwrap();
    sb.run_default(&herdr, &rel_env).unwrap();
    for (p, dst) in [
        (&out_wrap, program.join("airport")),
        (&out_cli, program.join("bin/airport")),
        (&out_copy, program.join("client/index.ts")),
        (&out_sver, program.join("server-version")),
    ] {
        assert_eq!(fs::read_to_string(p).unwrap(), "keep-me");
        assert!(!fs::symlink_metadata(&dst).unwrap().file_type().is_symlink());
    }
    assert_eq!(
        fs::read_to_string(outside_dir.join("keep.txt")).unwrap(),
        "keep"
    );

    // Symlinked destination folder (top-level, nested two levels down, AND mod folder) is refused with nothing written.
    for (link_at, sentinel) in [
        (program.join("client"), "index.ts"),
        (program.join("core/store"), "store.ts"),
        (sb.home.join("mods/airport"), "main.js"),
    ] {
        let sb_link = Sandbox::new("herdr");
        let h_link = FakeHerdr::new(&sb_link.home);
        sb_link.run_default(&h_link, &sb_link.base_env()).unwrap();
        let rel_link = link_at.strip_prefix(&sb.home).unwrap();
        let target_link = sb_link.home.join(rel_link);
        fs::remove_dir_all(&target_link).unwrap();
        let ext = sb_link.root.join("ext-dir");
        fs::create_dir_all(&ext).unwrap();
        fs::write(ext.join(sentinel), "person-file").unwrap();
        std::os::unix::fs::symlink(&ext, &target_link).unwrap();
        let before = snapshot_tree(&sb_link.root);
        let err = sb_link
            .run_default(&h_link, &sb_link.base_env())
            .unwrap_err();
        assert!(err.message.contains(&target_link.display().to_string()));
        assert_eq!(
            fs::read_to_string(ext.join(sentinel)).unwrap(),
            "person-file"
        );
        assert!(
            fs::symlink_metadata(&target_link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(snapshot_tree(&sb_link.root), before);
    }

    // Installing through a symlinked Herdr home, then real path, then link again all pass and record the real path.
    let sb_hlink = Sandbox::new("real-herdr");
    let home_link = sb_hlink.root.join("herdr-link");
    std::os::unix::fs::symlink(&sb_hlink.home, &home_link).unwrap();
    let w = stub_which(None);
    for target_home in [&home_link, &sb_hlink.home, &home_link] {
        let h = FakeHerdr::new(target_home);
        sb_hlink
            .run_at(
                target_home,
                &w,
                Some(sb_hlink.server_bin.clone()),
                &h,
                &sb_hlink.base_env(),
                &SystemClock,
            )
            .unwrap();
    }
    assert_eq!(
        fs::read_to_string(sb_hlink.state.join("herdr-home"))
            .unwrap()
            .trim(),
        sb_hlink.home.to_string_lossy()
    );
    // AIRPORT_HOME equal to <home>/airport and via '..' are refused without deleting version.
    for bad in [program.clone(), program.join("../airport/program")] {
        let bad_env = env_of(&[
            ("AIRPORT_HOME", bad.to_str().unwrap()),
            ("HOME", sb.user_home.to_str().unwrap()),
        ]);
        assert!(
            sb.run_default(&herdr, &bad_env)
                .unwrap_err()
                .message
                .contains("AIRPORT_HOME is inside")
        );
        assert!(program.join("version").exists());
    }

    // Unreadable source file (copy failure) over an earlier install removes version and names the path.
    let src_file = sb.source.join("client/index.ts");
    fs::set_permissions(&src_file, fs::Permissions::from_mode(0o000)).unwrap();
    let err = sb.run_default(&herdr, &rel_env).unwrap_err();
    fs::set_permissions(&src_file, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(
        err.message.contains("copyfile") && err.message.contains(&src_file.display().to_string())
    );
    assert!(!program.join("version").exists());

    // Rename failure (copy succeeds, non-empty dir at destination) names the path, removes version, and leaves no staged file.
    sb.run_default(&herdr, &rel_env).unwrap();
    assert!(program.join("version").exists());
    let dst_file = program.join("client/index.ts");
    fs::remove_file(&dst_file).unwrap();
    fs::create_dir_all(&dst_file).unwrap();
    fs::write(dst_file.join("nested"), "x").unwrap();
    let err = sb.run_default(&herdr, &rel_env).unwrap_err();
    assert!(
        err.message.contains("rename") && err.message.contains(&dst_file.display().to_string())
    );
    assert!(!program.join("version").exists());
    let client_entries: Vec<_> = fs::read_dir(program.join("client"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(client_entries, vec!["index.ts"]);
}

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
    assert!(!first.previous_wrapper && !first.kept_server && !first.replaced_server);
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
    assert!(keep.previous_wrapper && keep.kept_server && !keep.replaced_server);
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

    // Existing local-mode wrapper without --server is refused without creating state folder.
    fs::create_dir_all(&program).unwrap();
    let wrapper = program.join("airport");
    fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\nexport HERDR_APP_HOME='{}' AIRPORT_HOME='{}'\n",
            sb.home.display(),
            sb.state.display()
        ),
    )
    .unwrap();
    assert_eq!(
        sb.run_at(&sb.home, &w, None, &herdr, &env, &SystemClock)
            .unwrap_err()
            .message,
        "airport install: a server binary is needed: pass --server <path> (or run make airport SERVER=1)"
    );
    assert!(!sb.state.exists());

    // Unreadable earlier wrapper stops install with the open error naming the wrapper path.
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
fn install_migrates_old_server_home_human_token_to_canonical_path_0600_and_removes_old() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    let xdg = sb.root.join("xdg-move");
    let old_dir = sb.user_home.join(".local/state/airport-server");
    let old_token = old_dir.join("human-token");
    fs::create_dir_all(&old_dir).unwrap();
    fs::write(&old_token, "tok-1\n").unwrap();

    let mut env = sb.base_env();
    env.insert("XDG_CONFIG_HOME".into(), xdg.to_string_lossy().into());

    sb.run_default(&herdr, &env).unwrap();

    let parent = xdg.join("airport");
    let target = parent.join("human-token");
    assert_eq!(
        fs::metadata(&parent).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(&target).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(fs::read_to_string(&target).unwrap(), "tok-1\n");
    assert!(!old_token.exists());
}

#[test]
fn install_human_token_migration_is_idempotent_and_cleans_identical_old_file() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    let xdg = sb.root.join("xdg-idem");
    let old_dir = sb.user_home.join(".local/state/airport-server");
    let old_token = old_dir.join("human-token");
    fs::create_dir_all(&old_dir).unwrap();
    fs::write(&old_token, "tok-1\n").unwrap();

    let mut env = sb.base_env();
    env.insert("XDG_CONFIG_HOME".into(), xdg.to_string_lossy().into());

    sb.run_default(&herdr, &env).unwrap();
    let parent = xdg.join("airport");
    let target = parent.join("human-token");
    assert!(!old_token.exists());

    // Second run with no old file restores permissions and keeps content.
    fs::set_permissions(&parent, fs::Permissions::from_mode(0o755)).unwrap();
    fs::set_permissions(&target, fs::Permissions::from_mode(0o644)).unwrap();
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
    assert!(!old_token.exists());

    // Re-creating old file with identical bytes removes the old copy cleanly.
    fs::write(&old_token, "tok-1\n").unwrap();
    fs::set_permissions(&target, fs::Permissions::from_mode(0o644)).unwrap();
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
    assert!(!old_token.exists());
}

#[test]
fn install_human_token_migration_failure_preflights_without_touching_install_or_old_token() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    sb.run_default(&herdr, &sb.base_env()).unwrap();

    let program = sb.home.join("airport");
    let version_path = program.join("version");
    let cli_bin_path = program.join("bin/airport");
    let version_before = fs::read(&version_path).unwrap();
    let bin_before = fs::read(&cli_bin_path).unwrap();

    let old_dir = sb.user_home.join(".local/state/airport-server");
    let old_token = old_dir.join("human-token");
    fs::create_dir_all(&old_dir).unwrap();
    fs::write(&old_token, "tok-keep\n").unwrap();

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
    assert_eq!(fs::read_to_string(&old_token).unwrap(), "tok-keep\n");

    // 2. Directory at target path fails cleanly with no stray temp files.
    let dir_xdg = sb.root.join("xdg-target-dir");
    let dir_parent = dir_xdg.join("airport");
    fs::create_dir_all(dir_parent.join("human-token")).unwrap();
    let mut dir_env = sb.base_env();
    dir_env.insert("XDG_CONFIG_HOME".into(), dir_xdg.to_string_lossy().into());
    assert!(sb.run_default(&herdr, &dir_env).is_err());
    assert_eq!(fs::read(&version_path).unwrap(), version_before);
    assert_eq!(fs::read(&cli_bin_path).unwrap(), bin_before);
    assert_eq!(fs::read_to_string(&old_token).unwrap(), "tok-keep\n");
    let entries: Vec<String> = fs::read_dir(&dir_parent)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec!["human-token"]);
}

#[test]
fn install_human_token_conflict_refuses_in_preflight_with_auth_me_guidance() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    sb.run_default(&herdr, &sb.base_env()).unwrap();

    let program = sb.home.join("airport");
    let version_path = program.join("version");
    let cli_bin_path = program.join("bin/airport");
    let version_before = fs::read(&version_path).unwrap();
    let bin_before = fs::read(&cli_bin_path).unwrap();

    let old_dir = sb.user_home.join(".local/state/airport-server");
    let old_token = old_dir.join("human-token");
    fs::create_dir_all(&old_dir).unwrap();
    fs::write(&old_token, "old\n").unwrap();

    let xdg = sb.root.join("xdg-conflict");
    let target = xdg.join("airport/human-token");
    fs::create_dir_all(target.parent().unwrap()).unwrap();
    fs::write(&target, "new\n").unwrap();

    let mut env = sb.base_env();
    env.insert("XDG_CONFIG_HOME".into(), xdg.to_string_lossy().into());
    let err = sb.run_default(&herdr, &env).unwrap_err();

    assert_eq!(fs::read(&version_path).unwrap(), version_before);
    assert_eq!(fs::read(&cli_bin_path).unwrap(), bin_before);
    assert_eq!(fs::read_to_string(&old_token).unwrap(), "old\n");
    assert_eq!(fs::read_to_string(&target).unwrap(), "new\n");
    assert!(
        err.message.contains(&old_token.display().to_string()),
        "{}",
        err.message
    );
    assert!(
        err.message.contains(&target.display().to_string()),
        "{}",
        err.message
    );
    assert!(err.message.contains("/api/v1/auth/me"), "{}", err.message);
    assert!(
        err.message
            .contains(&old_dir.join("server.url").display().to_string()),
        "{}",
        err.message
    );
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
fn install_migrates_human_token_from_previous_wrapper_server_home() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    let srv_a = sb.root.join("srv-a");
    let srv_b = sb.root.join("srv-b");
    let xdg_cfg = sb.root.join("xdg-cfg");
    fs::create_dir_all(&srv_a).unwrap();
    fs::create_dir_all(&srv_b).unwrap();
    let mut env_a = sb.base_env();
    env_a.insert("AIRPORT_SERVER_HOME".into(), srv_a.to_string_lossy().into());
    env_a.insert("XDG_CONFIG_HOME".into(), xdg_cfg.to_string_lossy().into());
    sb.run_default(&herdr, &env_a).unwrap();

    // Place an old human-token in srv-a (the previous wrapper's server home).
    let old_a = srv_a.join("human-token");
    fs::write(&old_a, "from-srv-a\n").unwrap();

    // Reinstall pointing at srv-b: laydown must still migrate srv-a/human-token.
    let mut env_b = sb.base_env();
    env_b.insert("AIRPORT_SERVER_HOME".into(), srv_b.to_string_lossy().into());
    env_b.insert("XDG_CONFIG_HOME".into(), xdg_cfg.to_string_lossy().into());
    sb.run_default(&herdr, &env_b).unwrap();

    let target = xdg_cfg.join("airport/human-token");
    assert!(!old_a.exists());
    assert_eq!(fs::read_to_string(&target).unwrap(), "from-srv-a\n");
    assert_eq!(
        fs::metadata(&target).unwrap().permissions().mode() & 0o777,
        0o600
    );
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
fn migrate_human_token_leaves_old_path_intact_when_readonly_parent_fails_write() {
    let sb = Sandbox::new("herdr");
    let old_dir = sb.root.join("old-srv");
    fs::create_dir_all(&old_dir).unwrap();
    let old_path = old_dir.join("human-token");
    fs::write(&old_path, "do-not-lose\n").unwrap();

    let ro_dir = sb.root.join("ro-parent");
    fs::create_dir_all(&ro_dir).unwrap();
    fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o500)).unwrap();
    let target = ro_dir.join("human-token");

    let res = migrate_human_token(
        std::slice::from_ref(&old_path),
        &target,
        false,
        &old_dir.join("server.url"),
    );
    fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o700)).unwrap();

    assert!(res.is_err());
    assert_eq!(fs::read_to_string(&old_path).unwrap(), "do-not-lose\n");
    assert!(!target.exists());
}

#[test]
fn install_with_explicit_admin_token_file_preserves_existing_parent_mode() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    let old_dir = sb.user_home.join(".local/state/airport-server");
    fs::create_dir_all(&old_dir).unwrap();
    let old_token = old_dir.join("human-token");
    fs::write(&old_token, "migrated-token\n").unwrap();

    let existing_dir = sb.root.join("existing-0755");
    fs::create_dir_all(&existing_dir).unwrap();
    fs::set_permissions(&existing_dir, fs::Permissions::from_mode(0o755)).unwrap();
    let target = existing_dir.join("my-token");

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
    assert_eq!(fs::read_to_string(&target).unwrap(), "migrated-token\n");
    assert!(!old_token.exists());
}

#[test]
fn install_removes_stale_human_token_temp_file() {
    let sb = Sandbox::new("herdr");
    let herdr = FakeHerdr::new(&sb.home);
    let xdg = sb.root.join("xdg-stale-tmp");
    let dir = xdg.join("airport");
    fs::create_dir_all(&dir).unwrap();
    let stale = dir.join(".human-token.tmp.99999.1");
    fs::write(&stale, "partial\n").unwrap();

    let mut env = sb.base_env();
    env.insert("XDG_CONFIG_HOME".into(), xdg.to_string_lossy().into());

    sb.run_default(&herdr, &env).unwrap();

    assert!(!stale.exists());
}

pub(crate) fn snapshot_tree(root: &Path) -> std::collections::BTreeMap<String, Vec<u8>> {
    fn walk(dir: &Path, base: &Path, out: &mut std::collections::BTreeMap<String, Vec<u8>>) {
        for entry in fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            let rel = path
                .strip_prefix(base)
                .unwrap()
                .to_string_lossy()
                .into_owned();
            let ft = fs::symlink_metadata(&path).unwrap().file_type();
            if ft.is_symlink() {
                let target = fs::read_link(&path).unwrap();
                out.insert(
                    format!("L:{rel}"),
                    target.to_string_lossy().as_bytes().to_vec(),
                );
            } else if ft.is_dir() {
                out.insert(format!("D:{rel}"), Vec::new());
                walk(&path, base, out);
            } else {
                out.insert(format!("F:{rel}"), fs::read(&path).unwrap());
            }
        }
    }
    let mut out = std::collections::BTreeMap::new();
    walk(root, root, &mut out);
    out
}
