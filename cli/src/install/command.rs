//! CLI orchestration for `airport install <herdr home> [--server <path>]`,
//! matching `program/cli/cli.ts`'s `install` branch (server mode only).

use std::path::{Path, PathBuf};

use crate::cli::CliIo;
use crate::run::{CommandRunner, RunOptions};
use crate::server_agent::resolve_path;
use crate::ticket_format::option_of;
use crate::version::{Build, build_text};
use crate::{AirportError, Clock, Env, auth};

use super::support::{resolve_checkout_source, which_in_path};
use super::{InstallTools, install};

const REOPEN_BOARD: &str =
    "Close and reopen an open ticket board: it keeps the earlier version's script.";
const SESSIONS_INTRO: &str = "Running the files they started with (type /restart in each controller when its input box is empty; end each flight's omp and start the flight again with `airport start <id>`):";
const MODE_ADVICE: &str = "Mode changed: running sessions' `airport` commands follow the new mode at once while their own extension keeps the old mode — end and start each session afresh before using it again (end each controller's omp so the airport starts it again; end each flight's omp and start the flight again with `airport start <id>`)";

/// Seam for post-install tower role refresh and old-session listing (`sessionsOnOldFiles` in
/// `program/tower/old-files.ts`), to be wired by the open-tower piece once `list_towers` and
/// `write_role` are ported. The wired implementation must rewrite each controller's role file
/// (`write_role`) before listing live sessions on `listing_url_file`.
#[derive(Debug, Clone, Copy)]
pub struct OldSessionsRequest<'a> {
    pub herdr_home: &'a Path,
    pub state_folder: &'a Path,
    pub install_dir: &'a Path,
    pub listing_url_file: Option<&'a Path>,
}

fn parse_install_args(args: &[String]) -> Result<(PathBuf, Option<PathBuf>), AirportError> {
    let Some(herdr_home) = args
        .first()
        .filter(|a| !a.is_empty() && !a.starts_with("--"))
    else {
        return Err(AirportError::new("install needs <herdr home>"));
    };
    if args.iter().any(|a| a == "--local") {
        return Err(AirportError::new(
            "airport install: --local is not supported: pass --server <path>",
        ));
    }
    let server = option_of(args, "--server", 1)?.map(PathBuf::from);
    Ok((PathBuf::from(herdr_home), server))
}

/// CLI entry point for `airport install <herdr home> [--server <path>]`.
pub fn run_install(
    args: &[String],
    env: &dyn Env,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
    io: CliIo<'_>,
) -> Result<Vec<String>, AirportError> {
    let (raw_home, raw_server) = parse_install_args(args)?;
    let exe = std::env::current_exe().ok();
    let source = resolve_checkout_source(exe.as_deref())?;
    let cwd = io
        .cwd
        .map(Path::to_path_buf)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let path_env = env.get("PATH");
    let which = |name: &str| which_in_path(name, path_env.as_deref(), &cwd);
    let bun =
        which("bun").ok_or_else(|| AirportError::new("airport install: bun is not on PATH"))?;
    let head = runner.run(
        "git",
        &["-C", &source.to_string_lossy(), "rev-parse", "HEAD"],
        RunOptions::default(),
    );
    let commit = if head.code == 0 && !head.stdout.trim().is_empty() {
        head.stdout.trim().to_string()
    } else {
        "unknown".to_string()
    };
    let build = Build {
        version: "dev".to_string(),
        commit,
    };
    run_install_with(
        &raw_home,
        raw_server.as_deref(),
        &source,
        bun,
        build,
        &which,
        env,
        runner,
        clock,
        io,
        &|req| refresh_and_list_old_sessions(req, env, runner),
    )
}

struct InstallSessionEnv<'a> {
    base: &'a dyn Env,
    home: String,
    url_file: String,
}

impl Env for InstallSessionEnv<'_> {
    fn get(&self, key: &str) -> Option<String> {
        match key {
            "AIRPORT_HOME" => Some(self.home.clone()),
            crate::http::SERVER_URL_FILE_ENV => Some(self.url_file.clone()),
            crate::http::SERVER_URL_ENV => None,
            _ => self.base.get(key),
        }
    }
}

