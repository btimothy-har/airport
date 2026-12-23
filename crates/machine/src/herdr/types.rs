use std::collections::BTreeMap;
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;

const MIN_RECONNECT_DELAY: Duration = Duration::from_millis(10);
const MIN_TIMEOUT: Duration = Duration::from_millis(10);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HerdrEndpoint {
    socket_path: PathBuf,
}

impl HerdrEndpoint {
    pub fn from_socket(path: impl Into<PathBuf>) -> Self {
        Self {
            socket_path: path.into(),
        }
    }

    /// Resolves the Herdr core socket path from the process environment:
    /// `HC_SOCKET` if non-empty, else `XDG_RUNTIME_DIR`, `XDG_STATE_HOME`, or `HOME`
    /// with `HC_SESSION` (defaulting to `"default"`).
    pub fn from_env() -> Result<Self, HerdrError> {
        let var = |k| std::env::var(k).ok();
        let (sock, s, rt, st, h) = (
            var("HC_SOCKET"),
            var("HC_SESSION"),
            var("XDG_RUNTIME_DIR"),
            var("XDG_STATE_HOME"),
            var("HOME"),
        );
        Self::resolve_from_vars(
            sock.as_deref(),
            s.as_deref(),
            rt.as_deref(),
            st.as_deref(),
            h.as_deref(),
        )
    }

    pub fn resolve_from_vars(
        socket: Option<&str>,
        session: Option<&str>,
        xdg_runtime_dir: Option<&str>,
        xdg_state_home: Option<&str>,
        home: Option<&str>,
    ) -> Result<Self, HerdrError> {
        fn non_empty(v: Option<&str>) -> Option<&str> {
            v.filter(|s| !s.is_empty())
        }
        if let Some(sock) = non_empty(socket) {
            return Ok(Self::from_socket(sock));
        }
        let session = non_empty(session).unwrap_or("default");
        let sock = format!("{session}.sock");
        if let Some(dir) = non_empty(xdg_runtime_dir) {
            return Ok(Self::from_socket(
                Path::new(dir).join("herdr-core").join(sock),
            ));
        }
        if let Some(dir) = non_empty(xdg_state_home) {
            return Ok(Self::from_socket(
                Path::new(dir).join("herdr-core").join(session).join(sock),
            ));
        }
        if let Some(dir) = non_empty(home) {
            return Ok(Self::from_socket(
                Path::new(dir)
                    .join(".local/state/herdr-core")
                    .join(session)
                    .join(sock),
            ));
        }
        Err(HerdrError::MissingSocketPath)
    }

    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }
}

/// Bounded exponential backoff policy for [`HerdrClient::subscribe`].
///
/// The first connect attempt runs immediately. `initial_delay` is clamped to `max_delay`,
/// delays are floored at 10 ms so a zero policy cannot spin, `multiplier` 0 is treated as 1,
/// and backoff resets only after a snapshot arrives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconnectPolicy {
    pub initial_delay: Duration,
    pub max_delay: Duration,
    pub multiplier: u32,
}

impl Default for ReconnectPolicy {
    fn default() -> Self {
        Self {
            initial_delay: Duration::from_millis(100),
            max_delay: Duration::from_secs(5),
            multiplier: 2,
        }
    }
}

impl ReconnectPolicy {
    pub(crate) fn initial(&self) -> Duration {
        self.initial_delay
            .min(self.max_delay)
            .max(MIN_RECONNECT_DELAY)
    }

    pub(crate) fn next(&self, current: Duration) -> Duration {
        current
            .saturating_mul(self.multiplier.max(1))
            .min(self.max_delay)
            .max(MIN_RECONNECT_DELAY)
    }
}

/// Time limits for Herdr core RPC calls and event-feed silence (floored at 10 ms).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Timeouts {
    /// Bound on connect + `hello` + request for one-shot RPCs and `events.subscribe`; `wait_terminal` adds it to its wait timeout.
    pub request: Duration,
    /// Bound on silence on an established event feed before treating it as lost.
    /// Herdr core sends `heartbeat` every 15 s, so the default is 45 s (three intervals).
    pub feed_idle: Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        Self {
            request: Duration::from_secs(5),
            feed_idle: Duration::from_secs(45),
        }
    }
}

impl Timeouts {
    pub(crate) fn effective_request(&self) -> Duration {
        self.request.max(MIN_TIMEOUT)
    }

