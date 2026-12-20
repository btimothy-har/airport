use crate::http::{ClientError, HttpClient, ServerConfig, Transport, encode_segment};
use crate::{AirportError, Clock, Env, auth, guards};
use airport_protocol::{
    PatchPlaceSettingsRequest, PlaceSettings, PlaceSettingsListResponse,
    ResolvePlaceSettingsResponse, Tower,
};
use std::fs;
use std::path::{Component, Path, PathBuf};

const PLACE_USAGE: &str = "place needs set | list | show | remove";
const SET_USAGE: &str = "place set [<folder>] [--worktree-folder <dir> | --clear-worktree-folder] [--extra-path <rel>]... [--clear-extra-paths] [--setup-command <cmd> | --clear-setup-command]";
pub const SERVER_OLDER_MESSAGE: &str = "the airport server is older than the installed airport: run `airport server-agent restart` in a plain terminal";

pub(crate) fn server_plain_place_text(dir: &Path) -> String {
    format!(
        "{} is plain omp, not an airport: it is not in a git repository with a main checkout. Put it in a git repository to make it one.",
        dir.display()
    )
}

#[derive(Debug, Default)]
struct ParsedSet {
    folder: Option<String>,
    worktree_folder: Option<Option<String>>,
    extra_paths: Option<Vec<String>>,
    setup_command: Option<Option<String>>,
}

fn format_place_fields(place: &PlaceSettings) -> Vec<String> {
    let mut lines = Vec::new();
    if let Some(wt) = &place.worktree_folder {
        lines.push(format!("  worktree folder: {wt}"));
    }
    if !place.extra_paths.is_empty() {
        lines.push(format!("  extra paths: {}", place.extra_paths.join(", ")));
    }
    if let Some(cmd) = &place.setup_command {
        lines.push(format!("  setup command: {cmd}"));
    }
    lines
}

fn parse_set_args(args: &[String]) -> Result<ParsedSet, AirportError> {
    let mut out = ParsedSet::default();
    let mut clear_extra = false;
    let mut changed = false;
    let mut i = 0;

    while i < args.len() {
        let arg = args[i].as_str();
        let take = |flag: &str, idx: usize| -> Result<String, AirportError> {
            args.get(idx + 1)
                .cloned()
                .ok_or_else(|| AirportError::new(format!("{flag} needs a value")))
        };
        match arg {
            "--worktree-folder" => {
                if matches!(out.worktree_folder, Some(None)) {
                    return Err(AirportError::new(
                        "cannot combine --worktree-folder and --clear-worktree-folder",
                    ));
                }
                out.worktree_folder = Some(Some(take(arg, i)?));
                i += 1;
                changed = true;
            }
            "--clear-worktree-folder" => {
                if matches!(out.worktree_folder, Some(Some(_))) {
                    return Err(AirportError::new(
                        "cannot combine --worktree-folder and --clear-worktree-folder",
                    ));
                }
                out.worktree_folder = Some(None);
                changed = true;
            }
            "--extra-path" => {
                if clear_extra {
                    return Err(AirportError::new(
                        "cannot combine --extra-path and --clear-extra-paths",
                    ));
                }
                let val = take(arg, i)?;
                i += 1;
                out.extra_paths.get_or_insert_with(Vec::new).push(val);
                changed = true;
            }
            "--clear-extra-paths" => {
                if out.extra_paths.is_some() {
                    return Err(AirportError::new(
                        "cannot combine --extra-path and --clear-extra-paths",
                    ));
                }
                clear_extra = true;
                changed = true;
            }
            "--setup-command" => {
                if matches!(out.setup_command, Some(None)) {
                    return Err(AirportError::new(
                        "cannot combine --setup-command and --clear-setup-command",
                    ));
                }
                out.setup_command = Some(Some(take(arg, i)?));
                i += 1;
                changed = true;
            }
            "--clear-setup-command" => {
                if matches!(out.setup_command, Some(Some(_))) {
                    return Err(AirportError::new(
                        "cannot combine --setup-command and --clear-setup-command",
                    ));
                }
                out.setup_command = Some(None);
                changed = true;
            }
            s if s.starts_with('-') => {
                return Err(AirportError::new(format!(
                    "unknown option for place set: {s}"
                )));
            }
            s if out.folder.is_none() => out.folder = Some(s.to_string()),
            _ => return Err(AirportError::new(SET_USAGE)),
        }
        i += 1;
    }

    if !changed {
        return Err(AirportError::new(SET_USAGE));
    }
    if clear_extra {
        out.extra_paths = Some(Vec::new());
    }
    Ok(out)
}

