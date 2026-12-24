//! Runtime paths, Herdr client factory, and per-tower locks shared by machine routes.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use airport_machine::host::{Env, user_home_from_env};
use airport_machine::launch::{LAUNCH_GAP_MS, LAUNCH_TURN_WAIT_MS, LaunchTurn};
use airport_machine::{HerdrClient, HerdrEndpoint};

use crate::store::StoreError;

pub struct MachineRuntime {
    pub server_home: PathBuf,
    pub server_url: String,
    pub airport_home: PathBuf,
    pub user_home: Option<PathBuf>,
    pub install_dir: PathBuf,
    pub herdr_socket: Option<PathBuf>,
    pub herdr_app_home: Option<PathBuf>,
    pub path_env: Option<String>,
    launch_turn: LaunchTurn,
    place_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    open_tower_lock: Arc<tokio::sync::Mutex<()>>,
    tower_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    settling_terminals: Arc<Mutex<HashMap<String, usize>>>,
}

pub struct SettlingGuard {
    terminal: String,
    settling: Arc<Mutex<HashMap<String, usize>>>,
}

impl Drop for SettlingGuard {
    fn drop(&mut self) {
        let mut guard = self
            .settling
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(count) = guard.get_mut(&self.terminal) {
            if *count <= 1 {
                guard.remove(&self.terminal);
            } else {
                *count -= 1;
            }
        }
    }
}

