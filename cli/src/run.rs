use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(20);
pub const KILL_GRACE: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandOutput {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Default)]
pub struct RunOptions<'a> {
    pub cwd: Option<&'a Path>,
    pub env: &'a [(&'a str, String)],
    pub timeout: Option<Duration>,
}

/// Process runner seam so callers can inject fakes in unit tests.
pub trait CommandRunner: Send + Sync {
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput;
}

/// Runs a real subprocess matching `spawnRun` in `core/host/run.ts`: captures stdout and stderr,
/// enforces `GIT_TERMINAL_PROMPT=0` and null stdin, returns 127 on spawn failure, and on timeout
/// sends `SIGTERM` then `SIGKILL` after `KILL_GRACE` and returns 124.
pub struct SystemRunner;

fn read_pipe<R: Read + Send + 'static>(mut pipe: R) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = pipe.read_to_end(&mut buf);
        buf
    })
}

fn run_with_grace(
    program: &str,
    args: &[&str],
    options: RunOptions<'_>,
    grace: Duration,
) -> CommandOutput {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = options.cwd {
        cmd.current_dir(dir);
    }
    for (k, v) in options.env {
        cmd.env(k, v);
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return CommandOutput {
                code: 127,
                stdout: String::new(),
                stderr: err.to_string(),
            };
        }
    };
    let out_h = read_pipe(child.stdout.take().expect("piped stdout"));
    let err_h = read_pipe(child.stderr.take().expect("piped stderr"));
    let limit = options.timeout.unwrap_or(DEFAULT_TIMEOUT);
    let deadline = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                return CommandOutput {
                    code: st.code().unwrap_or(1),
                    stdout: String::from_utf8_lossy(&out_h.join().unwrap_or_default()).into(),
                    stderr: String::from_utf8_lossy(&err_h.join().unwrap_or_default()).into(),
                };
            }
            Ok(None) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(10).min(deadline - Instant::now()));
            }
            _ => {
                // SIGTERM first so programs like git remove lock files in signal handlers.
                #[cfg(unix)]
                unsafe {
                    libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
                }
                let kill_at = Instant::now() + grace;
                while Instant::now() < kill_at && !matches!(child.try_wait(), Ok(Some(_))) {
                    thread::sleep(Duration::from_millis(10));
                }
                let _ = child.kill();
                let _ = child.wait();
                // Do not join pipe readers: a grandchild of the killed process may hold them open.
                return CommandOutput {
                    code: 124,
                    stdout: String::new(),
                    stderr: format!("timed out after {} ms", limit.as_millis()),
                };
            }
        }
    }
}

impl CommandRunner for SystemRunner {
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        run_with_grace(program, args, options, KILL_GRACE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "airport-cli-run-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(&dir).unwrap()
    }

    #[test]
    fn captures_stdout_stderr_exit_code_cwd_env_and_forces_git_terminal_prompt_zero() {
        let dir = temp_dir("basic");
        let env = [
            ("SAMPLE_VAR", "hello".into()),
            ("GIT_TERMINAL_PROMPT", "1".into()),
        ];
        let out = SystemRunner.run(
            "/bin/sh",
            &[
                "-c",
                "printf '%s|%s|%s' \"$PWD\" \"$SAMPLE_VAR\" \"$GIT_TERMINAL_PROMPT\"; printf 'err-line' >&2; exit 7",
            ],
            RunOptions {
                cwd: Some(&dir),
                env: &env,
                timeout: None,
            },
        );
        assert_eq!(out.code, 7);
        assert_eq!(out.stdout, format!("{}|hello|0", dir.display()));
        assert_eq!(out.stderr, "err-line");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn captures_large_output_without_pipe_deadlock() {
        let out = SystemRunner.run(
            "/bin/sh",
            &["-c", "yes 0123456789abcdef | head -n 10000"],
            RunOptions::default(),
        );
        assert_eq!(out.code, 0);
        assert_eq!(out.stdout.len(), 170_000);
    }

    #[test]
    fn timeout_sends_sigterm_before_sigkill_and_returns_124() {
        let dir = temp_dir("term");
        let marker = dir.join("saw-term");
        let script = format!(
            "trap 'echo term > \"{}\"; exit 0' TERM; sleep 5 & wait $!",
            marker.display()
        );
        let out = run_with_grace(
            "/bin/sh",
            &["-c", &script],
            RunOptions {
                timeout: Some(Duration::from_millis(150)),
                ..Default::default()
            },
            Duration::from_millis(500),
        );
        assert_eq!(out.code, 124);
        assert_eq!(out.stderr, "timed out after 150 ms");
        assert_eq!(fs::read_to_string(&marker).unwrap().trim(), "term");
        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn timeout_escalates_to_sigkill_when_sigterm_is_ignored() {
        let start = Instant::now();
        let out = run_with_grace(
            "/bin/sh",
            &["-c", "trap '' TERM; while true; do sleep 1; done"],
            RunOptions {
                timeout: Some(Duration::from_millis(50)),
                ..Default::default()
            },
            Duration::from_millis(50),
        );
        assert_eq!(out.code, 124);
        assert_eq!(out.stderr, "timed out after 50 ms");
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn missing_executable_returns_127() {
        let out = SystemRunner.run(
            "nonexistent-airport-run-test-binary-xyz",
            &[],
            RunOptions::default(),
        );
        assert_eq!(out.code, 127);
        assert!(!out.stderr.is_empty());
    }
}
