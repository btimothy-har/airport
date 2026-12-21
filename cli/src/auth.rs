//! Server-mode authentication and token-file lookup.

use crate::AirportError;
use crate::http::{
    ADMIN_TOKEN_FILE_ENV, BaseUrl, HttpClient, ServerConfig, TOKEN_FILE_ENV, trimmed_env,
};
use crate::server_agent::resolve_path;
use airport_machine::Env;
use std::path::{Path, PathBuf};

/// Matches TS `Boolean(env.AIRPORT_FLIGHT)`: non-empty, untrimmed.
pub(crate) fn is_flight_env(env: &dyn Env) -> bool {
    env.get("AIRPORT_FLIGHT").is_some_and(|v| !v.is_empty())
}

/// True when any airport session marker is present in `env`.
pub(crate) fn is_session_env(env: &dyn Env) -> bool {
    is_flight_env(env)
        || ["AIRPORT_ROLE", "AIRPORT_SPACE", "OMPCODE"]
            .iter()
            .any(|k| trimmed_env(env, k).is_some())
}

/// Resolves the canonical `human-token` path through the shared protocol resolver.
pub fn resolve_human_token(
    env: &dyn Env,
    user_home: Option<&Path>,
    cwd: Option<&Path>,
    server_home: Option<&Path>,
) -> Result<airport_protocol::token_path::HumanTokenResolution, AirportError> {
    let admin = env.get(ADMIN_TOKEN_FILE_ENV);
    let xdg = env.get("XDG_CONFIG_HOME");
    let home = user_home_with_override(env, user_home).ok();
    let resolved_cwd = cwd
        .map(Path::to_path_buf)
        .or_else(|| std::env::current_dir().ok());
    let res = airport_protocol::token_path::resolve_human_token_path(
        admin.as_deref(),
        xdg.as_deref(),
        home.as_deref(),
        resolved_cwd.as_deref(),
        server_home,
    )
    .map_err(AirportError::new)?;
    let path = match resolved_cwd.as_deref() {
        Some(base) => resolve_path(base, &res.path),
        None => res.path,
    };
    Ok(airport_protocol::token_path::HumanTokenResolution {
        path,
        is_explicit_override: res.is_explicit_override,
    })
}

/// Resolves the one canonical path for the person's bootstrap token file:
/// `AIRPORT_ADMIN_TOKEN_FILE`, else `$XDG_CONFIG_HOME/airport/human-token`, else
/// `<user_home>/.config/airport/human-token`.
pub fn default_human_token_path(
    env: &dyn Env,
    user_home: Option<&Path>,
    cwd: Option<&Path>,
) -> Result<PathBuf, AirportError> {
    Ok(resolve_human_token(env, user_home, cwd, None)?.path)
}

impl ServerConfig {
    pub fn require_from_env(env: &dyn Env) -> Result<Self, AirportError> {
        Self::from_env(env).ok_or_else(|| AirportError::new("server URL is not configured"))
    }

    pub fn base_url(&self) -> BaseUrl {
        match &self.url {
            Some(u) => BaseUrl::Static(u.clone()),
            None => BaseUrl::File(self.url_file.clone().expect("url or url_file")),
        }
    }

    fn client(&self, token_file: PathBuf) -> HttpClient {
        HttpClient::new(self.base_url(), Some(token_file))
    }

    fn session_token_client(&self, env: &dyn Env) -> Result<Option<HttpClient>, AirportError> {
        if let Some(tok) = &self.token_file {
            return Ok(Some(self.client(tok.clone())));
        }
        if is_flight_env(env) {
            return Err(AirportError::new(format!(
                "{TOKEN_FILE_ENV} is required for flight commands"
            )));
        }
        if is_session_env(env) {
            return Err(AirportError::new(format!(
                "{TOKEN_FILE_ENV} is required inside an airport session"
            )));
        }
        Ok(None)
    }

    pub fn resolve_host_token_file(&self, env: &dyn Env) -> Option<PathBuf> {
        if let Some(f) = &self.admin_token_file {
            return Some(f.clone());
        }
        default_human_token_path(env, None, None)
            .ok()
            .filter(|p| p.exists())
    }

