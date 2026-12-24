//! Subprocess-backed repository probe for `CheckoutWatcher`, cancelling git children on shutdown.

use super::checkout_watcher::CheckoutProbe;
use super::checkout_watcher_state::{ProbeOutcome, RepoProbeResult, classify_fetch_error};
use airport_machine::copies::{
    CopyContext, RandomUuid, Repo, inspect_checkout_status, read_checkout_head,
    try_fetch_default_branch,
};
use airport_machine::host::{ProcessEnv, SystemClock, user_shell};
use airport_machine::run::{CommandOutput, CommandRunner, DEFAULT_TIMEOUT, RunOptions, exit_code};
use std::fs::File;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};
use tokio::sync::watch;

pub(crate) struct SystemCheckoutProbe {
    shutdown: watch::Receiver<bool>,
}

impl SystemCheckoutProbe {
    pub(crate) fn new(shutdown: watch::Receiver<bool>) -> Self {
        Self { shutdown }
    }
}

/// Subprocess runner that mirrors `SystemRunner` (null stdin, `GIT_TERMINAL_PROMPT=0`, timeout)
/// and additionally terminates the child immediately when `shutdown` flips to `true`.
struct ShutdownAwareRunner {
    shutdown: watch::Receiver<bool>,
}

fn read_pipe<R: Read + Send + 'static>(mut pipe: R) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = pipe.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    rx
}

fn terminate_child(child: &mut std::process::Child) {
    let _ = child.kill();
    let _ = child.wait();
}

impl CommandRunner for ShutdownAwareRunner {
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        if *self.shutdown.borrow() {
            return CommandOutput {
                code: 124,
                stdout: String::new(),
                stderr: "cancelled on shutdown".into(),
            };
        }
        let stdin = match options.stdin_file {
            Some(path) => match File::open(path) {
                Ok(file) => Stdio::from(file),
                Err(err) => {
                    return CommandOutput {
                        code: 1,
                        stdout: String::new(),
                        stderr: err.to_string(),
                    };
                }
            },
            None => Stdio::null(),
        };
        let mut cmd = Command::new(program);
        cmd.args(args)
            .stdin(stdin)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(dir) = options.cwd {
            cmd.current_dir(dir);
        }
        for k in options.env_remove {
            cmd.env_remove(k);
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
        let out_rx = read_pipe(child.stdout.take().expect("piped stdout"));
        let err_rx = read_pipe(child.stderr.take().expect("piped stderr"));
        let limit = options.timeout.unwrap_or(DEFAULT_TIMEOUT);
        let deadline = Instant::now() + limit;
        loop {
            if *self.shutdown.borrow() {
                terminate_child(&mut child);
                return CommandOutput {
                    code: 124,
                    stdout: String::new(),
                    stderr: "cancelled on shutdown".into(),
                };
            }
            match child.try_wait() {
                Ok(Some(st)) => {
                    let rem = deadline.saturating_duration_since(Instant::now());
                    let Ok(out) = out_rx.recv_timeout(rem) else {
                        return CommandOutput {
                            code: 124,
                            stdout: String::new(),
                            stderr: format!("timed out after {} ms", limit.as_millis()),
                        };
                    };
                    let rem = deadline.saturating_duration_since(Instant::now());
                    let Ok(err) = err_rx.recv_timeout(rem) else {
                        return CommandOutput {
                            code: 124,
                            stdout: String::new(),
                            stderr: format!("timed out after {} ms", limit.as_millis()),
                        };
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
                    terminate_child(&mut child);
                    return CommandOutput {
                        code: 124,
                        stdout: String::new(),
                        stderr: format!("timed out after {} ms", limit.as_millis()),
                    };
                }
                Err(err) => {
                    terminate_child(&mut child);
                    return CommandOutput {
                        code: 1,
                        stdout: String::new(),
                        stderr: err.to_string(),
                    };
                }
            }
        }
    }
}

impl CheckoutProbe for SystemCheckoutProbe {
    fn probe_repo(&self, repo: &Repo, checkouts: &[PathBuf]) -> RepoProbeResult {
        let runner = ShutdownAwareRunner {
            shutdown: self.shutdown.clone(),
        };
        let (clock, uuid, env) = (SystemClock, RandomUuid, ProcessEnv);
        let ctx = CopyContext {
            runner: &runner,
            env: &env,
            clock: &clock,
            uuid: &uuid,
            user_home: PathBuf::new(),
            shell: user_shell(&env),
        };
        match try_fetch_default_branch(&ctx, repo) {
            Ok(None) => RepoProbeResult::Skipped,
            Err(err) => {
                let kind = classify_fetch_error(&err.message);
                let outcomes = checkouts
                    .iter()
                    .map(|p| ProbeOutcome::FetchFailed {
                        kind,
                        head: read_checkout_head(&runner, p),
                        detail: err.message.clone(),
                    })
                    .collect();
                RepoProbeResult::Outcomes(outcomes)
            }
            Ok(Some(target)) => {
                let outcomes = checkouts
                    .iter()
                    .map(|p| match inspect_checkout_status(&runner, p, &target) {
                        Ok(status) => ProbeOutcome::Status(status),
                        Err(err) => ProbeOutcome::CheckoutUnreadable {
                            branch: target.branch.clone(),
                            target: target.target_sha.clone(),
                            detail: err.message,
                        },
                    })
                    .collect();
                RepoProbeResult::Outcomes(outcomes)
            }
        }
    }
}
