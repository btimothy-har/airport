//! Repository and folder resolution for `POST /api/v1/machine/towers/{tower_id}/flights`.

use std::path::{Component, Path, PathBuf};

use airport_machine::copies::real;
use airport_machine::repo::{repo_for, server_plain_place_text};
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions, SystemRunner};
use airport_protocol::{PlaceRef, Tower};

fn git_in(
    runner: &dyn CommandRunner,
    dir: &Path,
    args: &[&str],
    path_env: &[(String, String)],
) -> CommandOutput {
    let d = dir.to_string_lossy();
    let mut full = Vec::with_capacity(args.len() + 2);
    full.extend(["-C", d.as_ref()]);
    full.extend_from_slice(args);
    let mut env_pairs: Vec<(&str, String)> = vec![("LC_ALL", "C".into())];
    for (k, v) in path_env {
        env_pairs.push((k.as_str(), v.clone()));
    }
    runner.run(
        "git",
        &full,
        RunOptions {
            cwd: None,
            env: &env_pairs,
            timeout: None,
        },
    )
}

fn place_of(tower: &Tower, label: &str) -> PlaceRef {
    if let Some(repo) = &tower.repo {
        return repo.clone();
    }
    let folder = tower.folder.as_deref().unwrap_or(&tower.place_path);
    PlaceRef {
        key: format!("folder:{folder}"),
        label: label.to_string(),
        main: folder.to_string(),
        folder: Some(true),
    }
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn repo_path(given: &str, base: &Path, uhome: &Path) -> PathBuf {
    let raw = if given == "~" {
        uhome.to_path_buf()
    } else if let Some(rest) = given.strip_prefix("~/") {
        uhome.join(rest)
    } else {
        let p = Path::new(given);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            base.join(p)
        }
    };
    lexical_normalize(&raw)
}