    pub(crate) fn effective_feed_idle(&self) -> Duration {
        self.feed_idle.max(MIN_TIMEOUT)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct CoreInfo {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TerminalState {
    Live,
    Finished,
    Other(String),
}

impl TerminalState {
    pub(crate) fn from_wire(raw: String) -> Self {
        match raw.as_str() {
            "live" => Self::Live,
            "finished" => Self::Finished,
            _ => Self::Other(raw),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StatusState {
    Idle,
    Working,
    Done,
    Blocked,
    Error,
    Other(String),
}

impl StatusState {
    pub(crate) fn from_wire(raw: String) -> Self {
        match raw.as_str() {
            "idle" => Self::Idle,
            "working" => Self::Working,
            "done" => Self::Done,
            "blocked" => Self::Blocked,
            "error" => Self::Error,
            _ => Self::Other(raw),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalStatus {
    pub app: Option<String>,
    pub state: StatusState,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Foreground {
    pub pid: Option<i32>,
    pub name: String,
    pub argv: Vec<String>,
    pub cwd: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FinishReason {
    Exited,
    Killed,
    ServerStop,
    HostShutdown,
    Signaled,
    HolderLost,
    StoppedByRestart,
    SpawnPending,
    Other(String),
}

impl FinishReason {
    pub(crate) fn from_wire(raw: String) -> Self {
        match raw.as_str() {
            "exited" => Self::Exited,
            "killed" => Self::Killed,
            "server_stop" => Self::ServerStop,
            "host_shutdown" => Self::HostShutdown,
            "signaled" => Self::Signaled,
            "holder_lost" => Self::HolderLost,
            "stopped_by_restart" => Self::StoppedByRestart,
            "spawn_pending" => Self::SpawnPending,
            _ => Self::Other(raw),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalEnd {
    pub reason: Option<FinishReason>,
    pub exit_code: Option<i32>,
    pub signal: Option<i32>,
    pub finished_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Terminal {
    pub address: String,
    pub name: Option<String>,
    pub state: TerminalState,
    pub labels: BTreeMap<String, String>,
    pub parent: Option<String>,
    pub foreground: Option<Foreground>,
    pub status: Option<TerminalStatus>,
    pub status_present: bool,
    pub status_ms: Option<u64>,
    pub pid: Option<u32>,
    pub argv: Vec<String>,
    pub cwd: String,
    pub keep: bool,
    pub end: Option<TerminalEnd>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub core: CoreInfo,
    pub seq: u64,
    pub terminals: Vec<Terminal>,
}

/// Typed events emitted by [`EventStream::next`].
///
/// `Connected` is emitted once on the first connection; `Disconnected` is emitted once when an
/// established stream drops before reconnecting; every subsequent reconnect emits `Reconnected`;
/// `Missed` replaces the full picture when the subscriber fell behind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamEvent {
    Connected(Snapshot),
    Disconnected,
    Reconnected(Snapshot),
    Missed(Snapshot),
    TerminalStarted(Terminal),
    TerminalEnded {
        terminal: String,
        end: TerminalEnd,
    },
    TerminalLost {
        terminal: String,
        end: TerminalEnd,
    },
    TerminalRemoved {
        terminal: String,
    },
    TerminalRestarted(Terminal),
    ForegroundChanged {
        terminal: String,
        foreground: Foreground,
    },
    StatusChanged {
        terminal: String,
        status: Option<TerminalStatus>,
        status_ms: Option<u64>,
    },
    LabelsChanged {
        terminal: String,
        labels: BTreeMap<String, String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RpcErrorKind {
    NotFound,
    InvalidParams,
    UnsupportedGeneration,
    MachineUnknown,
    Unavailable,
    NameTaken,
    SpawnFailed,
    Live,
    Finished,
    Other(String),
}

impl RpcErrorKind {
    pub(crate) fn from_wire(raw: Option<String>) -> Self {
        match raw.as_deref() {
            Some("not_found") => Self::NotFound,
            Some("invalid_params") => Self::InvalidParams,
            Some("unsupported_generation") => Self::UnsupportedGeneration,
            Some("machine_unknown") => Self::MachineUnknown,
            Some("unavailable") => Self::Unavailable,
            Some("name_taken") => Self::NameTaken,
            Some("spawn_failed") => Self::SpawnFailed,
            Some("live") => Self::Live,
            Some("finished") => Self::Finished,
            Some(other) => Self::Other(other.to_owned()),
            None => Self::Other(String::new()),
        }
    }
}

#[derive(Debug)]
pub enum HerdrError {
    MissingSocketPath,
    InvalidInput(String),
    Connect { path: PathBuf, source: io::Error },
    Io(io::Error),
    Protocol(String),
    Rpc { kind: RpcErrorKind, message: String },
}

impl fmt::Display for HerdrError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingSocketPath => {
                write!(
                    f,
                    "cannot determine Herdr core socket path from environment"
                )
            }
            Self::InvalidInput(m) => write!(f, "invalid input: {m}"),
            Self::Connect { path, source } => {
                write!(f, "failed to connect to {}: {source}", path.display())
            }
            Self::Io(e) => write!(f, "Herdr core I/O error: {e}"),
            Self::Protocol(m) => write!(f, "Herdr core protocol error: {m}"),
            Self::Rpc { kind, message } => write!(f, "Herdr core RPC error ({kind:?}): {message}"),
        }
    }
}

impl std::error::Error for HerdrError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Connect { source, .. } => Some(source),
            Self::Io(e) => Some(e),
            _ => None,
        }
    }
}
