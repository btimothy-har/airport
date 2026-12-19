pub mod cli;
pub mod extras;
pub mod guards;
pub mod http;
pub mod run;
pub mod server_agent;
pub mod text;
pub mod ticket_format;
pub mod version;

use std::io::{self, Write};
use std::process::ExitCode;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AirportError {
    pub message: String,
}

impl AirportError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

pub trait Env {
    fn get(&self, key: &str) -> Option<String>;
}

pub struct ProcessEnv;

impl Env for ProcessEnv {
    fn get(&self, key: &str) -> Option<String> {
        std::env::var(key).ok()
    }
}

/// Minimal clock seam so HTTP retries can be unit-tested deterministically.
pub trait Clock {
    fn now(&self) -> Instant;
    fn sleep(&self, duration: Duration);
}

impl<C: Clock + ?Sized> Clock for &C {
    fn now(&self) -> Instant {
        (*self).now()
    }

    fn sleep(&self, duration: Duration) {
        (*self).sleep(duration);
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> Instant {
        Instant::now()
    }

    fn sleep(&self, duration: Duration) {
        std::thread::sleep(duration);
    }
}

pub fn run_process() -> ExitCode {
    let env = ProcessEnv;
    let exe = std::env::current_exe().ok();
    let install_dir = version::resolve_install_dir(exe.as_deref());
    let args: Vec<String> = std::env::args_os()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    let out = cli::run_cli(&args, &env, install_dir.as_deref());
    let mut stdout = io::stdout().lock();
    for line in out.stdout {
        if writeln!(stdout, "{line}").is_err() {
            return ExitCode::from(1);
        }
    }
    let mut stderr = io::stderr().lock();
    for line in out.stderr {
        if writeln!(stderr, "{line}").is_err() {
            return ExitCode::from(1);
        }
    }
    ExitCode::from(out.code)
}

#[cfg(test)]
pub(crate) mod test_env {
    use super::Env;
    use std::collections::HashMap;

    impl Env for HashMap<String, String> {
        fn get(&self, key: &str) -> Option<String> {
            HashMap::get(self, key).cloned()
        }
    }

    pub(crate) fn env_of(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect()
    }
}