struct HerdrHomeRunner<'a> {
    inner: &'a dyn CommandRunner,
    herdr_home: String,
}

impl CommandRunner for HerdrHomeRunner<'_> {
    fn run(
        &self,
        program: &str,
        args: &[&str],
        options: RunOptions<'_>,
    ) -> crate::run::CommandOutput {
        let mut env = options.env.to_vec();
        env.push(("HERDR_APP_HOME", self.herdr_home.clone()));
        self.inner.run(
            program,
            args,
            RunOptions {
                env: &env,
                ..options
            },
        )
    }
}

pub(crate) fn refresh_and_list_old_sessions(
    req: &OldSessionsRequest<'_>,
    env: &dyn Env,
    runner: &dyn CommandRunner,
) -> Result<Vec<String>, AirportError> {
    let Some(url_file) = req.listing_url_file else {
        return Ok(Vec::new());
    };
    let overlay = InstallSessionEnv {
        base: env,
        home: req.state_folder.to_string_lossy().into_owned(),
        url_file: url_file.to_string_lossy().into_owned(),
    };
    let cfg = crate::http::ServerConfig::require_from_env(&overlay)?;
    let store = crate::tower::tower_store::TowerClient::from_config_or_caller(&cfg, &overlay)?;
    let app = HerdrHomeRunner {
        inner: runner,
        herdr_home: req.herdr_home.to_string_lossy().into_owned(),
    };
    crate::tower::old_files::sessions_on_old_files(req.install_dir, req.state_folder, &app, &store)
        .map_err(AirportError::from)
}

