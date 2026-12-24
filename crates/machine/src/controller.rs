//! Controller launch command, role template rendering, shell detection, and folder resolution.

use crate::copies::real;
use crate::repo::{path_label, repo_for};
use crate::run::CommandRunner;
use crate::text::escape_braces;
use airport_protocol::PlaceRef;
use regex::Regex;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

pub const CONTROLLER_TEMPLATE: &str = "prompts/templates/CONTROLLER_TEMPLATE.md";

/// How long after a launch a controller terminal at its own shell is treated as still starting.
pub const CONTROLLER_STARTING_MS: i64 = 10_000;

const CONTROLLER_ROLE: &str = "controller";
const ADMIN_TOKEN_FILE_ENV: &str = "AIRPORT_ADMIN_TOKEN_FILE";

const IN_REPO: &str = "Flights work in this repository's folder the tower is opened at; another repository needs a tower of its own.";
const NO_REPO: &str = "This tower is not in a repository: tickets filed without repo are kept under its own folder, and it cannot make flights; open a tower in a git repository to fly work there.";

static SHELL_SAFE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_@%+=:,./-]+$").expect("valid SHELL_SAFE"));

static SHELLS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^-?(zsh|bash|fish|sh|dash|ksh)$").expect("valid SHELLS"));

pub fn is_local_space_id(space: &str) -> bool {
    (1..=80).contains(&space.len())
        && space
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Where one workspace keeps its role file, controller sessions and markers under `<home>/spaces/<id>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpacePaths {
    pub dir: PathBuf,
    pub omp_sessions: PathBuf,
    pub role: PathBuf,
}

impl SpacePaths {
    pub fn new(home: &Path, space: &str) -> Result<Self, String> {
        if !is_local_space_id(space) {
            return Err(format!("not a local workspace id: {space}"));
        }
        let dir = home.join("spaces").join(space);
        Ok(Self {
            omp_sessions: dir.join("sessions"),
            role: dir.join("controller.md"),
            dir,
        })
    }
}

/// Replaces `{{label}}` and `{{scope}}` in one pass so values are never re-scanned as tokens.
/// Any `{{`, `{%`, or `{#` inside a value is pulled apart so omp does not read it as a tag.
pub fn controller_role(template: &str, label: &str, in_repo: bool) -> String {
    let scope = if in_repo { IN_REPO } else { NO_REPO };
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(idx) = rest.find("{{") {
        out.push_str(&rest[..idx]);
        let after = &rest[idx..];
        if let Some(tail) = after.strip_prefix("{{label}}") {
            out.push_str(&escape_braces(label));
            rest = tail;
        } else if let Some(tail) = after.strip_prefix("{{scope}}") {
            out.push_str(&escape_braces(scope));
            rest = tail;
        } else {
            out.push('{');
            rest = &after[1..];
        }
    }
    out.push_str(rest);
    out
}

/// The controller's command: `env` with role/home/workspace (plus server env with
/// `AIRPORT_ADMIN_TOKEN_FILE` stripped when provided), the start script, optional `--allow-home`,
/// role template, extension, plugin roots, controller settings overlay, session dir, and `--continue`.
pub fn controller_argv(
    install: &Path,
    home: &Path,
    space: &str,
    p: &SpacePaths,
    at_home: bool,
    server_env: Option<&[(String, String)]>,
    checkout_path: Option<&Path>,
) -> Vec<String> {
    let mut argv = vec!["env".to_string()];
    if let Some(entries) = server_env
        && !entries.is_empty()
    {
        argv.push("-u".into());
        argv.push(ADMIN_TOKEN_FILE_ENV.into());
        for (k, v) in entries {
            argv.push(format!("{k}={v}"));
        }
    }
    argv.push(format!("AIRPORT_ROLE={CONTROLLER_ROLE}"));
    argv.push(format!("AIRPORT_HOME={}", home.display()));
    argv.push(format!("AIRPORT_SPACE={space}"));
    if let Some(checkout) = checkout_path {
        argv.push(format!(
            "AIRPORT_CONTROLLER_CHECKOUT={}",
            checkout.display()
        ));
    }
    argv.push(
        install
            .join("omp-session/controller/controller.sh")
            .display()
            .to_string(),
    );
    if at_home {
        argv.push("--allow-home".into());
    }
    argv.push(format!("--system-prompt-template={}", p.role.display()));
    argv.push(format!(
        "--extension={}",
        install.join("omp-session/shared/extension.ts").display()
    ));
    argv.push(format!(
        "--plugin-dir={}",
        install.join("prompts/commands").display()
    ));
    argv.push(format!(
        "--plugin-dir={}",
        install.join("prompts").display()
    ));
    argv.push(format!(
        "--config={}",
        install
            .join("omp-session/controller/controller.yml")
            .display()
    ));
    argv.push(format!("--session-dir={}", p.omp_sessions.display()));
    argv.push("--continue".into());
    argv
}

/// `argv` as one line for a POSIX shell: quoted only where a shell would split or expand.
pub fn shell_line(argv: &[String]) -> String {
    argv.iter()
        .map(|arg| {
            if SHELL_SAFE.is_match(arg) {
                arg.clone()
            } else {
                format!("'{}'", arg.replace('\'', "'\\''"))
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Shell line that changes into `launch_dir` and runs `argv`.
pub fn relaunch_shell_line(launch_dir: &Path, argv: &[String]) -> String {
    format!(
        "cd -- {} && {}",
        shell_line(&[launch_dir.display().to_string()]),
        shell_line(argv)
    )
}

/// True only when a terminal's foreground process is its own shell (not a nested shell, editor,
/// or a terminal reporting no pids).
pub fn is_own_shell(fg_name: Option<&str>, term_pid: Option<u64>, fg_pid: Option<u64>) -> bool {
    let name = fg_name.unwrap_or("");
    SHELLS.is_match(name) && term_pid.is_some() && fg_pid == term_pid
}

#[derive(Debug, Clone)]
pub struct ControllerFolder {
    pub folder: String,
    pub label: String,
    pub repo: Option<PlaceRef>,
}

/// Resolves a starting folder path into the main checkout of its Git repository (if any) or the
/// canonicalized folder with a display label.
pub fn resolve_controller_folder(
    start: &str,
    runner: &dyn CommandRunner,
    user_home: &Path,
) -> Result<ControllerFolder, String> {
    if let Some(repo) = repo_for(Path::new(start), runner, user_home)? {
        if repo.folder == Some(true) {
            return Ok(ControllerFolder {
                folder: repo.main,
                label: repo.label,
                repo: None,
            });
        }
        return Ok(ControllerFolder {
            folder: repo.main.clone(),
            label: repo.label.clone(),
            repo: Some(repo),
        });
    }
    let folder = real(Path::new(start));
    let label = if folder == real(user_home) {
        "~".to_string()
    } else {
        path_label(&folder)
    };
    Ok(ControllerFolder {
        folder: folder.display().to_string(),
        label,
        repo: None,
    })
}

pub fn write_role(
    install: &Path,
    p: &SpacePaths,
    label: &str,
    in_repo: bool,
) -> Result<(), String> {
    let template =
        fs::read_to_string(install.join(CONTROLLER_TEMPLATE)).map_err(|e| e.to_string())?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&p.dir).map_err(|e| e.to_string())?;
    fs::write(&p.role, controller_role(&template, label, in_repo)).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run::{CommandOutput, RunOptions};
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let ns = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "airport-machine-ctrl-{tag}-{}-{ns}",
                std::process::id()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(fs::canonicalize(&dir).unwrap())
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    struct FakeRunner<F>(F);
    impl<F: Fn(&str, &[&str], Option<&Path>) -> CommandOutput + Send + Sync> CommandRunner
        for FakeRunner<F>
    {
        fn run(&self, prog: &str, args: &[&str], opts: RunOptions<'_>) -> CommandOutput {
            (self.0)(prog, args, opts.cwd)
        }
    }

    #[test]
    fn controller_argv_builds_expected_words_with_allow_home_and_server_env() {
        let (i, c) = (Path::new("/i"), Path::new("/c"));
        let p = SpacePaths::new(c, "sp1").unwrap();
        let expected = [
            "env",
            "AIRPORT_ROLE=controller",
            "AIRPORT_HOME=/c",
            "AIRPORT_SPACE=sp1",
            "/i/omp-session/controller/controller.sh",
            "--system-prompt-template=/c/spaces/sp1/controller.md",
            "--extension=/i/omp-session/shared/extension.ts",
            "--plugin-dir=/i/prompts/commands",
            "--plugin-dir=/i/prompts",
            "--config=/i/omp-session/controller/controller.yml",
            "--session-dir=/c/spaces/sp1/sessions",
            "--continue",
        ];
        assert_eq!(
            controller_argv(i, c, "sp1", &p, false, None, None),
            expected
        );
        assert_eq!(
            controller_argv(i, c, "sp1", &p, true, None, None)[5],
            "--allow-home"
        );

        let with_checkout = controller_argv(
            i,
            c,
            "sp1",
            &p,
            false,
            None,
            Some(Path::new("/tmp/wt/controller-tw1")),
        );
        assert_eq!(
            &with_checkout[..6],
            &[
                "env",
                "AIRPORT_ROLE=controller",
                "AIRPORT_HOME=/c",
                "AIRPORT_SPACE=sp1",
                "AIRPORT_CONTROLLER_CHECKOUT=/tmp/wt/controller-tw1",
                "/i/omp-session/controller/controller.sh",
            ]
        );

        let srv = [
            ("AIRPORT_SERVER_URL_FILE".into(), "/s/url".into()),
            ("AIRPORT_TOKEN_FILE".into(), "/c/tok".into()),
        ];
        let with_srv = controller_argv(i, c, "sp1", &p, false, Some(&srv), None);
        let prefix = [
            "env",
            "-u",
            "AIRPORT_ADMIN_TOKEN_FILE",
            "AIRPORT_SERVER_URL_FILE=/s/url",
            "AIRPORT_TOKEN_FILE=/c/tok",
            "AIRPORT_ROLE=controller",
        ];
        assert_eq!(&with_srv[..6], &prefix);
        assert!(SpacePaths::new(c, "bad/id").is_err());
    }

    #[test]
    fn relaunch_shell_line_quotes_launch_dir_and_argv() {
        let cases: &[(&str, &[&str], &str)] = &[
            (
                "/tmp/wt/controller-tw1",
                &["env", "AIRPORT_ROLE=controller"],
                "cd -- /tmp/wt/controller-tw1 && env AIRPORT_ROLE=controller",
            ),
            (
                "/tmp/my repo/it's here",
                &["env", "AIRPORT_CONTROLLER_CHECKOUT=/tmp/my repo/it's here"],
                "cd -- '/tmp/my repo/it'\\''s here' && env 'AIRPORT_CONTROLLER_CHECKOUT=/tmp/my repo/it'\\''s here'",
            ),
        ];
        for (dir, words, expected) in cases {
            let argv: Vec<String> = words.iter().map(|s| (*s).into()).collect();
            assert_eq!(relaunch_shell_line(Path::new(dir), &argv), *expected);
        }
    }

    #[test]
    fn shell_line_quotes_only_what_a_shell_would_split_or_expand() {
        let cases: &[(&[&str], &str)] = &[
            (&["env", "A=b c", "omp"], "env 'A=b c' omp"),
            (&["echo", "it's"], "echo 'it'\\''s'"),
            (&["a", ""], "a ''"),
            (
                &[
                    "env",
                    "AIRPORT_PID=0",
                    "omp",
                    "--s=/a/b_c-d/e.f",
                    "x@y:z,1%+",
                ],
                "env AIRPORT_PID=0 omp --s=/a/b_c-d/e.f x@y:z,1%+",
            ),
            (&["omp", "--x=$HOME/a*"], "omp '--x=$HOME/a*'"),
        ];
        for (words, expected) in cases {
            let owned: Vec<String> = words.iter().map(|s| (*s).into()).collect();
            assert_eq!(shell_line(&owned), *expected);
        }
    }

    #[test]
    fn controller_role_and_write_role_fill_tokens_once_and_escape_omp_tags() {
        let rendered = controller_role(
            "of {{label}}\n{{scope}}\nkeep {{other}}",
            "{{scope}} {%x%} {#y#}",
            true,
        );
        assert!(rendered.starts_with("of { {scope}} { %x%} { #y#}\n"));
        assert!(!rendered.contains("{{label}}") && !rendered.contains("{{scope}}"));
        assert!(rendered.ends_with("\nkeep {{other}}"));

        let tmp = TempDir::new("role");
        let install = tmp.0.join("install");
        let tpl_path = install.join(CONTROLLER_TEMPLATE);
        fs::create_dir_all(tpl_path.parent().unwrap()).unwrap();
        fs::write(&tpl_path, "controller of {{label}}\n{{scope}}\n").unwrap();

        let p = SpacePaths::new(&tmp.0.join("home"), "sp1").unwrap();
        write_role(&install, &p, "plain", false).unwrap();
        let text = fs::read_to_string(&p.role).unwrap();
        assert!(text.starts_with("controller of plain\n"));
        assert!(!text.contains("{{label}}") && !text.contains("{{scope}}"));
    }

    #[test]
    fn is_own_shell_matches_only_the_terminals_own_shell_pid() {
        let cases = [
            (Some("zsh"), Some(42), Some(42), true),
            (Some("-bash"), Some(42), Some(42), true),
            (Some("fish"), Some(42), Some(99), false),
            (Some("vim"), Some(42), Some(42), false),
            (Some("zsh"), None, None, false),
            (None, Some(42), Some(42), false),
        ];
        for (fg_name, term_pid, fg_pid, want) in cases {
            assert_eq!(is_own_shell(fg_name, term_pid, fg_pid), want);
        }
    }

    #[test]
    fn resolve_controller_folder_handles_home_plain_and_git_error() {
        let tmp = TempDir::new("folder");
        let home = tmp.0.join("home");
        let plain = tmp.0.join("plain");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&plain).unwrap();
        let not_git = "fatal: not a git repository (or any of the parent directories): .git\n";
        let r = FakeRunner(|_: &str, _: &[&str], _: Option<&Path>| CommandOutput {
            code: 128,
            stdout: String::new(),
            stderr: not_git.into(),
        });
        let at_home = resolve_controller_folder(home.to_str().unwrap(), &r, &home).unwrap();
        assert_eq!(at_home.label, "~");
        assert!(at_home.repo.is_none());

        let at_plain = resolve_controller_folder(plain.to_str().unwrap(), &r, &home).unwrap();
        assert_eq!(at_plain.label, "plain");
        assert!(at_plain.repo.is_none());
    }

    #[test]
    fn resolve_controller_folder_covers_git_main_checkout_linked_worktree_and_git_error() {
        let tmp = TempDir::new("git-cases");
        let home = tmp.0.join("home");
        let repo_dir = tmp.0.join("alpha");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(repo_dir.join(".git")).unwrap();
        let repo_s = repo_dir.display().to_string();
        let git_common = repo_dir.join(".git").display().to_string();

        // 1. FakeRunner git main checkout -> folder, repo.key, repo.main, repo.folder == None.
        let fake_git = FakeRunner(move |prog: &str, args: &[&str], _: Option<&Path>| {
            assert_eq!(prog, "git");
            match args {
                ["rev-parse", "--git-common-dir"] => CommandOutput {
                    code: 0,
                    stdout: format!("{git_common}\n"),
                    stderr: String::new(),
                },
                ["worktree", "list", "--porcelain"] => CommandOutput {
                    code: 0,
                    stdout: format!("worktree {repo_s}\nHEAD abc\nbranch refs/heads/main\n"),
                    stderr: String::new(),
                },
                other => panic!("unexpected git args: {other:?}"),
            }
        });
        let resolved =
            resolve_controller_folder(repo_dir.to_str().unwrap(), &fake_git, &home).unwrap();
        assert_eq!(resolved.folder, repo_dir.display().to_string());
        assert_eq!(resolved.label, "alpha");
        let r = resolved.repo.expect("repo");
        assert_eq!(r.key, repo_dir.join(".git").display().to_string());
        assert_eq!(r.main, repo_dir.display().to_string());
        assert_eq!(r.folder, None);

        // 2. Non-'not a git repository' git failure -> exact `git cannot read <dir>: <first line>`.
        let bad_git = FakeRunner(|_: &str, _: &[&str], _: Option<&Path>| CommandOutput {
            code: 128,
            stdout: String::new(),
            stderr: "fatal: detected dubious ownership in repository at '/x'\nsecond line\n".into(),
        });
        let err =
            resolve_controller_folder(repo_dir.to_str().unwrap(), &bad_git, &home).unwrap_err();
        assert_eq!(
            err,
            format!(
                "git cannot read {}: fatal: detected dubious ownership in repository at '/x'",
                repo_dir.display()
            )
        );

        // 3. Real git linked worktree resolves to its main checkout.
        let main_repo = tmp.0.join("main-repo");
        let linked_wt = tmp.0.join("linked-wt");
        fs::create_dir_all(&main_repo).unwrap();
        let sys = crate::run::SystemRunner;
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["config", "user.email", "t@t"],
            &["config", "user.name", "t"],
            &[
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "init",
            ],
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "feat-1",
                linked_wt.to_str().unwrap(),
            ],
        ] {
            let mut full = vec!["-C", main_repo.to_str().unwrap()];
            full.extend_from_slice(args);
            assert_eq!(sys.run("git", &full, RunOptions::default()).code, 0);
        }
        let cf_wt = resolve_controller_folder(linked_wt.to_str().unwrap(), &sys, &home).unwrap();
        assert_eq!(cf_wt.folder, main_repo.display().to_string());
        let r_wt = cf_wt.repo.expect("linked worktree repo");
        assert_eq!(r_wt.main, main_repo.display().to_string());
        assert_eq!(r_wt.key, main_repo.join(".git").display().to_string());
        assert_eq!(r_wt.folder, None);
    }
}
