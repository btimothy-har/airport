//! Server-mode authentication and token-file lookup, matching `program/server-store.ts`.

use crate::http::{
    ADMIN_TOKEN_FILE_ENV, BaseUrl, HttpClient, SERVER_HOME_ENV, SERVER_URL_ENV,
    SERVER_URL_FILE_ENV, ServerConfig, TOKEN_FILE_ENV, trimmed_env,
};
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

impl ServerConfig {
    pub fn require_from_env(env: &dyn Env) -> Result<Self, AirportError> {
        let cfg =
            Self::from_env(env).ok_or_else(|| AirportError::new("server URL is not configured"))?;
        if cfg.url_file.is_none()
            && cfg.admin_token_file.is_none()
            && trimmed_env(env, SERVER_HOME_ENV).is_none()
            && !is_flight_env(env)
        {
            return Err(AirportError::new(format!(
                "{SERVER_URL_ENV} requires {SERVER_URL_FILE_ENV} or {SERVER_HOME_ENV} so the host token can be found"
            )));
        }
        Ok(cfg)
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

    pub fn resolve_host_token_file(&self, env: &dyn Env) -> Option<PathBuf> {
        let check = |p: PathBuf| p.exists().then_some(p);
        if let Some(f) = &self.admin_token_file {
            return Some(f.clone());
        }
        if let Some(p) = self.url_file.as_deref().and_then(Path::parent)
            && let Some(f) = check(p.join("human-token"))
        {
            return Some(f);
        }
        trimmed_env(env, SERVER_HOME_ENV).and_then(|h| check(Path::new(&h).join("human-token")))
    }

    pub fn admin_client(&self, env: &dyn Env) -> Result<HttpClient, AirportError> {
        let file = self.resolve_host_token_file(env).ok_or_else(|| {
            AirportError::new(format!(
                "{ADMIN_TOKEN_FILE_ENV} or human-token under the server home is required for host operations"
            ))
        })?;
        Ok(self.client(file))
    }

    pub fn caller_client(&self, env: &dyn Env, space: &str) -> Result<HttpClient, AirportError> {
        if is_flight_env(env) {
            let tok = self.token_file.clone().ok_or_else(|| {
                AirportError::new(format!(
                    "{TOKEN_FILE_ENV} is required for flight commands in server mode"
                ))
            })?;
            return Ok(self.client(tok));
        }
        if let Some(tok) = &self.token_file
            && env.get("AIRPORT_SPACE").as_deref() == Some(space)
        {
            return Ok(self.client(tok.clone()));
        }
        if let Some(file) = self.resolve_host_token_file(env) {
            return Ok(self.client(file));
        }
        self.token_file
            .clone()
            .map(|t| self.client(t))
            .ok_or_else(|| {
                AirportError::new(format!(
                    "{TOKEN_FILE_ENV} or {ADMIN_TOKEN_FILE_ENV} is required in server mode"
                ))
            })
    }

    /// Selects the client for listing towers: host token first; otherwise `caller_client` for a
    /// space, or the configured token / `admin_client` without one.
    pub(crate) fn tower_list_client(
        &self,
        env: &dyn Env,
        space: Option<&str>,
    ) -> Result<HttpClient, AirportError> {
        if let Some(file) = self.resolve_host_token_file(env) {
            return Ok(self.client(file));
        }
        match space {
            Some(space) => self.caller_client(env, space),
            None => match &self.token_file {
                Some(tok) => Ok(self.client(tok.clone())),
                None => self.admin_client(env),
            },
        }
    }

    pub fn controller_client(
        &self,
        env: &dyn Env,
        space: &str,
    ) -> Result<HttpClient, AirportError> {
        if let Some(tok) = &self.token_file
            && !is_flight_env(env)
            && env.get("AIRPORT_SPACE").as_deref() == Some(space)
        {
            return Ok(self.client(tok.clone()));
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
    use crate::test_env::env_of;
    fn pick(pairs: &[(&str, &str)], role: &str) -> PathBuf {
        let e = env_of(pairs);
        let c = ServerConfig::require_from_env(&e).unwrap();
        let client = match role {
            "admin" => c.admin_client(&e),
            "caller" => c.caller_client(&e, "sp1"),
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
        assert!(req_err(&[(SERVER_URL_ENV, "http://127.0.0.1:9")]).contains(SERVER_URL_FILE_ENV));
        // Untrimmed whitespace counts as flight set, matching TS Boolean(env.AIRPORT_FLIGHT).
        assert!(is_flight_env(&env_of(&[("AIRPORT_FLIGHT", " ")])));
        assert!(!is_flight_env(&env_of(&[("AIRPORT_FLIGHT", "")])));
        // airport_home keeps untrimmed env values and falls back to user home when HOME is unset.
        assert_eq!(
            airport_home(&env_of(&[("AIRPORT_HOME", " /tmp/a ")])).unwrap(),
            PathBuf::from(" /tmp/a ")
        );
        assert!(airport_home(&env_of(&[])).unwrap().is_absolute());

        let dir = std::env::temp_dir().join(format!("airport-auth-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let [uf, hu, fl, ct, mi] =
            ["server-url", "human-token", "f", "c", "m"].map(|n| dir.join(n));
        for (p, v) in [
            (&hu, "human"),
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
        let (u, h) = (s(&uf), dir.join("home"));
        let adm = [
            (SERVER_URL_ENV, "http://127.0.0.1:9"),
            (ADMIN_TOKEN_FILE_ENV, s(&hu)),
        ];
        assert_eq!(pick(&adm, "admin"), hu);
        let base = [(SERVER_URL_FILE_ENV, u), ("AIRPORT_HOME", s(&h))];
        assert_eq!(
            (pick(&base, "admin"), pick(&base, "caller")),
            (hu.clone(), hu.clone())
        );
        let flt = [
            (SERVER_URL_FILE_ENV, u),
            ("AIRPORT_FLIGHT", "owl-1"),
            ("AIRPORT_SPACE", "sp1"),
            (TOKEN_FILE_ENV, s(&fl)),
            ("AIRPORT_HOME", s(&h)),
        ];
        assert_eq!(pick(&flt, "caller"), fl);
        let sp = [
            (SERVER_URL_FILE_ENV, u),
            ("AIRPORT_SPACE", "sp1"),
            (TOKEN_FILE_ENV, s(&ct)),
        ];
        assert_eq!((pick(&sp, "caller"), pick(&sp, "ctrl")), (ct.clone(), ct));
        let wrong_sp = [
            (SERVER_URL_FILE_ENV, u),
            ("AIRPORT_SPACE", "sp2"),
            (TOKEN_FILE_ENV, s(&fl)),
        ];
        assert_eq!(pick(&wrong_sp, "caller"), hu);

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
        assert_eq!(pick(&flt, "ctrl"), link);

        // Second mint (for sp2) receives a relative token_file and must be refused.
        let rel_err = bad.controller_client(&env_of(&base), "sp2").err().unwrap();
        assert_eq!(
            rel_err.message,
            "server returned a non-absolute token_file path"
        );

        let captured = srv.join().unwrap();
        let (head, raw) = &captured[0];
        let lo = head.to_ascii_lowercase();
        assert!(head.starts_with("POST /api/v1/tokens HTTP/1.1\r\n"));
        assert!(lo.contains("\r\ncontent-type: application/json\r\n"));
        assert!(lo.contains("\r\nauthorization: bearer human\r\n"));
        let body: serde_json::Value = serde_json::from_str(raw).unwrap();
        assert_eq!(
            body,
            serde_json::json!({"role":"controller","tower_id":"sp1","flight_id":null,"terminal_key":"controller:sp1"})
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
