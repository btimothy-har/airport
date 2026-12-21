pub mod auth;
pub mod board;
pub mod check;
pub mod cli;
pub mod close_flight;
pub mod delivery;
pub mod extras;
pub mod flight_state;
pub mod flightplan;
pub mod guards;
pub mod herdr;
pub mod http;
pub mod install;
pub mod keys;
pub mod launch;
pub mod messages;
pub mod new_flight;
pub mod ops;
pub mod page;
pub mod park;
pub mod places;
pub mod plan_format;
pub mod scratchpad;
pub mod server_agent;
pub mod sessions;
pub mod start_flight;
pub mod status;
pub mod text;
pub mod ticket_format;
pub mod ticket_views;
pub mod tower;
pub mod upgrade;
pub mod version;

use airport_machine::Env;
use std::io::{self, Write};
use std::process::ExitCode;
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

impl From<airport_machine::copies::CopyError> for AirportError {
    fn from(error: airport_machine::copies::CopyError) -> Self {
        Self::new(error.message)
    }
}

impl From<airport_machine::transcripts::TranscriptError> for AirportError {
    fn from(error: airport_machine::transcripts::TranscriptError) -> Self {
        Self::new(error.message)
    }
}

#[cfg(unix)]
fn stdout_columns() -> Option<usize> {
    unsafe {
        if libc::isatty(libc::STDOUT_FILENO) == 0 {
            return None;
        }
        let mut ws: libc::winsize = std::mem::zeroed();
        if libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &mut ws) == 0 && ws.ws_col > 0 {
            Some(ws.ws_col as usize)
        } else {
            None
        }
    }
}

#[cfg(not(unix))]
fn stdout_columns() -> Option<usize> {
    None
}

fn wait_any_key() {
    let mut byte = [0u8; 1];
    #[cfg(unix)]
    unsafe {
        if libc::isatty(libc::STDIN_FILENO) != 0 {
            let mut orig: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(libc::STDIN_FILENO, &mut orig) == 0 {
                let mut raw = orig;
                // Clear ISIG too (matching Node/Bun setRawMode) so Ctrl-C counts as a key and restores termios.
                raw.c_lflag &= !(libc::ICANON | libc::ECHO | libc::ISIG);
                raw.c_cc[libc::VMIN] = 1;
                raw.c_cc[libc::VTIME] = 0;
                let _ = libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &raw);
                let _ = io::Read::read(&mut io::stdin(), &mut byte);
                let _ = libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &orig);
                return;
            }
        }
    }
    let _ = io::Read::read(&mut io::stdin(), &mut byte);
}

pub fn run_process() -> ExitCode {
    let env = airport_machine::ProcessEnv;
    let runner = airport_machine::run::SystemRunner;
    let clock = airport_machine::SystemClock;
    let exe = std::env::current_exe().ok();
    let install_dir = version::resolve_install_dir(exe.as_deref());
    let cwd = std::env::current_dir().ok();
    let user_home = env
        .get("HOME")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(airport_machine::user_home_dir);
    let args: Vec<String> = std::env::args_os()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    let _stop_guard = matches!(
        args.get(1).map(String::as_str),
        Some("send" | "assign" | "flightplan")
    )
    .then(delivery::StopGuard::install);
    let out = cli::run_cli_with_io(
        &args,
        &env,
        install_dir.as_deref(),
        &runner,
        &clock,
        cli::CliIo {
            cwd: cwd.as_deref(),
            user_home: user_home.as_deref(),
            columns: stdout_columns(),
        },
    );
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
    let _ = stderr.flush();
    if out.code != 0 && args.get(1).map(String::as_str) == Some("choose") {
        wait_any_key();
    }
    ExitCode::from(out.code)
}

#[cfg(test)]
mod guards_dispatch_tests;

#[cfg(test)]
mod flightplan_stop_tests;

#[cfg(test)]
pub(crate) mod test_support;

#[cfg(test)]
mod arg_parsing_tests;

#[cfg(test)]
mod views_scrubbing_tests;

#[cfg(test)]
mod never_lose_work_tests;

#[cfg(test)]
mod caller_token_tests;
