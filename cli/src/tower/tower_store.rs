//! Concrete HTTP client for tower lifecycle, claims, and take-up.

use crate::auth::{airport_home, atomic_symlink, is_local_space_id};
use crate::flight_state::tower_label;
use crate::http::{
    BaseUrl, HttpClient, RetryPolicy, SERVER_URL_ENV, SERVER_URL_FILE_ENV, ServerConfig,
    TOKEN_FILE_ENV, Transport, UreqTransport, encode_segment, trimmed_env,
};
use crate::tower::folder_claim::{FolderClaimError, claim_folder};
use crate::tower::take_up::{server_place_key, tower_folder, tower_space_folder};
use crate::{AirportError, Clock, Env, SystemClock};
use airport_protocol::{
    ControllerRecord, CreateTowerRequest, FlightListResponse, FlightRecord, MintTokenRequest,
    MintTokenResponse, TakeUpControllerRequest, TakeUpScratchpadRequest, TokenRole, Tower,
    TowerListResponse, UpdateTowerRequest,
};
use std::path::{Path, PathBuf};

/// Concrete HTTP client for server-mode tower operations, generic over `Transport` and `Clock`
/// so unit tests inject a fake `Transport` without any extra trait layer.
pub struct TowerClient<T = UreqTransport, C = SystemClock> {
    admin: HttpClient<T, C>,
    home: PathBuf,
    launch_env: Vec<(String, String)>,
    caller_token: Option<PathBuf>,
    caller_controller: Option<(String, PathBuf)>,
}

fn caller_controller_from_env(env: &dyn Env) -> Option<(String, PathBuf)> {
    if crate::auth::is_flight_env(env) {
        return None;
    }
    let space = trimmed_env(env, "AIRPORT_SPACE")?;
    let tok = trimmed_env(env, crate::http::TOKEN_FILE_ENV)?;
    Some((space, PathBuf::from(tok)))
}

impl TowerClient<UreqTransport, SystemClock> {
    pub fn from_config(cfg: &ServerConfig, env: &dyn Env) -> Result<Self, AirportError> {
        Self::build(cfg, env, cfg.admin_client(env)?)
    }

    pub fn from_config_or_caller(cfg: &ServerConfig, env: &dyn Env) -> Result<Self, AirportError> {
        Self::build(cfg, env, cfg.caller_client(env, "")?)
    }

    fn build(
        cfg: &ServerConfig,
        env: &dyn Env,
        admin: HttpClient<UreqTransport, SystemClock>,
    ) -> Result<Self, AirportError> {
        let home = airport_home(env)?;
        let mut launch_env = Vec::new();
        if let Some(url_file) = &cfg.url_file {
            launch_env.push((SERVER_URL_FILE_ENV.into(), url_file.display().to_string()));
        } else if let Some(url) = &cfg.url {
            launch_env.push((SERVER_URL_ENV.into(), url.clone()));
        }
        Ok(Self {
            admin,
            home,
            launch_env,
            caller_token: trimmed_env(env, TOKEN_FILE_ENV).map(PathBuf::from),
            caller_controller: caller_controller_from_env(env),
        })
    }
}
impl<T: Transport + Clone, C: Clock + Clone> TowerClient<T, C> {
    pub fn with_parts(
        transport: T,
        clock: C,
        base_url: BaseUrl,
        admin_token: Option<PathBuf>,
        home: PathBuf,
        retry: RetryPolicy,
    ) -> Self {
        Self {
            admin: HttpClient::with_parts(transport, clock, base_url, admin_token, retry),
            home,
            launch_env: Vec::new(),
            caller_token: None,
            caller_controller: None,
        }
    }

    pub fn with_caller_controller(mut self, space: String, token_file: PathBuf) -> Self {
        self.caller_controller = Some((space, token_file));
        self
    }
    pub fn admin_client(&self) -> &HttpClient<T, C> {
        &self.admin
    }

    pub fn home(&self) -> &Path {
        &self.home
    }