pub(crate) fn lexical_abs(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from("/")
    } else {
        out
    }
}

pub fn repo_path(
    given: &str,
    cwd: Option<&Path>,
    user_home: Option<&Path>,
) -> Result<PathBuf, AirportError> {
    let joined = if given == "~" {
        user_home
            .ok_or_else(|| AirportError::new("cannot locate user home directory"))?
            .to_path_buf()
    } else if let Some(rest) = given.strip_prefix("~/") {
        user_home
            .ok_or_else(|| AirportError::new("cannot locate user home directory"))?
            .join(rest)
    } else if Path::new(given).is_absolute() {
        PathBuf::from(given)
    } else {
        cwd.ok_or_else(|| AirportError::new("cannot read the current folder"))?
            .join(given)
    };
    Ok(lexical_abs(&joined))
}

pub fn folder_place_key(dir: &Path) -> String {
    let resolved = fs::canonicalize(dir).unwrap_or_else(|_| lexical_abs(dir));
    resolved.to_string_lossy().into_owned()
}

pub(crate) fn is_server_older(err: &ClientError) -> bool {
    (err.status == 404 && err.code != "not_found") || err.status == 405
}

pub fn map_place_error(err: ClientError) -> AirportError {
    if is_server_older(&err) {
        AirportError::new(SERVER_OLDER_MESSAGE)
    } else {
        AirportError::new(err.message)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OlderServer {
    Error,
    Ignore,
}

pub(crate) fn resolve_place<T: Transport, C: Clock>(
    client: &HttpClient<T, C>,
    folder: &str,
    older_server: OlderServer,
) -> Result<Option<PlaceSettings>, AirportError> {
    let path = format!("/api/v1/places/resolve?folder={}", encode_segment(folder));
    match client.request_json::<ResolvePlaceSettingsResponse>("GET", &path, true) {
        Ok(res) => Ok(res.place),
        Err(err) => match older_server {
            OlderServer::Error => Err(map_place_error(err)),
            OlderServer::Ignore if is_server_older(&err) => Ok(None),
            OlderServer::Ignore => Err(AirportError::new(err.message)),
        },
    }
}

pub(crate) fn resolve_show_client(
    cfg: &ServerConfig,
    env: &dyn Env,
    space: Option<&str>,
) -> Result<HttpClient, AirportError> {
    if env.get("AIRPORT_ROLE").as_deref() == Some(guards::CONTROLLER_ROLE)
        && let Some(sp) = space
    {
        return cfg.controller_client(env, sp);
    }
    if cfg.resolve_host_token_file(env).is_some() {
        return cfg.admin_client(env);
    }
    if let Some(sp) = space {
        return cfg.controller_client(env, sp);
    }
    cfg.admin_client(env)
}

pub fn run_place(
    args: &[String],
    env: &dyn Env,
    cwd: Option<&Path>,
    user_home: Option<&Path>,
) -> Result<Vec<String>, AirportError> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(AirportError::new(PLACE_USAGE));
    };
    match sub.as_str() {
        "set" | "remove" | "list" => guards::refuse_as_agent(
            env,
            &format!(
                "airport place {sub} runs in a terminal of yours, not in a controller's or flight's session"
            ),
        )?,
        "show" => {
            let is_flight =
                auth::is_flight_env(env) || env.get("AIRPORT_ROLE").as_deref() == Some("flight");
            if is_flight {
                return Err(AirportError::new(
                    "airport place show runs in a terminal of yours or a controller's session, not in a flight's session",
                ));
            }
        }
        _ => return Err(AirportError::new(PLACE_USAGE)),
    }

    let require_server = || -> Result<ServerConfig, AirportError> {
        if ServerConfig::from_env(env).is_none() {
            return Err(AirportError::new(
                "place settings are only available in server mode",
            ));
        }
        ServerConfig::require_from_env(env)
    };

    match sub.as_str() {
        "list" => {
            if !rest.is_empty() {
                return Err(AirportError::new("place list takes no arguments"));
            }
            let cfg = require_server()?;
            let client = cfg.admin_client(env)?;
            let res: PlaceSettingsListResponse = client
                .request_json("GET", "/api/v1/places", true)
                .map_err(map_place_error)?;
            if res.places.is_empty() {
                return Ok(vec!["No place settings configured.".into()]);
            }
            let mut lines = Vec::new();
            for p in &res.places {
                lines.push(p.folder.clone());
                lines.extend(format_place_fields(p));
            }
            Ok(lines)
        }
        "show" => {
            if rest.len() > 1 {
                return Err(AirportError::new("place show takes at most one folder"));
            }
            let cfg = require_server()?;
            let space = env.get("AIRPORT_SPACE").filter(|v| !v.is_empty());
            let client = resolve_show_client(&cfg, env, space.as_deref())?;
            let folder = if rest.is_empty()
                && env.get("AIRPORT_ROLE").as_deref() == Some(guards::CONTROLLER_ROLE)
                && let Some(sp) = space.as_deref()
            {
                let path = format!("/api/v1/towers/{}", encode_segment(sp));
                match client.request_json::<Tower>("GET", &path, true) {
                    Ok(t) => t.place_key,
                    Err(e) if e.status == 404 => folder_place_key(&repo_path(".", cwd, user_home)?),
                    Err(e) => return Err(AirportError::new(e.message)),
                }
            } else {
                let target = rest.first().map(String::as_str).unwrap_or(".");
                folder_place_key(&repo_path(target, cwd, user_home)?)
            };
            let Some(matched) = resolve_place(&client, &folder, OlderServer::Error)? else {
                return Ok(vec![format!("No place settings apply to {folder}.")]);
            };
            let header = if matched.folder == folder {
                format!("Place settings for {folder}:")
            } else {
                format!("Place settings for {folder} (from {}):", matched.folder)
            };
            let mut lines = vec![header];
            lines.extend(format_place_fields(&matched));
            Ok(lines)
        }
        "remove" => {
            if rest.len() > 1 {
                return Err(AirportError::new("place remove takes at most one folder"));
            }
            let cfg = require_server()?;
            let target = rest.first().map(String::as_str).unwrap_or(".");
            let folder = folder_place_key(&repo_path(target, cwd, user_home)?);
            let client = cfg.admin_client(env)?;
            let path = format!("/api/v1/places?folder={}", encode_segment(&folder));
            let _: () = client
                .request_json("DELETE", &path, true)
                .map_err(map_place_error)?;
            Ok(vec![format!("Removed place settings for {folder}.")])
        }
        "set" => {
            let parsed = parse_set_args(rest)?;
            let cfg = require_server()?;
            let folder = folder_place_key(&repo_path(
                parsed.folder.as_deref().unwrap_or("."),
                cwd,
                user_home,
            )?);
            let (worktree_folder, clear_worktree_folder) = match parsed.worktree_folder {
                Some(Some(raw)) => (
                    Some(folder_place_key(&repo_path(&raw, cwd, user_home)?)),
                    None,
                ),
                Some(None) => (None, Some(true)),
                None => (None, None),
            };
            let (setup_command, clear_setup_command) = match parsed.setup_command {
                Some(Some(cmd)) => (Some(cmd), None),
                Some(None) => (None, Some(true)),
                None => (None, None),
            };
            let req = PatchPlaceSettingsRequest {
                folder,
                worktree_folder,
                clear_worktree_folder,
                extra_paths: parsed.extra_paths,
                setup_command,
                clear_setup_command,
            };
            let client = cfg.admin_client(env)?;
            let saved: PlaceSettings = client
                .patch_json("/api/v1/places", &req, true)
                .map_err(map_place_error)?;
            let mut lines = vec![format!("Saved place settings for {}:", saved.folder)];
            lines.extend(format_place_fields(&saved));
            if !Path::new(&saved.folder).exists() {
                lines.push(format!(
                    "Warning: place folder {} does not exist yet.",
                    saved.folder
                ));
            }
            if let Some(wt) = &saved.worktree_folder
                && !Path::new(wt).exists()
            {
                lines.push(format!("Warning: worktree folder {wt} does not exist yet."));
            }
            Ok(lines)
        }
        _ => Err(AirportError::new(PLACE_USAGE)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_env::env_of;

    fn ss(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn parse_set_args_handles_flags_clears_and_refusals() {
        let parsed = parse_set_args(&ss(&[
            "/repos/a",
            "--worktree-folder",
            "../wt",
            "--extra-path",
            "tools/meta",
            "--extra-path",
            "docs/shared",
            "--setup-command",
            "bin/setup",
        ]))
        .unwrap();
        assert_eq!(parsed.folder.as_deref(), Some("/repos/a"));
        assert_eq!(parsed.worktree_folder, Some(Some("../wt".into())));
        assert_eq!(
            parsed.extra_paths,
            Some(vec!["tools/meta".into(), "docs/shared".into()])
        );
        assert_eq!(parsed.setup_command, Some(Some("bin/setup".into())));

        let cleared = parse_set_args(&ss(&[
            "--clear-worktree-folder",
            "--clear-extra-paths",
            "--clear-setup-command",
        ]))
        .unwrap();
        assert_eq!(cleared.worktree_folder, Some(None));
        assert_eq!(cleared.extra_paths, Some(vec![]));
        assert_eq!(cleared.setup_command, Some(None));

        for args in [
            ss(&[]),
            ss(&["/repos/a"]),
            ss(&["a", "b", "--setup-command", "x"]),
        ] {
            assert!(parse_set_args(&args).is_err(), "args={args:?}");
        }
        for (args, expected) in [
            (
                ss(&["--worktree-folder"]),
                "--worktree-folder needs a value",
            ),
            (
                ss(&["--worktree-folder", "a", "--clear-worktree-folder"]),
                "cannot combine --worktree-folder and --clear-worktree-folder",
            ),
            (
                ss(&["--extra-path", "a", "--clear-extra-paths"]),
                "cannot combine --extra-path and --clear-extra-paths",
            ),
            (
                ss(&["--setup-command", "a", "--clear-setup-command"]),
                "cannot combine --setup-command and --clear-setup-command",
            ),
            (ss(&["--bogus"]), "unknown option for place set: --bogus"),
        ] {
            assert_eq!(
                parse_set_args(&args).unwrap_err().message,
                expected,
                "args={args:?}"
            );
        }
    }
    #[test]
    fn repo_path_expands_tilde_normalizes_segments_and_refuses_missing_cwd_or_home() {
        let cwd = Some(Path::new("/repos/alpha/sub"));
        let home = Some(Path::new("/users/demo"));
        assert_eq!(
            repo_path("~", cwd, home).unwrap(),
            PathBuf::from("/users/demo")
        );
        assert_eq!(
            repo_path("~/work/../wt", cwd, home).unwrap(),
            PathBuf::from("/users/demo/wt")
        );
        assert_eq!(
            repo_path("../beta", cwd, home).unwrap(),
            PathBuf::from("/repos/alpha/beta")
        );
        assert_eq!(
            repo_path("/abs/path", None, None).unwrap(),
            PathBuf::from("/abs/path")
        );
        assert_eq!(
            repo_path(".", None, home).unwrap_err().message,
            "cannot read the current folder"
        );
        assert_eq!(
            repo_path("~/repo", cwd, None).unwrap_err().message,
            "cannot locate user home directory"
        );
    }

    #[test]
    fn maps_older_server_404_and_checks_args_before_server_mode() {
        assert_eq!(
            map_place_error(ClientError::new(404, "http_error", "Not Found")).message,
            SERVER_OLDER_MESSAGE
        );
        assert_eq!(
            map_place_error(ClientError::new(405, "http_error", "Method Not Allowed")).message,
            SERVER_OLDER_MESSAGE
        );
        assert_eq!(
            map_place_error(ClientError::new(404, "not_found", "no place settings")).message,
            "no place settings"
        );
        assert_eq!(
            run_place(
                &ss(&["list"]),
                &env_of(&[]),
                Some(Path::new("/tmp")),
                Some(Path::new("/tmp"))
            )
            .unwrap_err()
            .message,
            "place settings are only available in server mode"
        );
        assert_eq!(
            run_place(
                &ss(&["set", "--bogus"]),
                &env_of(&[]),
                Some(Path::new("/tmp")),
                Some(Path::new("/tmp"))
            )
            .unwrap_err()
            .message,
            "unknown option for place set: --bogus"
        );
    }
}
