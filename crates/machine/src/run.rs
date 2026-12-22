use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver};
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

    /// Like [`CommandRunner::run`], piping `stdin` to the child process and closing stdin on EOF.
    /// Default implementation delegates to `run` when `stdin` is empty and returns exit code 127
    /// when `stdin` is non-empty.
    fn run_with_stdin(
        &self,
        program: &str,
        args: &[&str],
        options: RunOptions<'_>,
        stdin: &[u8],
    ) -> CommandOutput {
        if stdin.is_empty() {
            self.run(program, args, options)
        } else {
            CommandOutput {
                code: 127,
                stdout: String::new(),
                stderr: "CommandRunner::run_with_stdin not implemented".into(),
            }
        }
    }
}

/// Runs a real subprocess matching `spawnRun` in `core/host/run.ts`: captures stdout and stderr,
/// enforces `GIT_TERMINAL_PROMPT=0`, uses null stdin for `run` (and a piped-then-closed stdin for
/// `run_with_stdin`), returns 127 on spawn failure, and on timeout sends `SIGTERM` then `SIGKILL`
/// after `KILL_GRACE` and returns 124. Unlike async JS `spawnRun`, waits up to `KILL_GRACE` before
/// returning 124 so a short-lived CLI process does not exit before `SIGKILL` is delivered.
pub struct SystemRunner;

fn read_pipe<R: Read + Send + 'static>(mut pipe: R) -> Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = pipe.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    rx
}

pub fn exit_code(status: ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            return 128 + sig;
        }
    }
    1
}

fn timed_out(limit: Duration) -> CommandOutput {
    CommandOutput {
        code: 124,
        stdout: String::new(),
        stderr: format!("timed out after {} ms", limit.as_millis()),
    }
}

fn run_with_grace(
    program: &str,
    args: &[&str],
    options: RunOptions<'_>,
    stdin: Option<&[u8]>,
    grace: Duration,
) -> CommandOutput {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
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
    if let Some(bytes) = stdin {
        let mut pipe = child.stdin.take().expect("piped stdin");
        let data = bytes.to_vec();
        thread::spawn(move || {
            let _ = pipe.write_all(&data);
        });
    }
    let out_rx = read_pipe(child.stdout.take().expect("piped stdout"));
    let err_rx = read_pipe(child.stderr.take().expect("piped stderr"));
    let limit = options.timeout.unwrap_or(DEFAULT_TIMEOUT);
    let deadline = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                // Bound pipe reads by the same deadline so a grandchild keeping stdout/stderr
                // open after the direct child exits cannot hang the caller.
                let Ok(out) =
                    out_rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                else {
                    return timed_out(limit);
                };
                let Ok(err) =
                    err_rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                else {
                    return timed_out(limit);
                };
                return CommandOutput {
                    code: exit_code(st),
                    stdout: String::from_utf8_lossy(&out).into(),
                    stderr: String::from_utf8_lossy(&err).into(),
                };
            }
            Ok(None) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(10).min(deadline - Instant::now()));
            }
            Ok(None) => {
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
                return timed_out(limit);
            }
            Err(err) => {
                return CommandOutput {
                    code: 1,
                    stdout: String::new(),
                    stderr: err.to_string(),
                };
            }
        }
    }
}