    /// Resolves the person's host token regardless of `AIRPORT_TOKEN_FILE`.
    fn person_token_client(&self, env: &dyn Env) -> Result<HttpClient, AirportError> {
        let file = self.resolve_host_token_file(env).ok_or_else(|| {
            let resolved = default_human_token_path(env, None, None)
                .map(|p| p.display().to_string())
                .unwrap_or_else(|_| "~/.config/airport/human-token".to_string());
            AirportError::new(format!(
                "{ADMIN_TOKEN_FILE_ENV} or {resolved} is required for host operations"
            ))
        })?;
        Ok(self.client(file))
    }

    pub fn admin_client(&self, env: &dyn Env) -> Result<HttpClient, AirportError> {
        if let Some(client) = self.session_token_client(env)? {
            return Ok(client);
        }
        self.person_token_client(env)
    }

    pub fn caller_client(&self, env: &dyn Env, _space: &str) -> Result<HttpClient, AirportError> {
        if let Some(client) = self.session_token_client(env)? {
            return Ok(client);
        }
        self.person_token_client(env)
    }
}

/// Looks up the user's home directory from `HOME` or the system passwd database.
pub(crate) fn user_home(env: &dyn Env) -> Result<PathBuf, AirportError> {
    airport_machine::user_home_from_env(env)
        .ok_or_else(|| AirportError::new("cannot locate user home directory"))
}

/// Returns `home` when provided, otherwise looks up the user's home directory from `env`.
pub(crate) fn user_home_with_override(
    env: &dyn Env,
    home: Option<&Path>,
) -> Result<PathBuf, AirportError> {
    match home {
        Some(dir) => Ok(dir.to_path_buf()),
        None => user_home(env),
    }
}