#[allow(clippy::too_many_arguments)]
pub fn run_install_with(
    raw_home: &Path,
    raw_server: Option<&Path>,
    source: &Path,
    bun: PathBuf,
    build: Build,
    which: &dyn Fn(&str) -> Option<PathBuf>,
    env: &dyn Env,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
    io: CliIo<'_>,
    refresh_and_list_old_sessions: &dyn Fn(
        &OldSessionsRequest<'_>,
    ) -> Result<Vec<String>, AirportError>,
) -> Result<Vec<String>, AirportError> {
    let cwd = io
        .cwd
        .map(Path::to_path_buf)
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("/"));
    let home = resolve_path(&cwd, raw_home);
    let server = raw_server.map(|s| resolve_path(&cwd, s));
    let user_home = io
        .user_home
        .map(Path::to_path_buf)
        .or_else(|| auth::user_home(env).ok());
    let bin = env
        .get("XDG_BIN_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            let h = env
                .get("HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .or_else(|| user_home.clone())?;
            Some(h.join(".local").join("bin"))
        });

    let earlier = home.join("mods/airport-tickets/main.js").exists();
    let tools = InstallTools {
        bun,
        which,
        build: build.clone(),
        bin,
        server,
        user_home,
    };
    let res = install(&home, source, &tools, runner, env, clock, &cwd)?;
    let program = home.join("airport");

    let mut out = Vec::new();
    out.push(format!(
        "Installed the airport {} into {} ({} files).",
        build_text(Some(&build)),
        program.display(),
        res.written.len()
    ));
    out.push(if res.kept_server {
        "Mode: server (kept; the server binary was not rebuilt).".to_string()
    } else {
        format!("Mode: server ({}).", res.server_url_file.display())
    });
    if res.state_folder_changed
        && let Some(prev) = &res.previous_state_folder
    {
        out.push(format!(
            "State folder changed: was {}, now {}: running sessions and the tickets of local mode stay in the old folder; install again with AIRPORT_HOME={} to keep it.",
            prev.display(),
            res.state_folder.display(),
            prev.display()
        ));
    }
    out.push(format!("State folder: {}.", res.state_folder.display()));
    if res.replaced_server {
        let srv_home = res
            .server_url_file
            .parent()
            .unwrap_or(Path::new("/"))
            .display();
        out.push(format!(
            "Replaced bin/airport-server: a running server keeps the old build until restarted (run `airport server-agent on` on macOS, or stop and start `AIRPORT_SERVER_HOME={srv_home} {} serve`).",
            program.join("bin/airport-server").display()
        ));
    }
    out.extend(res.notes);
    out.extend(res.keys);

    let server_url_changed = res.previous_wrapper
        && res.previous_server_url_file.as_deref() != Some(res.server_url_file.as_path());
    let listing_url_file = if res.previous_wrapper {
        res.previous_server_url_file.as_deref()
    } else {
        Some(res.server_url_file.as_path())
    };
    let req = OldSessionsRequest {
        herdr_home: &home,
        state_folder: &res.state_folder,
        install_dir: &program,
        listing_url_file,
    };
    match refresh_and_list_old_sessions(&req) {
        Ok(old) if server_url_changed => {
            if old.is_empty() {
                out.push(format!("{MODE_ADVICE}.\n{REOPEN_BOARD}"));
            } else {
                let mut lines = vec![format!("{MODE_ADVICE}:")];
                lines.extend(old.into_iter().map(|name| format!("- {name}")));
                lines.push(REOPEN_BOARD.to_string());
                out.push(lines.join("\n"));
            }
        }
        Ok(old) if !old.is_empty() => {
            let mut lines = vec![SESSIONS_INTRO.to_string()];
            lines.extend(old.into_iter().map(|name| format!("- {name}")));
            lines.push(REOPEN_BOARD.to_string());
            out.push(lines.join("\n"));
        }
        Ok(_) => {
            if earlier {
                out.push(REOPEN_BOARD.to_string());
            }
        }
        Err(err) if server_url_changed => {
            out.push(format!(
                "Could not list the live sessions ({}). {MODE_ADVICE}.",
                err.message
            ));
            out.push(REOPEN_BOARD.to_string());
        }
        Err(err) => {
            out.push(format!(
                "Could not list the live sessions ({}): type /restart in each controller when its input box is empty; end each flight's omp and start the flight again with `airport start <id>`",
                err.message
            ));
            out.push(REOPEN_BOARD.to_string());
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SystemClock;
    use crate::install::tests::{FakeHerdr, Sandbox, default_build, stub_which};

    #[test]
    fn cli_refuses_local_and_formats_old_files_seam_and_errors() {
        let sb = Sandbox::new("herdr");
        let w = stub_which(None);
        let herdr = FakeHerdr::new(&sb.home);
        let env = sb.base_env();
        let io = CliIo {
            cwd: Some(&sb.root),
            user_home: Some(&sb.user_home),
            columns: None,
        };
        let run = |srv: Option<&Path>,
                   lister: &dyn Fn(
            &OldSessionsRequest<'_>,
        ) -> Result<Vec<String>, AirportError>| {
            run_install_with(
                &sb.home,
                srv,
                &sb.source,
                PathBuf::from("/opt/bun/bin/bun"),
                default_build(),
                &w,
                &env,
                &herdr,
                &SystemClock,
                io,
                lister,
            )
        };

        assert_eq!(
            parse_install_args(&[sb.home.to_string_lossy().into(), "--local".into()])
                .unwrap_err()
                .message,
            "airport install: --local is not supported: pass --server <path>"
        );
        let expected_url = sb.user_home.join(".local/state/airport-server/server.url");
        let out_sessions = run(Some(&sb.server_bin), &|req| {
            assert_eq!(req.herdr_home, sb.home.as_path());
            assert_eq!(req.state_folder, sb.state.as_path());
            assert_eq!(req.install_dir, sb.home.join("airport").as_path());
            assert_eq!(req.listing_url_file, Some(expected_url.as_path()));
            Ok(vec!["repo's controller (terminal t1)".into()])
        })
        .unwrap();
        assert!(out_sessions.iter().any(|l| {
            l.contains(SESSIONS_INTRO)
                && l.contains("- repo's controller (terminal t1)")
                && l.contains(REOPEN_BOARD)
        }));

        let out_err = run(None, &|_| Err(AirportError::new("server down"))).unwrap();
        assert!(
            out_err
                .iter()
                .any(|l| l.contains("Could not list the live sessions (server down)"))
        );
        assert_eq!(out_err.last().map(String::as_str), Some(REOPEN_BOARD));
    }

    #[test]
    fn server_to_server_url_change_prints_mode_advice_and_lists_against_previous_url() {
        let sb = Sandbox::new("herdr");
        let w = stub_which(None);
        let herdr = FakeHerdr::new(&sb.home);
        let io = CliIo {
            cwd: Some(&sb.root),
            user_home: Some(&sb.user_home),
            columns: None,
        };
        let run_with_srv_home = |srv_home: &Path,
                                 lister: &dyn Fn(
            &OldSessionsRequest<'_>,
        ) -> Result<Vec<String>, AirportError>| {
            let mut env = sb.base_env();
            env.insert(
                crate::http::SERVER_HOME_ENV.into(),
                srv_home.to_string_lossy().into(),
            );
            run_install_with(
                &sb.home,
                Some(&sb.server_bin),
                &sb.source,
                PathBuf::from("/opt/bun/bin/bun"),
                default_build(),
                &w,
                &env,
                &herdr,
                &SystemClock,
                io,
                lister,
            )
        };

        let srv_a = sb.root.join("srv-a");
        let srv_b = sb.root.join("srv-b");
        let srv_c = sb.root.join("srv-c");
        let srv_d = sb.root.join("srv-d");
        run_with_srv_home(&srv_a, &|_| Ok(Vec::new())).unwrap();

        // Changing server home with no live sessions prints MODE_ADVICE. + REOPEN_BOARD and passes srv-a's URL file.
        let out_empty = run_with_srv_home(&srv_b, &|req| {
            assert_eq!(
                req.listing_url_file,
                Some(srv_a.join("server.url").as_path())
            );
            Ok(Vec::new())
        })
        .unwrap();
        assert_eq!(
            out_empty.last().map(String::as_str),
            Some(format!("{MODE_ADVICE}.\n{REOPEN_BOARD}").as_str())
        );

        // With live sessions, prints MODE_ADVICE: + bullets + REOPEN_BOARD.
        let out_listed = run_with_srv_home(&srv_c, &|req| {
            assert_eq!(
                req.listing_url_file,
                Some(srv_b.join("server.url").as_path())
            );
            Ok(vec!["repo's controller (terminal t1)".into()])
        })
        .unwrap();
        assert_eq!(
            out_listed.last().map(String::as_str),
            Some(
                format!("{MODE_ADVICE}:\n- repo's controller (terminal t1)\n{REOPEN_BOARD}")
                    .as_str()
            )
        );

        // On listing error, prints Could not list ... MODE_ADVICE. + REOPEN_BOARD.
        let out_err = run_with_srv_home(&srv_d, &|_| Err(AirportError::new("down"))).unwrap();
        assert_eq!(
            out_err[out_err.len() - 2],
            format!("Could not list the live sessions (down). {MODE_ADVICE}.")
        );
        assert_eq!(out_err.last().map(String::as_str), Some(REOPEN_BOARD));
    }

    #[test]
    fn listing_url_file_is_none_when_installing_over_local_mode_wrapper() {
        let sb = Sandbox::new("herdr");
        let w = stub_which(None);
        let herdr = FakeHerdr::new(&sb.home);
        let program = sb.home.join("airport");
        std::fs::create_dir_all(&program).unwrap();
        std::fs::write(
            program.join("airport"),
            format!(
                "#!/bin/sh\nexport HERDR_APP_HOME='{}' AIRPORT_HOME='{}'\n",
                sb.home.display(),
                sb.state.display()
            ),
        )
        .unwrap();
        let env = sb.base_env();
        let io = CliIo {
            cwd: Some(&sb.root),
            user_home: Some(&sb.user_home),
            columns: None,
        };
        let out = run_install_with(
            &sb.home,
            Some(&sb.server_bin),
            &sb.source,
            PathBuf::from("/opt/bun/bin/bun"),
            default_build(),
            &w,
            &env,
            &herdr,
            &SystemClock,
            io,
            &|req| {
                assert_eq!(req.listing_url_file, None);
                Ok(Vec::new())
            },
        )
        .unwrap();
        assert_eq!(
            out.last().map(String::as_str),
            Some(format!("{MODE_ADVICE}.\n{REOPEN_BOARD}").as_str())
        );
    }

    #[test]
    fn refresh_and_list_old_sessions_handles_none_and_wires_herdr_home_url_file_and_role_refresh() {
        let sb = Sandbox::new("old-sessions");
        let install_dir = sb.home.join("airport");
        let tpl = install_dir.join(crate::tower::controller_command::CONTROLLER_TEMPLATE);
        std::fs::create_dir_all(tpl.parent().unwrap()).unwrap();
        std::fs::write(&tpl, "controller of {{label}}\n{{scope}}\n").unwrap();
        let state = sb.root.join("state");
        let tok = sb.root.join("human-token");
        std::fs::write(&tok, "secret").unwrap();
        let url_file = sb.root.join("server-url");
        let role = crate::tower::controller_command::SpacePaths::new(&state, "sp1")
            .unwrap()
            .role;

        struct CapRunner {
            role_opt: String,
            saw_herdr_home: std::sync::Mutex<Option<String>>,
        }
        impl CommandRunner for CapRunner {
            fn run(
                &self,
                _: &str,
                args: &[&str],
                opts: RunOptions<'_>,
            ) -> crate::run::CommandOutput {
                if let Some((_, v)) = opts.env.iter().find(|(k, _)| *k == "HERDR_APP_HOME") {
                    *self.saw_herdr_home.lock().unwrap() = Some((*v).to_string());
                }
                let stdout = if args[0] == "ls" {
                    r#"{"terminals":[{"address":"t1","state":"live","status":"idle"}]}"#.into()
                } else {
                    format!(r#"{{"argv":["omp","{}"]}}"#, self.role_opt)
                };
                crate::run::CommandOutput {
                    code: 0,
                    stdout,
                    stderr: String::new(),
                }
            }
        }

        let cap = CapRunner {
            role_opt: format!("--system-prompt-template={}", role.display()),
            saw_herdr_home: std::sync::Mutex::new(None),
        };
        let env_none = crate::test_env::env_of(&[]);
        let req_none = OldSessionsRequest {
            herdr_home: &sb.home,
            state_folder: &state,
            install_dir: &install_dir,
            listing_url_file: None,
        };
        assert!(
            refresh_and_list_old_sessions(&req_none, &env_none, &cap)
                .unwrap()
                .is_empty()
        );

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::fs::write(&url_file, format!("http://{addr}\n")).unwrap();
        let srv = std::thread::spawn(move || {
            use std::io::{Read, Write};
            let towers = r#"{"towers":[{"id":"sp1","place_key":"/r","place_path":"/r","repo_label":"alpha","controller_terminal_key":"controller:sp1","taken_from":null,"reports_enabled":false,"created_at":1000,"label":"alpha","folder":"/r","space_folder":"/r","repo":null,"controller":{"terminal":"t1","tab":"tb1","since":1000,"launched":1000}}]}"#;
            let flights = r#"{"flights":[]}"#;
            for body in [towers, flights] {
                let (mut s, _) = listener.accept().unwrap();
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf);
                let _ = write!(
                    s,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
            }
        });
        let env = crate::test_env::env_of(&[
            ("AIRPORT_SERVER_URL", "http://127.0.0.1:1"),
            ("AIRPORT_ADMIN_TOKEN_FILE", &tok.display().to_string()),
        ]);
        let req = OldSessionsRequest {
            herdr_home: &sb.home,
            state_folder: &state,
            install_dir: &install_dir,
            listing_url_file: Some(&url_file),
        };
        let named = refresh_and_list_old_sessions(&req, &env, &cap).unwrap();
        srv.join().unwrap();
        assert_eq!(named, vec!["alpha's controller (terminal t1)"]);
        assert_eq!(
            cap.saw_herdr_home.lock().unwrap().as_deref(),
            Some(sb.home.to_string_lossy().as_ref())
        );
        assert!(role.exists());
    }
}