impl CommandRunner for SystemRunner {
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        run_with_grace(program, args, options, None, KILL_GRACE)
    }

    fn run_with_stdin(
        &self,
        program: &str,
        args: &[&str],
        options: RunOptions<'_>,
        stdin: &[u8],
    ) -> CommandOutput {
        run_with_grace(program, args, options, Some(stdin), KILL_GRACE)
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
    fn sets_null_stdin_overrides_git_prompt_and_reports_signal_exit() {
        let env = [("GIT_TERMINAL_PROMPT", "1".into())];
        let out = SystemRunner.run(
            "/bin/sh",
            &[
                "-c",
                "stdin_ok=no; [ /dev/fd/0 -ef /dev/null ] && stdin_ok=null; printf '%s|%s' \"$GIT_TERMINAL_PROMPT\" \"$stdin_ok\"",
            ],
            RunOptions {
                cwd: None,
                env: &env,
                timeout: None,
            },
        );
        assert_eq!(out.code, 0);
        assert_eq!(out.stdout, "0|null");
        let killed = SystemRunner.run("/bin/sh", &["-c", "kill -KILL $$"], RunOptions::default());
        assert_eq!(killed.code, 137);
    }

    #[test]
    fn timeout_sends_sigterm_before_sigkill_and_does_not_hang_on_grandchild_pipes() {
        let dir = temp_dir("term");
        let marker = dir.join("saw-term");
        let script = format!(
            "trap 'echo term > \"{}\"; exit 0' TERM; sleep 5 & wait $!",
            marker.display()
        );
        let start = Instant::now();
        let out = run_with_grace(
            "/bin/sh",
            &["-c", &script],
            RunOptions {
                timeout: Some(Duration::from_millis(300)),
                ..Default::default()
            },
            None,
            Duration::from_millis(500),
        );
        assert_eq!(out.code, 124);
        assert_eq!(out.stderr, "timed out after 300 ms");
        assert!(start.elapsed() < Duration::from_secs(2));
        assert_eq!(fs::read_to_string(&marker).unwrap().trim(), "term");

        // Direct child exits immediately while a grandchild keeps stdout/stderr open.
        let start2 = Instant::now();
        let hung = SystemRunner.run(
            "/bin/sh",
            &["-c", "sleep 30 & exit 0"],
            RunOptions {
                timeout: Some(Duration::from_millis(150)),
                ..Default::default()
            },
        );
        assert_eq!(hung.code, 124);
        assert_eq!(hung.stderr, "timed out after 150 ms");
        assert!(start2.elapsed() < Duration::from_secs(2));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn timeout_escalates_to_sigkill_and_terminates_process_ignoring_sigterm() {
        let dir = temp_dir("kill");
        let pid_file = dir.join("pid");
        let script = format!(
            "trap '' TERM; echo $$ > \"{}\"; while :; do sleep 0.05; done",
            pid_file.display()
        );
        let start = Instant::now();
        let out = run_with_grace(
            "/bin/sh",
            &["-c", &script],
            RunOptions {
                timeout: Some(Duration::from_millis(300)),
                ..Default::default()
            },
            None,
            Duration::from_millis(80),
        );
        assert_eq!(out.code, 124);
        assert_eq!(out.stderr, "timed out after 300 ms");
        assert!(start.elapsed() < Duration::from_secs(2));
        let pid: i32 = fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        #[cfg(unix)]
        {
            let alive = unsafe { libc::kill(pid as libc::pid_t, 0) };
            assert_eq!(alive, -1, "process {pid} should be dead after SIGKILL");
        }
        let _ = fs::remove_dir_all(&dir);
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

    #[test]
    fn run_with_stdin_delivers_bytes_and_default_rejects_non_empty_stdin() {
        let big = "a".repeat(1024 * 1024);
        let out = SystemRunner.run_with_stdin("cat", &[], RunOptions::default(), big.as_bytes());
        assert_eq!(out.code, 0);
        assert_eq!(out.stdout, big);

        struct RunOnly;
        impl CommandRunner for RunOnly {
            fn run(
                &self,
                _program: &str,
                _args: &[&str],
                _options: RunOptions<'_>,
            ) -> CommandOutput {
                CommandOutput {
                    code: 0,
                    stdout: "delegated".into(),
                    stderr: String::new(),
                }
            }
        }
        let empty = RunOnly.run_with_stdin("cat", &[], RunOptions::default(), b"");
        assert_eq!(empty.code, 0);
        assert_eq!(empty.stdout, "delegated");

        let non_empty = RunOnly.run_with_stdin("cat", &[], RunOptions::default(), b"hello\n");
        assert_eq!(non_empty.code, 127);
        assert!(non_empty.stderr.contains("run_with_stdin"));
    }
}
