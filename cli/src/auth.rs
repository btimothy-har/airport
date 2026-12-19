//! Server-mode authentication and token-file lookup, matching `program/server-store.ts`.

use crate::http::{
    ADMIN_TOKEN_FILE_ENV, BaseUrl, HttpClient, SERVER_HOME_ENV, SERVER_URL_ENV,
    SERVER_URL_FILE_ENV, ServerConfig, TOKEN_FILE_ENV,
};
use crate::{AirportError, Env};
use std::path::{Path, PathBuf};
use std::{fs, io};

fn env_str(env: &dyn Env, key: &str) -> Option<String> {
    env.get(key)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

impl ServerConfig {
    pub fn require_from_env(env: &dyn Env) -> Result<Self, AirportError> {
        let cfg =
            Self::from_env(env).ok_or_else(|| AirportError::new("server URL is not configured"))?;
        if cfg.url_file.is_none()
            && cfg.admin_token_file.is_none()
            && env_str(env, SERVER_HOME_ENV).is_none()
            && env_str(env, "AIRPORT_FLIGHT").is_none()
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
        let sibling = |p: &Path| p.join("human-token");
        self.admin_token_file
            .clone()
            .or_else(|| {
                self.url_file
                    .as_deref()
                    .and_then(Path::parent)
                    .map(sibling)
                    .filter(|p| p.exists())
            })
            .or_else(|| {
                env_str(env, SERVER_HOME_ENV)
                    .map(|h| sibling(Path::new(&h)))
                    .filter(|p| p.exists())
            })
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
        if env_str(env, "AIRPORT_FLIGHT").is_some() {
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
        if self.resolve_host_token_file(env).is_some() {
            return self.admin_client(env);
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

    pub fn controller_client(
        &self,
        env: &dyn Env,
        space: &str,
    ) -> Result<HttpClient, AirportError> {
        if let Some(tok) = &self.token_file
            && env_str(env, "AIRPORT_FLIGHT").is_none()
            && env.get("AIRPORT_SPACE").as_deref() == Some(space)
        {
            return Ok(self.client(tok.clone()));
        }
        let link = airport_home(env)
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
        atomic_symlink(Path::new(target), &link).map_err(|e| AirportError::new(e.to_string()))?;
        Ok(self.client(link))
    }
}

pub fn airport_home(env: &dyn Env) -> PathBuf {
    env_str(env, "AIRPORT_HOME")
        .map(PathBuf::from)
        .or_else(|| env_str(env, "XDG_STATE_HOME").map(|p| PathBuf::from(p).join("airport")))
        .unwrap_or_else(|| {
            PathBuf::from(env_str(env, "HOME").unwrap_or_default()).join(".local/state/airport")
        })
}

fn atomic_symlink(target: &Path, link_path: &Path) -> io::Result<()> {
    if let Some(parent) = link_path.parent() {
        fs::create_dir_all(parent)?;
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
    use std::net::TcpListener;

    fn tok(c: Result<HttpClient, AirportError>) -> PathBuf {
        c.unwrap().token_file().unwrap().to_path_buf()
    }

    #[test]
    fn resolves_admin_caller_and_controller_tokens_including_mint_and_reuse() {
        assert_eq!(
            ServerConfig::require_from_env(&env_of(&[]))
                .unwrap_err()
                .message,
            "server URL is not configured"
        );
        let e = ServerConfig::require_from_env(&env_of(&[(SERVER_URL_ENV, "http://127.0.0.1:9")]))
            .unwrap_err();
        assert!(e.message.contains(SERVER_URL_FILE_ENV));

        let dir = std::env::temp_dir().join(format!("airport-auth-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let [uf, hu, fl, ct, mi] =
            ["server-url", "human-token", "f", "c", "m"].map(|n| dir.join(n));
        for p in [&hu, &fl, &ct, &mi] {
            fs::write(p, "t").unwrap();
        }
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        fs::write(&uf, format!("http://{}", l.local_addr().unwrap())).unwrap();
        let ms = mi.to_str().unwrap().to_string();
        let srv = std::thread::spawn(move || {
            if let Ok((mut s, _)) = l.accept() {
                let _ = io::Read::read(&mut s, &mut [0u8; 1024]);
                let b = format!(r#"{{"token_file":"{ms}"}}"#);
                let _ = io::Write::write_all(
                    &mut s,
                    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{b}", b.len()).as_bytes(),
                );
            }
        });

        let (u, home) = (uf.to_str().unwrap(), dir.join("home"));
        let env = env_of(&[
            (SERVER_URL_FILE_ENV, u),
            ("AIRPORT_HOME", home.to_str().unwrap()),
        ]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        assert_eq!(tok(cfg.admin_client(&env)), hu);
        assert_eq!(tok(cfg.caller_client(&env, "sp1")), hu);

        let fe = env_of(&[
            (SERVER_URL_FILE_ENV, u),
            ("AIRPORT_FLIGHT", "owl-1"),
            (TOKEN_FILE_ENV, fl.to_str().unwrap()),
        ]);
        let fc = ServerConfig::require_from_env(&fe).unwrap();
        assert_eq!(tok(fc.caller_client(&fe, "sp1")), fl);

        let se = env_of(&[
            (SERVER_URL_FILE_ENV, u),
            ("AIRPORT_SPACE", "sp1"),
            (TOKEN_FILE_ENV, ct.to_str().unwrap()),
        ]);
        let sc = ServerConfig::require_from_env(&se).unwrap();
        assert_eq!(tok(sc.caller_client(&se, "sp1")), ct);
        assert_eq!(tok(sc.controller_client(&se, "sp1")), ct);

        let link = home.join("spaces/sp1/controller.token");
        assert_eq!(tok(cfg.controller_client(&env, "sp1")), link);
        assert_eq!(fs::read_link(&link).unwrap(), mi);
        assert_eq!(tok(cfg.controller_client(&env, "sp1")), link);
        let _ = (srv.join(), fs::remove_dir_all(&dir));
    }
}