fn trimmed_var(env: &dyn Env, key: &str) -> Option<String> {
    env.get(key)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn resolve_airport_home(env: &dyn Env, server_home: &Path) -> PathBuf {
    if let Some(dir) = trimmed_var(env, "AIRPORT_HOME") {
        return PathBuf::from(dir);
    }
    if let Some(xdg) = trimmed_var(env, "XDG_STATE_HOME") {
        return PathBuf::from(xdg).join("airport");
    }
    if let Some(home) = user_home_from_env(env) {
        return home.join(".local/state/airport");
    }
    server_home.join("airport")
}

fn resolve_install_dir(env: &dyn Env, exe_path: Option<&Path>, server_home: &Path) -> PathBuf {
    if let Some(dir) = trimmed_var(env, "AIRPORT_INSTALL_DIR") {
        return PathBuf::from(dir);
    }
    if let Some(parent) = exe_path.and_then(Path::parent) {
        if parent.file_name().is_some_and(|n| n == "bin")
            && let Some(grandparent) = parent.parent()
        {
            return grandparent.to_path_buf();
        }
        return parent.to_path_buf();
    }
    server_home.to_path_buf()
}

impl MachineRuntime {
    pub fn from_env(
        env: &dyn Env,
        server_home: PathBuf,
        server_url: String,
        herdr_socket: Option<PathBuf>,
        exe_path: Option<&Path>,
    ) -> Self {
        let airport_home = resolve_airport_home(env, &server_home);
        let user_home = user_home_from_env(env);
        let install_dir = resolve_install_dir(env, exe_path, &server_home);
        let herdr_app_home = trimmed_var(env, "HERDR_APP_HOME").map(PathBuf::from);
        let path_env = trimmed_var(env, "PATH");
        let launch_gap = trimmed_var(env, "AIRPORT_LAUNCH_GAP_MS")
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&ms| ms <= LAUNCH_TURN_WAIT_MS as u64)
            .map(Duration::from_millis)
            .unwrap_or_else(|| Duration::from_millis(LAUNCH_GAP_MS as u64));
        Self {
            server_home,
            server_url: server_url.trim_end().to_string(),
            airport_home,
            user_home,
            install_dir,
            herdr_socket,
            herdr_app_home,
            path_env,
            launch_turn: LaunchTurn::new(launch_gap),
            place_locks: Mutex::new(HashMap::new()),
            open_tower_lock: Arc::new(tokio::sync::Mutex::new(())),
            tower_locks: Mutex::new(HashMap::new()),
            settling_terminals: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    #[cfg(test)]
    pub(crate) fn for_tests() -> Self {
        let base = std::env::temp_dir().join("airport-server-test-runtime");
        Self {
            server_home: base.clone(),
            server_url: "http://127.0.0.1:0".into(),
            airport_home: base.join("airport"),
            user_home: Some(base.clone()),
            install_dir: base,
            herdr_socket: None,
            herdr_app_home: None,
            path_env: None,
            launch_turn: LaunchTurn::default(),
            place_locks: Mutex::new(HashMap::new()),
            open_tower_lock: Arc::new(tokio::sync::Mutex::new(())),
            tower_locks: Mutex::new(HashMap::new()),
            settling_terminals: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn herdr_client(&self) -> Result<HerdrClient, StoreError> {
        let socket = self
            .herdr_socket
            .as_ref()
            .ok_or_else(|| StoreError::Internal("Herdr socket is not configured".into()))?;
        Ok(HerdrClient::new(HerdrEndpoint::from_socket(socket.clone())))
    }

    pub fn place_lock(&self, place_key: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut guard = self
            .place_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .entry(place_key.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    pub fn tower_lock(&self, tower_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut guard = self
            .tower_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .entry(tower_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    pub fn open_tower_lock(&self) -> Arc<tokio::sync::Mutex<()>> {
        Arc::clone(&self.open_tower_lock)
    }

    pub fn launch_turn(&self) -> &LaunchTurn {
        &self.launch_turn
    }

    #[cfg(test)]
    pub(crate) fn with_launch_gap(mut self, gap: Duration) -> Self {
        self.launch_turn = LaunchTurn::new(gap);
        self
    }

    pub fn subprocess_env(&self) -> Vec<(String, String)> {
        self.path_env
            .iter()
            .map(|p| ("PATH".into(), p.clone()))
            .collect()
    }

    pub fn hold_settling_terminal(&self, terminal: impl Into<String>) -> SettlingGuard {
        let terminal = terminal.into();
        let mut guard = self
            .settling_terminals
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard.entry(terminal.clone()).or_insert(0) += 1;
        SettlingGuard {
            terminal,
            settling: Arc::clone(&self.settling_terminals),
        }
    }

    pub fn is_settling_terminal(&self, terminal: &str) -> bool {
        self.settling_terminals
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .contains_key(terminal)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use airport_machine::env_of;

    #[test]
    fn from_env_honors_explicit_overrides_and_fallbacks() {
        let explicit = env_of(&[
            ("AIRPORT_HOME", " /state/ap "),
            ("XDG_STATE_HOME", "/xdg"),
            ("AIRPORT_INSTALL_DIR", "/opt/airport"),
            ("HERDR_APP_HOME", "/state/herdr"),
            ("PATH", "/opt/bin:/usr/bin"),
            ("AIRPORT_LAUNCH_GAP_MS", "250"),
        ]);
        let rt = MachineRuntime::from_env(
            &explicit,
            PathBuf::from("/state/srv"),
            "http://127.0.0.1:7777\n".into(),
            Some(PathBuf::from("/tmp/hc.sock")),
            Some(Path::new("/other/bin/airport-server")),
        );
        assert_eq!(rt.server_home, PathBuf::from("/state/srv"));
        assert_eq!(rt.server_url, "http://127.0.0.1:7777");
        assert_eq!(rt.airport_home, PathBuf::from("/state/ap"));
        assert_eq!(rt.install_dir, PathBuf::from("/opt/airport"));
        assert_eq!(rt.herdr_socket, Some(PathBuf::from("/tmp/hc.sock")));
        assert_eq!(rt.herdr_app_home, Some(PathBuf::from("/state/herdr")));
        assert_eq!(rt.path_env.as_deref(), Some("/opt/bin:/usr/bin"));
        assert_eq!(rt.launch_turn().gap(), Duration::from_millis(250));
        assert_eq!(
            rt.subprocess_env(),
            vec![("PATH".to_string(), "/opt/bin:/usr/bin".to_string())]
        );
        let client = rt.herdr_client().expect("socket configured");
        assert!(format!("{client:?}").contains("/tmp/hc.sock"));

        let fallback_env = env_of(&[
            ("HOME", "/u/me"),
            ("AIRPORT_HOME", "   "),
            ("HERDR_APP_HOME", "  "),
            ("PATH", ""),
        ]);
        let fb = MachineRuntime::from_env(
            &fallback_env,
            PathBuf::from("/u/me/srv"),
            "http://127.0.0.1:8888".into(),
            None,
            Some(Path::new("/u/me/.local/airport/bin/airport-server")),
        );
        assert_eq!(fb.airport_home, PathBuf::from("/u/me/.local/state/airport"));
        assert_eq!(fb.install_dir, PathBuf::from("/u/me/.local/airport"));
        assert_eq!(fb.herdr_app_home, None);
        assert_eq!(fb.path_env, None);
        assert_eq!(
            fb.launch_turn().gap(),
            Duration::from_millis(LAUNCH_GAP_MS as u64)
        );
        for bad in ["-1", "999999", "not-a-number"] {
            let bad_env = env_of(&[("AIRPORT_LAUNCH_GAP_MS", bad)]);
            let bad_rt = MachineRuntime::from_env(
                &bad_env,
                PathBuf::from("/srv"),
                "http://127.0.0.1:9999".into(),
                None,
                None,
            );
            assert_eq!(
                bad_rt.launch_turn().gap(),
                Duration::from_millis(LAUNCH_GAP_MS as u64),
                "bad AIRPORT_LAUNCH_GAP_MS={bad} should fall back to default"
            );
        }
        assert!(fb.subprocess_env().is_empty());
        let err = fb.herdr_client().unwrap_err();
        assert!(
            matches!(&err, StoreError::Internal(m) if m.contains("Herdr socket is not configured")),
            "unexpected error: {err:?}"
        );

        let xdg_env = env_of(&[("HOME", "/u/me"), ("XDG_STATE_HOME", "/xdg")]);
        let xdg = MachineRuntime::from_env(
            &xdg_env,
            PathBuf::from("/srv"),
            "http://127.0.0.1:9999".into(),
            None,
            Some(Path::new("/tmp/airport-server")),
        );
        assert_eq!(xdg.airport_home, PathBuf::from("/xdg/airport"));
        assert_eq!(xdg.install_dir, PathBuf::from("/tmp"));

        let blank_xdg = env_of(&[("HOME", "/u/me"), ("XDG_STATE_HOME", "  ")]);
        let blank = MachineRuntime::from_env(
            &blank_xdg,
            PathBuf::from("/srv"),
            "http://127.0.0.1:9999".into(),
            None,
            None,
        );
        assert_eq!(
            blank.airport_home,
            PathBuf::from("/u/me/.local/state/airport")
        );
        assert_eq!(blank.install_dir, PathBuf::from("/srv"));
    }

    #[test]
    fn tower_and_open_locks_reuse_per_key_and_isolate_across_towers() {
        let rt = MachineRuntime::for_tests();
        let a1 = rt.tower_lock("tw_a");
        let a2 = rt.tower_lock("tw_a");
        let b = rt.tower_lock("tw_b");
        assert!(Arc::ptr_eq(&a1, &a2));
        assert!(!Arc::ptr_eq(&a1, &b));
        assert!(Arc::ptr_eq(&rt.open_tower_lock(), &rt.open_tower_lock()));
    }

    #[test]
    fn settling_terminal_guard_is_refcounted_and_clears_on_drop() {
        let rt = MachineRuntime::for_tests();
        assert!(!rt.is_settling_terminal("t1"));
        let g1 = rt.hold_settling_terminal("t1");
        assert!(rt.is_settling_terminal("t1"));
        assert!(!rt.is_settling_terminal("t2"));
        let g2 = rt.hold_settling_terminal("t1");
        drop(g1);
        assert!(rt.is_settling_terminal("t1"));
        drop(g2);
        assert!(!rt.is_settling_terminal("t1"));
    }
}
