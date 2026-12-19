pub mod cli;
pub mod guards;
pub mod http;
pub mod version;

use std::collections::HashMap;
use std::fmt;
use std::process::ExitCode;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AirportError {
    pub message: String,
    pub code: String,
}

impl AirportError {
    pub fn new(message: impl Into<String>) -> Self {
        Self::with_code(message, "error")
    }

    pub fn with_code(message: impl Into<String>, code: impl Into<String>) -> Self {
        Self {
            message: normalize_line(&message.into()),
            code: code.into(),
        }
    }
}

impl fmt::Display for AirportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AirportError {}

pub fn normalize_line(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;
    for ch in text.trim().chars() {
        if ch == '\r' || ch == '\n' {
            pending_space = !out.is_empty();
        } else if pending_space {
            if !ch.is_whitespace() {
                out.push(' ');
                out.push(ch);
                pending_space = false;
            }
        } else {
            out.push(ch);
        }
    }
    out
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

impl Env for HashMap<String, String> {
    fn get(&self, key: &str) -> Option<String> {
        HashMap::get(self, key).cloned()
    }
}

pub fn run_process() -> ExitCode {
    let env = ProcessEnv;
    let exe = std::env::current_exe().ok();
    let install_dir = version::resolve_install_dir(&env, exe.as_deref());
    let out = cli::run_cli(std::env::args(), &env, &install_dir);
    for line in out.stdout {
        println!("{line}");
    }
    for line in out.stderr {
        eprintln!("{line}");
    }
    ExitCode::from(out.code)
}