/// Resolves the airport state folder from untrimmed non-empty `AIRPORT_HOME`,
/// `XDG_STATE_HOME` (`<xdg>/airport`), or `HOME` (else the passwd entry)
/// (`<home>/.local/state/airport`).
pub fn airport_home(env: &dyn Env) -> Result<PathBuf, AirportError> {
    if let Some(p) = env.get("AIRPORT_HOME").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(p));
    }
    if let Some(p) = env.get("XDG_STATE_HOME").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(p).join("airport"));
    }
    Ok(user_home(env)?.join(".local/state/airport"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{SERVER_URL_ENV, SERVER_URL_FILE_ENV};
    use airport_machine::env_of;
    use std::fs;
    fn pick(pairs: &[(&str, &str)], role: &str) -> PathBuf {
        let e = env_of(pairs);
        let c = ServerConfig::require_from_env(&e).unwrap();
        let client = match role {
            "admin" => c.admin_client(&e),
            "caller" => c.caller_client(&e, "sp1"),
            _ => c.person_token_client(&e),
        };
        client.unwrap().token_file().unwrap().to_path_buf()
    }
    #[test]
    fn resolves_admin_caller_and_controller_tokens_including_mint_and_reuse() {
        let req_err = |p| {
            ServerConfig::require_from_env(&env_of(p))
                .unwrap_err()
                .message
        };
        assert_eq!(req_err(&[]), "server URL is not configured");
        assert!(
            ServerConfig::require_from_env(&env_of(&[(SERVER_URL_ENV, "http://127.0.0.1:9")]))
                .is_ok()
        );
        // Untrimmed whitespace counts as flight set.
        assert!(is_flight_env(&env_of(&[("AIRPORT_FLIGHT", " ")])));
        assert!(!is_flight_env(&env_of(&[("AIRPORT_FLIGHT", "")])));

        let dir = std::env::temp_dir().join(format!("airport-auth-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("xdg/airport")).unwrap();
        let [uf, old_hu, fl, ct] = ["server-url", "human-token", "f", "c"].map(|n| dir.join(n));
        let hu = dir.join("xdg/airport/human-token");
        for (p, v) in [
            (&hu, "human"),
            (&old_hu, "stale-server-home-human"),
            (&fl, "flight"),
            (&ct, "ctrl"),
        ] {
            fs::write(p, v).unwrap();
        }
        fs::write(&uf, "http://127.0.0.1:9").unwrap();
        fn s(p: &Path) -> &str {
            p.to_str().unwrap()
        }
        let (u, h, xdg) = (s(&uf), dir.join("home"), dir.join("xdg"));
        let adm = [
            (SERVER_URL_ENV, "http://127.0.0.1:9"),
            (ADMIN_TOKEN_FILE_ENV, s(&hu)),
        ];
        assert_eq!(pick(&adm, "admin"), hu);
        // Plain terminal resolves XDG_CONFIG_HOME/airport/human-token and never reads <server-home>/human-token.
        let base = [
            (SERVER_URL_FILE_ENV, u),
            ("AIRPORT_HOME", s(&h)),
            ("XDG_CONFIG_HOME", s(&xdg)),
        ];
        assert_eq!(
            (pick(&base, "admin"), pick(&base, "caller")),
            (hu.clone(), hu.clone())
        );
        let empty_xdg = dir.join("empty-xdg");
        let no_xdg_file = [
            (SERVER_URL_FILE_ENV, u),
            ("AIRPORT_HOME", s(&h)),
            ("XDG_CONFIG_HOME", s(&empty_xdg)),
        ];
        let cfg_missing = ServerConfig::require_from_env(&env_of(&no_xdg_file)).unwrap();
        assert!(
            cfg_missing
                .resolve_host_token_file(&env_of(&no_xdg_file))
                .is_none()
        );
        assert!(cfg_missing.admin_client(&env_of(&no_xdg_file)).is_err());
        let person_err = cfg_missing
            .person_token_client(&env_of(&no_xdg_file))
            .err()
            .unwrap();
        let expected_path = empty_xdg.join("airport/human-token").display().to_string();
        assert!(
            person_err.message.contains(&expected_path),
            "expected resolved path {expected_path} in {:?}",
            person_err.message
        );
        assert!(
            !person_err.message.contains("~/.config/airport/human-token"),
            "unexpected hardcoded path in {:?}",
            person_err.message
        );

        // Session with AIRPORT_TOKEN_FILE set uses only that token across caller/controller/admin,
        // even when AIRPORT_SPACE is unset or mismatched and ADMIN_TOKEN_FILE / XDG_CONFIG_HOME exist.
        let flt = [
            (SERVER_URL_FILE_ENV, u),
            ("AIRPORT_FLIGHT", "owl-1"),
            ("AIRPORT_SPACE", "sp1"),
            (TOKEN_FILE_ENV, s(&fl)),
            (ADMIN_TOKEN_FILE_ENV, s(&hu)),
            ("XDG_CONFIG_HOME", s(&xdg)),
            ("AIRPORT_HOME", s(&h)),
        ];
        assert_eq!(pick(&flt, "caller"), fl);
        assert_eq!(pick(&flt, "admin"), fl);
        assert_eq!(pick(&flt, "person"), hu);

        // Flight without AIRPORT_TOKEN_FILE fails closed and never falls back to human-token.
        let flt_no_tok = [
            (SERVER_URL_FILE_ENV, u),
            ("AIRPORT_FLIGHT", "owl-1"),
            (ADMIN_TOKEN_FILE_ENV, s(&hu)),
            ("XDG_CONFIG_HOME", s(&xdg)),
        ];
        let cfg_flt = ServerConfig::require_from_env(&env_of(&flt_no_tok)).unwrap();
        for res in [
            cfg_flt.caller_client(&env_of(&flt_no_tok), "sp1"),
            cfg_flt.admin_client(&env_of(&flt_no_tok)),
        ] {
            assert_eq!(
                res.err().unwrap().message,
                "AIRPORT_TOKEN_FILE is required for flight commands"
            );
        }

        let sp = [
            (SERVER_URL_FILE_ENV, u),
            ("AIRPORT_SPACE", "sp1"),
            (TOKEN_FILE_ENV, s(&ct)),
            (ADMIN_TOKEN_FILE_ENV, s(&hu)),
        ];
        assert_eq!(
            (pick(&sp, "caller"), pick(&sp, "admin")),
            (ct.clone(), ct.clone())
        );
        let wrong_sp = [
            (SERVER_URL_FILE_ENV, u),
            ("AIRPORT_SPACE", "sp2"),
            (TOKEN_FILE_ENV, s(&ct)),
            (ADMIN_TOKEN_FILE_ENV, s(&hu)),
            ("XDG_CONFIG_HOME", s(&xdg)),
        ];
        assert_eq!(
            (pick(&wrong_sp, "caller"), pick(&wrong_sp, "admin")),
            (ct.clone(), ct)
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