/// Resolves and validates the target repository for a new flight in `tower`.
///
/// Always verifies against `tower.place_key` — even when `given_repo` is omitted — so a controller
/// cannot redirect new flights to another repository by patching `tower.repo`.
pub(crate) fn resolve_target_repo(
    tower: &Tower,
    tlabel: &str,
    id: &str,
    given_repo: Option<&str>,
    uhome: &Path,
    path_env: &[(String, String)],
) -> Result<PlaceRef, String> {
    let runner = SystemRunner;
    let mut repo = place_of(tower, tlabel);
    let ask = |dir: &Path| repo_for(dir, &runner, uhome).map_err(|e| format!("flight {id}: {e}"));
    if let Some(given) = given_repo.filter(|s| !s.is_empty()) {
        let dir = repo_path(given, Path::new(&tower.place_key), uhome);
        let found = ask(&dir)?;
        if found.is_none()
            && dir.is_dir()
            && git_in(
                &runner,
                &dir,
                &["rev-parse", "--is-inside-work-tree"],
                path_env,
            )
            .stdout
            .trim()
                == "true"
        {
            return Err(format!(
                "flight {id}: {}",
                server_plain_place_text(&real(&dir))
            ));
        }
        let Some(found) = found else {
            return Err(format!(
                "flight {id}: {given} names no folder, or a bare repository"
            ));
        };
        if real(&dir).to_string_lossy() != tower.place_key {
            return Err(format!(
                "flight {id}: a tower works in its own folder ({}) only, not {}",
                repo.label, found.label
            ));
        }
        repo = found;
    } else if repo.folder == Some(true) {
        let found = ask(Path::new(&repo.main))?;
        let Some(found) = found else {
            return Err(format!(
                "flight {id}: {} names no folder, or a bare repository",
                repo.main
            ));
        };
        if found.folder != Some(true) {
            return Err(format!(
                "flight {id}: {} is in a git repository now: name it with repo",
                repo.main
            ));
        }
        repo = found;
    } else {
        // Re-resolve from tower.place_key so a patched tower.repo cannot escape the tower's folder.
        let found = ask(Path::new(&tower.place_key))?;
        let Some(found) = found else {
            return Err(format!(
                "flight {id}: {} names no folder, or a bare repository",
                tower.place_key
            ));
        };
        if found.folder == Some(true) {
            return Err(format!(
                "flight {id}: {}",
                server_plain_place_text(Path::new(&found.main))
            ));
        }
        if real(Path::new(&repo.main)) != real(Path::new(&found.main)) {
            return Err(format!(
                "flight {id}: a tower works in its own folder ({}) only, not {}",
                found.label, repo.label
            ));
        }
        repo = found;
    }
    if repo.folder == Some(true) {
        return Err(format!(
            "flight {id}: {}",
            server_plain_place_text(Path::new(&repo.main))
        ));
    }
    let main_path = PathBuf::from(&repo.main);
    if git_in(&runner, &main_path, &["rev-parse", "HEAD"], path_env).code != 0 {
        return Err(format!(
            "flight {id}: {} has no commit to start from",
            repo.main
        ));
    }
    if real(&main_path) == real(uhome) {
        return Err(format!(
            "flight {id}: {} is the home folder, where omp makes no session worktree: a flight cannot work in this repository",
            repo.main
        ));
    }
    Ok(repo)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) {
        let mut cmd = Command::new("git");
        cmd.env_clear()
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t");
        if let Ok(path) = std::env::var("PATH") {
            cmd.env("PATH", path);
        }
        let out = cmd.output().unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn tower_for(path: &Path) -> Tower {
        let s = path.to_string_lossy().into_owned();
        Tower {
            id: "tw_home".into(),
            place_key: s.clone(),
            place_path: s.clone(),
            repo_label: Some("home".into()),
            controller_terminal_key: None,
            ended_at: None,
            reports_enabled: false,
            created_at: 1,
            label: Some("home".into()),
            folder: None,
            space_folder: None,
            repo: Some(PlaceRef {
                key: s.clone(),
                label: "home".into(),
                main: s,
                folder: None,
            }),
            controller: None,
            workspace_id: Some("sp1".into()),
        }
    }

    #[test]
    fn refuses_home_folder_directly_via_symlink_and_sub_after_no_commit_check() {
        let n = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = std::env::temp_dir().join(format!("ap-home-repo-{}-{n}", std::process::id()));
        fs::create_dir_all(&base).unwrap();
        let base = fs::canonicalize(&base).unwrap();
        let uhome = base.join("home");
        let sub = uhome.join("sub");
        let link = base.join("home-link");
        fs::create_dir_all(&sub).unwrap();
        std::os::unix::fs::symlink(&uhome, &link).unwrap();
        git(&uhome, &["init", "-q", "-b", "main"]);

        let tower = tower_for(&uhome);
        // No commit check runs before the home-folder refusal.
        let err = resolve_target_repo(&tower, "home", "owl-1", None, &uhome, &[]).unwrap_err();
        assert!(
            err.contains("has no commit to start from"),
            "expected no-commit error first, got: {err}"
        );

        fs::write(uhome.join("a.txt"), "hi\n").unwrap();
        git(&uhome, &["add", "a.txt"]);
        git(&uhome, &["commit", "-q", "-m", "init"]);

        let sub_tower = tower_for(&sub);
        let uhome_s = uhome.to_string_lossy().into_owned();
        let link_s = link.to_string_lossy().into_owned();
        for (tw, given) in [
            (&tower, None),
            (&tower, Some(uhome_s.as_str())),
            (&tower, Some(link_s.as_str())),
            (&sub_tower, Some("~/sub")),
        ] {
            let err = resolve_target_repo(tw, "home", "owl-1", given, &uhome, &[]).unwrap_err();
            assert!(
                err.contains("is the home folder, where omp makes no session worktree"),
                "given={given:?} got: {err}"
            );
        }
        let _ = fs::remove_dir_all(&base);
    }
}
