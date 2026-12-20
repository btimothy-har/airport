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
            "program/tower/controller.sh",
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
        let server_bin = root.join("fake-server");
        fs::write(&server_bin, "#!/bin/sh\necho server\n").unwrap();
        Self {
            root,
            home,
            state,
            source,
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

    fn run_at(
        &self,
        home: &Path,
        which: &dyn Fn(&str) -> Option<PathBuf>,
        server: Option<PathBuf>,
        herdr: &dyn CommandRunner,
        env: &dyn Env,
        clock: &dyn Clock,
    ) -> Result<InstallResult, AirportError> {
        let tools = InstallTools {
            bun: PathBuf::from("/opt/bun/bin/bun"),
            which,
            build: default_build(),
            bin: None,
            server,
            user_home: Some(self.user_home.clone()),
        };
        install(home, &self.source, &tools, herdr, env, clock, &self.root)
    }

    fn run_default(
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
    fail_layout: bool,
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

fn collect_files(root: &Path, base: &Path, out: &mut Vec<String>) {
    for entry in fs::read_dir(root).unwrap() {
        let entry = entry.unwrap();
        let p = entry.path();
        if entry.file_type().unwrap().is_dir() {
            collect_files(&p, base, out);
        } else {
            out.push(p.strip_prefix(base).unwrap().to_string_lossy().into_owned());
        }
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
        assert!(herdr.cmds().is_empty());
    }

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
}

#[test]
fn lays_full_tree_wrapper_permissions_sweeps_strays_and_handles_lock_and_mid_failure() {
    let sb = Sandbox::new("her dr's");
    let program = sb.home.join("airport");
    fs::create_dir_all(program.join("old")).unwrap();
    let stray = program.join("old/stray.ts");
    fs::write(&stray, "old").unwrap();
    fs::write(sb.home.join("keys.json"), STOCK_KEYS).unwrap();

    let herdr = FakeHerdr::new(&sb.home);
    let mut env = sb.base_env();
    let custom_srv = sb.root.join("srv'home");
    env.insert("HC_SESSION".into(), "tbx".into());
    env.insert("HC_SOCKET".into(), String::new());
    env.insert(SERVER_HOME_ENV.into(), custom_srv.to_string_lossy().into());

    let res = sb.run_default(&herdr, &env).unwrap();
    assert!(!stray.exists() && program.join("old").is_dir());
    let mut laid = Vec::new();
    collect_files(&program, &sb.home, &mut laid);
    collect_files(&sb.home.join("mods"), &sb.home, &mut laid);
    laid.sort();
    assert_eq!(
        laid,
        vec![
            "airport/airport",
            "airport/bin/airport-server",
            "airport/client/index.ts",
            "airport/core/store/store.ts",
            "airport/omp-session/flight/flight.yml",
            "airport/omp-session/flight/index.ts",
            "airport/program/cli/cli.ts",
            "airport/program/tower/controller.sh",
            "airport/prompts/agents/flight-reviewer.md",
            "airport/prompts/commands/commands/away.md",
            "airport/prompts/skills/piloting/SKILL.md",
            "airport/prompts/templates/CONTROLLER_TEMPLATE.md",
            "airport/prompts/templates/FLIGHT_TEMPLATE.md",
            "airport/server-version",
            "airport/version",
            "mods/airport-tickets/main.js",
            "mods/airport-tickets/mod.json",
            "mods/airport/main.js",
            "mods/airport/mod.json",
        ]
    );
    assert_eq!(
        fs::read_to_string(program.join("client/index.ts")).unwrap(),
        "// client/index.ts\n"
    );
    assert_eq!(
        fs::read_to_string(sb.home.join("mods/airport/main.js")).unwrap(),
        "// herdr-views/keeper/main.js\n"
    );
    assert_eq!(
        fs::metadata(program.join("program/tower/controller.sh"))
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
    assert_eq!(
        fs::read_to_string(program.join("version")).unwrap(),
        "0.2.0 0123456789abcdef\n"
    );
    assert_eq!(
        fs::read_to_string(program.join("server-version")).unwrap(),
        "0.2.0 0123456789abcdef\n"
    );
    assert_eq!(res.written.last(), Some(&program.join("version")));
    assert_eq!(
        herdr.cmds(),
        vec![
            "herdr-app status",
            "herdr-app do layout.clone {\"name\":\"main\",\"as\":\"airport\"}"
        ]
    );
    assert_eq!(res.keys.len(), 1);

    let qh = sb.home.to_string_lossy().replace('\'', "'\\''");
    let qs = custom_srv.to_string_lossy().replace('\'', "'\\''");
    assert_eq!(
        fs::read_to_string(program.join("airport")).unwrap(),
        format!(
            "#!/bin/sh\nunset AIRPORT_SERVER_URL\nexport HERDR_APP_HOME='{qh}' AIRPORT_HOME='{}' HC_SESSION='tbx' AIRPORT_SERVER_URL_FILE='{qs}/server.url' AIRPORT_SERVER_HOME='{qs}'\nPATH='/opt/bun/bin:/opt/h/bin:/usr/bin:/nix/p/bin':\"$PATH\" exec '/opt/bun/bin/bun' '{qh}/airport/program/cli/cli.ts' \"$@\"\n",
            sb.state.display()
        )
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
        let future = FixedClock(SystemTime::now() + Duration::from_secs(minutes * 60));
        let res = sb2.run_at(
            &sb2.home,
            &w,
            Some(sb2.server_bin.clone()),
            &FakeHerdr::new(&sb2.home),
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

    // Replacing bin/airport-server changes inode and an open handle on the old file still reads old bytes.
    let srv_dst = program.join("bin/airport-server");
    let old_ino = fs::metadata(&srv_dst).unwrap().ino();
    let mut open_old = fs::File::open(&srv_dst).unwrap();
    fs::write(&sb.server_bin, "#!/bin/sh\necho server-new\n").unwrap();
    sb.run_default(&herdr, &rel_env).unwrap();
    assert_ne!(fs::metadata(&srv_dst).unwrap().ino(), old_ino);
    let mut old_bytes = String::new();
    open_old.read_to_string(&mut old_bytes).unwrap();
    assert_eq!(old_bytes, "#!/bin/sh\necho server\n");

    // Wrapper symlink to outside file and symlinked dir inside <home>/airport never touch outside files.
    let outside_file = sb.root.join("outside.txt");
    fs::write(&outside_file, "keep-me").unwrap();
    fs::remove_file(program.join("airport")).unwrap();
    std::os::unix::fs::symlink(&outside_file, program.join("airport")).unwrap();
    let outside_dir = sb.root.join("outside-dir");
    fs::create_dir_all(&outside_dir).unwrap();
    fs::write(outside_dir.join("keep.txt"), "keep").unwrap();
    std::os::unix::fs::symlink(&outside_dir, program.join("linked-dir")).unwrap();
    sb.run_default(&herdr, &rel_env).unwrap();
    assert_eq!(fs::read_to_string(&outside_file).unwrap(), "keep-me");
    assert_eq!(
        fs::read_to_string(outside_dir.join("keep.txt")).unwrap(),
        "keep"
    );
    assert!(
        !fs::symlink_metadata(program.join("airport"))
            .unwrap()
            .file_type()
            .is_symlink()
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
}
