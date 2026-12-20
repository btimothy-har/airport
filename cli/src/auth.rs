//! Server-mode authentication and token-file lookup.

use crate::http::{
    ADMIN_TOKEN_FILE_ENV, BaseUrl, HttpClient, ServerConfig, TOKEN_FILE_ENV, trimmed_env,
};
use crate::server_agent::resolve_path;
use crate::{AirportError, Env};
use std::path::{Path, PathBuf};
use std::{fs, io};

/// Matches TS `Boolean(env.AIRPORT_FLIGHT)`: non-empty, untrimmed.
pub(crate) fn is_flight_env(env: &dyn Env) -> bool {
    env.get("AIRPORT_FLIGHT").is_some_and(|v| !v.is_empty())
}

pub(crate) fn is_local_space_id(space: &str) -> bool {
    (1..=80).contains(&space.len())
        && space
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Resolves the one canonical path for the person's bootstrap token file:
/// `AIRPORT_ADMIN_TOKEN_FILE`, else `$XDG_CONFIG_HOME/airport/human-token`, else
/// `<user_home>/.config/airport/human-token`.
pub fn default_human_token_path(
    env: &dyn Env,
    user_home: Option<&Path>,
    cwd: Option<&Path>,
) -> Result<PathBuf, AirportError> {
    let resolve = |raw: &str| {
        let p = Path::new(raw);
        if p.is_absolute() {
            p.to_path_buf()
        } else if let Some(base) = cwd {
            resolve_path(base, p)
        } else {
            let cur = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
            resolve_path(&cur, p)
        }
    };
    if let Some(explicit) = trimmed_env(env, ADMIN_TOKEN_FILE_ENV) {
        return Ok(resolve(&explicit));
    }
    if let Some(xdg) = trimmed_env(env, "XDG_CONFIG_HOME") {
        return Ok(resolve(&xdg).join("airport").join("human-token"));
    }
    Ok(user_home_with_override(env, user_home)?
        .join(".config")
        .join("airport")
        .join("human-token"))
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
        if is_flight_env(env) {
            let tok = self.token_file.clone().ok_or_else(|| {
                AirportError::new(format!(
                    "{TOKEN_FILE_ENV} is required for flight commands in server mode"
                ))
            })?;
            return Ok(Some(self.client(tok)));
        }
        Ok(self.token_file.clone().map(|tok| self.client(tok)))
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
    /// Sole intentional session caller: `flightplan resume|stop` (`run_flightplan_person`).
    pub fn person_token_client(&self, env: &dyn Env) -> Result<HttpClient, AirportError> {
        let file = self.resolve_host_token_file(env).ok_or_else(|| {
            AirportError::new(format!(
                "{ADMIN_TOKEN_FILE_ENV} or ~/.config/airport/human-token is required for host operations"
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

    pub fn controller_client(
        &self,
        env: &dyn Env,
        space: &str,
    ) -> Result<HttpClient, AirportError> {
        if let Some(client) = self.session_token_client(env)? {
            return Ok(client);
        }
        if !is_local_space_id(space) {
            return Err(AirportError::new(format!(
                "not a local workspace id: {space}"
            )));
        }
        let link = airport_home(env)?
            .join("spaces")
            .join(space)
            .join("controller.token");
        if link.exists() {
            return Ok(self.client(link));
        }
        let body = serde_json::json!({
            "role": "controller",
            "tower_id": space,
            "flight_id": null,
            "terminal_key": format!("controller:{space}"),
        });
        let minted: serde_json::Value = self
            .admin_client(env)?
            .post_json("/api/v1/tokens", &body, true)
            .map_err(|e| AirportError::new(e.message))?;
        let target = minted["token_file"]
            .as_str()
            .ok_or_else(|| AirportError::new("mint response missing token_file"))?;
        let target_path = Path::new(target);
        if !target_path.is_absolute() {
            return Err(AirportError::new(
                "server returned a non-absolute token_file path",
            ));
        }
        atomic_symlink(target_path, &link).map_err(|e| AirportError::new(e.to_string()))?;
        Ok(self.client(link))
    }
}

#[cfg(unix)]
pub(crate) fn user_home_dir() -> Option<PathBuf> {
    use std::ffi::CStr;
    use std::os::unix::ffi::OsStrExt;
    unsafe {
        let pw = libc::getpwuid(libc::geteuid());
        if pw.is_null() || (*pw).pw_dir.is_null() {
            return None;
        }
        let bytes = CStr::from_ptr((*pw).pw_dir).to_bytes();
        (!bytes.is_empty()).then(|| PathBuf::from(std::ffi::OsStr::from_bytes(bytes)))
    }
}

#[cfg(not(unix))]
pub(crate) fn user_home_dir() -> Option<PathBuf> {
    None
}

/// Looks up the user's home directory from `HOME` or the system passwd database.
pub(crate) fn user_home(env: &dyn Env) -> Result<PathBuf, AirportError> {
    env.get("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(user_home_dir)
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

/// Returns `SHELL` from `env`, falling back to `/bin/zsh` only when unset or empty.
pub(crate) fn user_shell(env: &dyn Env) -> String {
    env.get("SHELL")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/bin/zsh".to_string())
}

/// Mirrors `airportHome` in `core/store/store.ts`: untrimmed non-empty checks for
/// `AIRPORT_HOME`, `XDG_STATE_HOME`, and `HOME`, falling back to the user's home directory.
pub fn airport_home(env: &dyn Env) -> Result<PathBuf, AirportError> {
    if let Some(p) = env.get("AIRPORT_HOME").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(p));
    }
    if let Some(p) = env.get("XDG_STATE_HOME").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(p).join("airport"));
    }
    Ok(user_home(env)?.join(".local/state/airport"))
}

pub(crate) fn atomic_symlink(target: &Path, link_path: &Path) -> io::Result<()> {
    if let Some(parent) = link_path.parent() {
        let mut b = fs::DirBuilder::new();
        b.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
        b.create(parent)?;
    }
    let tmp = link_path.with_extension(format!("token.tmp.{}", std::process::id()));
    let _ = fs::remove_file(&tmp);
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, &tmp)?;
    fs::rename(&tmp, link_path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{SERVER_URL_ENV, SERVER_URL_FILE_ENV};
    use crate::test_env::env_of;
    fn pick(pairs: &[(&str, &str)], role: &str) -> PathBuf {
        let e = env_of(pairs);
        let c = ServerConfig::require_from_env(&e).unwrap();
        let client = match role {
            "admin" => c.admin_client(&e),
            "caller" => c.caller_client(&e, "sp1"),
            "person" => c.person_token_client(&e),
            _ => c.controller_client(&e, "sp1"),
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
        let [uf, old_hu, fl, ct, mi] =
            ["server-url", "human-token", "f", "c", "m"].map(|n| dir.join(n));
        let hu = dir.join("xdg/airport/human-token");
        for (p, v) in [
            (&hu, "human"),
            (&old_hu, "stale-server-home-human"),
            (&fl, "flight"),
            (&ct, "ctrl"),
            (&mi, "minted"),
        ] {
            fs::write(p, v).unwrap();
        }
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        fs::write(&uf, format!("http://{}", l.local_addr().unwrap())).unwrap();
        let ms = mi.to_str().unwrap().to_string();
        let srv = std::thread::spawn(move || {
            let mut captured = Vec::new();
            for reply_tok in [ms.as_str(), "relative/token"] {
                let (mut s, _) = l.accept().unwrap();
                let mut br = io::BufReader::new(s.try_clone().unwrap());
                let (mut head, mut cl) = (String::new(), 0usize);
                loop {
                    let mut line = String::new();
                    if io::BufRead::read_line(&mut br, &mut line).unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        cl = v.trim().parse().unwrap_or(0);
                    }
                    head.push_str(&line);
                }
                let mut body = vec![0u8; cl];
                io::Read::read_exact(&mut br, &mut body).unwrap();
                let b = format!(r#"{{"token_file":"{reply_tok}"}}"#);
                let r = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{b}", b.len());
                let _ = io::Write::write_all(&mut s, r.as_bytes());
                captured.push((head, String::from_utf8(body).unwrap()));
            }
            captured
        });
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
        assert_eq!(pick(&flt, "ctrl"), fl);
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
            cfg_flt.controller_client(&env_of(&flt_no_tok), "sp1"),
            cfg_flt.admin_client(&env_of(&flt_no_tok)),
        ] {
            assert_eq!(
                res.err().unwrap().message,
                "AIRPORT_TOKEN_FILE is required for flight commands in server mode"
            );
        }

        let sp = [
            (SERVER_URL_FILE_ENV, u),
            ("AIRPORT_SPACE", "sp1"),
            (TOKEN_FILE_ENV, s(&ct)),
            (ADMIN_TOKEN_FILE_ENV, s(&hu)),
        ];
        assert_eq!(
            (pick(&sp, "caller"), pick(&sp, "ctrl"), pick(&sp, "admin")),
            (ct.clone(), ct.clone(), ct.clone())
        );
        let wrong_sp = [
            (SERVER_URL_FILE_ENV, u),
            ("AIRPORT_SPACE", "sp2"),
            (TOKEN_FILE_ENV, s(&ct)),
            (ADMIN_TOKEN_FILE_ENV, s(&hu)),
            ("XDG_CONFIG_HOME", s(&xdg)),
        ];
        assert_eq!(
            (
                pick(&wrong_sp, "caller"),
                pick(&wrong_sp, "ctrl"),
                pick(&wrong_sp, "admin")
            ),
            (ct.clone(), ct.clone(), ct)
        );

        let bad = ServerConfig::require_from_env(&env_of(&base)).unwrap();
        for id in ["../x", "remote/sp1"] {
            let msg = bad
                .controller_client(&env_of(&base), id)
                .err()
                .unwrap()
                .message;
            assert!(msg.contains("not a local workspace id"));
        }

        let link = h.join("spaces/sp1/controller.token");
        assert_eq!(pick(&base, "ctrl"), link);
        assert_eq!(fs::read_link(&link).unwrap(), mi);

        // Second mint (for sp2) receives a relative token_file and must be refused.
        let rel_err = bad.controller_client(&env_of(&base), "sp2").err().unwrap();
        assert_eq!(
            rel_err.message,
            "server returned a non-absolute token_file path"
        );
        let captured = srv.join().unwrap();
        let (head, raw) = &captured[0];
        let lo = head.to_ascii_lowercase();
        assert!(lo.contains("\r\nauthorization: bearer human\r\n"));
        let body: serde_json::Value = serde_json::from_str(raw).unwrap();
        assert_eq!(
            body,
            serde_json::json!({"role":"controller","tower_id":"sp1","flight_id":null,"terminal_key":"controller:sp1"})
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