    pub fn load_tower(&self, space: &str) -> Result<Option<Tower>, FolderClaimError> {
        let path = format!("/api/v1/towers/{}", encode_segment(space));
        match self.admin.request_json::<Tower>("GET", &path, true) {
            Ok(t) => Ok(Some(t)),
            Err(e) if e.status == 404 => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn list_towers(&self) -> Result<Vec<Tower>, FolderClaimError> {
        let resp: TowerListResponse = self.admin.request_json("GET", "/api/v1/towers", true)?;
        Ok(resp.towers)
    }

    pub fn ensure_tower_exists(&self, base: &Tower) -> Result<(), FolderClaimError> {
        let place_key = server_place_key(base);
        let req = CreateTowerRequest {
            id: base.id.clone(),
            place_key: place_key.clone(),
            place_path: base.place_path.clone(),
            repo_label: Some(tower_label(base).unwrap_or(&base.place_path).to_string()),
            controller_terminal_key: Some(format!("controller:{}", base.id)),
        };
        match self
            .admin
            .post_json::<_, Tower>("/api/v1/towers", &req, true)
        {
            Ok(_) => Ok(()),
            Err(e) if e.status == 409 => {
                let path = format!("/api/v1/towers/{}", encode_segment(&base.id));
                let existing: Tower = self.admin.request_json("GET", &path, true)?;
                if existing.place_key != place_key {
                    return Err(FolderClaimError::other(format!(
                        "tower {} already exists for folder {}, not {place_key}",
                        base.id, existing.place_key
                    )));
                }
                Ok(())
            }
            Err(e) => Err(e.into()),
        }
    }

    pub fn ensure_controller_token(&self, space: &str) -> Result<PathBuf, FolderClaimError> {
        if let Some(tok) = &self.caller_token {
            return Ok(tok.clone());
        }
        if !is_local_space_id(space) {
            return Err(FolderClaimError::other(format!(
                "not a local workspace id: {space}"
            )));
        }
        let link = self
            .home
            .join("spaces")
            .join(space)
            .join("controller.token");
        if link.exists() {
            return Ok(link);
        }
        let req = MintTokenRequest {
            role: TokenRole::Controller,
            tower_id: Some(space.to_string()),
            flight_id: None,
            terminal_key: Some(format!("controller:{space}")),
        };
        let minted: MintTokenResponse = self.admin.post_json("/api/v1/tokens", &req, true)?;
        let target = Path::new(&minted.token_file);
        if !target.is_absolute() {
            return Err(FolderClaimError::other(
                "server returned a non-absolute token_file path",
            ));
        }
        atomic_symlink(target, &link).map_err(|e| FolderClaimError::other(e.to_string()))?;
        Ok(link)
    }

    pub fn server_env_for_launch(&self, token_file: &Path) -> Vec<(String, String)> {
        let mut out = self.launch_env.clone();
        out.push((TOKEN_FILE_ENV.into(), token_file.display().to_string()));
        out
    }

    pub fn save_controller(
        &self,
        space: &str,
        base: &Tower,
        controller: &ControllerRecord,
    ) -> Result<(), FolderClaimError> {
        self.ensure_tower_exists(base)?;
        let path = format!("/api/v1/towers/{}", encode_segment(space));
        let req = UpdateTowerRequest {
            label: Some(tower_label(base).unwrap_or(&base.place_path).to_string()),
            folder: Some(tower_folder(base).to_string()),
            space_folder: Some(tower_space_folder(base).to_string()),
            repo: base.repo.clone(),
            controller: Some(controller.clone()),
            reports_enabled: None,
        };
        let _: Tower = self.admin.patch_json(&path, &req, true)?;
        Ok(())
    }

    pub fn claim_folder(&self, space: &str) -> Result<(), FolderClaimError> {
        let token_file = self.ensure_controller_token(space)?;
        claim_folder(&self.admin.with_token_file(token_file), space)?;
        Ok(())
    }

    pub fn take_up_tower(&self, to_space: &str, from_space: &str) -> Result<(), FolderClaimError> {
        let ctrl = self
            .admin
            .with_token_file(self.ensure_controller_token(to_space)?);
        let seg = encode_segment(to_space);
        let _: () = ctrl.post_json(
            &format!("/api/v1/towers/{seg}/controller/take-up"),
            &TakeUpControllerRequest {
                from_tower_id: from_space.to_string(),
            },
            true,
        )?;
        let _: serde_json::Value = ctrl.post_json(
            &format!("/api/v1/towers/{seg}/scratchpad/take-up"),
            &TakeUpScratchpadRequest {
                from_tower_id: from_space.to_string(),
            },
            true,
        )?;
        Ok(())
    }

    pub fn list_flights(&self, space: &str) -> Result<Vec<FlightRecord>, FolderClaimError> {
        let path = format!("/api/v1/towers/{}/flights", encode_segment(space));
        let resp: FlightListResponse = self.admin.request_json("GET", &path, true)?;
        Ok(resp.flights)
    }

    pub fn list_flights_if_present(
        &self,
        space: &str,
    ) -> Result<Option<Vec<FlightRecord>>, FolderClaimError> {
        let path = format!("/api/v1/towers/{}/flights", encode_segment(space));
        match self
            .admin
            .request_json::<FlightListResponse>("GET", &path, true)
        {
            Ok(resp) => Ok(Some(resp.flights)),
            Err(err) if err.status == 404 => Ok(None),
            Err(err) => Err(err.into()),
        }
    }

    pub fn start_news(&self, space: &str) -> Result<(), FolderClaimError> {
        let token_file = if let Some(tok) = &self.caller_token {
            tok.clone()
        } else {
            match &self.caller_controller {
                Some((sp, tok)) if sp == space => tok.clone(),
                _ => {
                    let link =
                        crate::tower::controller_command::SpacePaths::new(&self.home, space)?
                            .dir
                            .join("controller.token");
                    if !link.exists() {
                        return Err(FolderClaimError::other(format!(
                            "no controller token for tower {space}"
                        )));
                    }
                    link
                }
            }
        };
        let ctrl = self.admin.with_token_file(token_file);
        let path = format!("/api/v1/towers/{}/controller", encode_segment(space));
        let _: serde_json::Value =
            ctrl.patch_json(&path, &serde_json::json!({ "start_news": true }), true)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{SERVER_HOME_ENV, SERVER_URL_ENV};
    use crate::test_env::env_of;
    use std::{fs, io};

    #[test]
    fn session_token_locks_start_news_ensure_controller_token_and_omits_server_home_from_launch_env()
     {
        let dir = std::env::temp_dir().join(format!("airport-tower-store-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let home = dir.join("home");
        let other_dir = home.join("spaces/other");
        fs::create_dir_all(&other_dir).unwrap();
        let other_tok = other_dir.join("controller.token");
        fs::write(&other_tok, "other-ctrl-secret").unwrap();
        let session_tok = dir.join("session.token");
        fs::write(&session_tok, "session-secret").unwrap();

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let srv = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut br = io::BufReader::new(s.try_clone().unwrap());
            let mut head = String::new();
            loop {
                let mut line = String::new();
                if io::BufRead::read_line(&mut br, &mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
                head.push_str(&line);
            }
            let body = "{}";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            let _ = io::Write::write_all(&mut s, resp.as_bytes());
            head
        });

        let env = env_of(&[
            (SERVER_URL_ENV, &url),
            (SERVER_HOME_ENV, dir.to_str().unwrap()),
            ("AIRPORT_HOME", home.to_str().unwrap()),
            ("AIRPORT_SPACE", "sp1"),
            (TOKEN_FILE_ENV, session_tok.to_str().unwrap()),
        ]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        let store = TowerClient::from_config_or_caller(&cfg, &env).unwrap();

        let launch_env = store.server_env_for_launch(&session_tok);
        assert!(
            !launch_env.iter().any(|(k, _)| k == SERVER_HOME_ENV),
            "launch_env must not forward {SERVER_HOME_ENV}: {launch_env:?}"
        );
        assert_eq!(store.ensure_controller_token("other").unwrap(), session_tok);
        store.start_news("other").unwrap();
        let head = srv.join().unwrap().to_ascii_lowercase();
        assert!(
            head.contains("\r\nauthorization: bearer session-secret\r\n"),
            "expected session-secret bearer header, got: {head:?}"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
