//! Resolves an executable name against an injected `PATH` environment.

use std::fs;
use std::io;
use std::path::PathBuf;

use airport_machine::host::Env;

/// Finds the first executable regular file named `program` on `env`'s `PATH`.
/// Relative `PATH` entries are resolved against the current working directory.
pub(crate) fn find_in_path(env: &dyn Env, program: &str) -> io::Result<Option<PathBuf>> {
    let Some(path_var) = env.get("PATH") else {
        return Ok(None);
    };
    let Some(candidate) = std::env::split_paths(&path_var)
        .filter(|dir| !dir.as_os_str().is_empty())
        .map(|dir| dir.join(program))
        .find(|p| {
            fs::metadata(p).is_ok_and(|m| {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    m.is_file() && m.permissions().mode() & 0o111 != 0
                }
                #[cfg(not(unix))]
                {
                    m.is_file()
                }
            })
        })
    else {
        return Ok(None);
    };
    if candidate.is_absolute() {
        Ok(Some(candidate))
    } else {
        std::env::current_dir().map(|cwd| Some(cwd.join(candidate)))
    }
}

/// Resolves `omp` (required) and `bun`'s parent directory (optional, for `#!/usr/bin/env bun`).
pub(crate) fn resolve_omp_and_bun(env: &dyn Env) -> io::Result<Option<(PathBuf, String)>> {
    let Some(omp) = find_in_path(env, "omp")? else {
        return Ok(None);
    };
    let bun_dir = find_in_path(env, "bun")?
        .and_then(|p| p.parent().map(|d| d.to_string_lossy().into_owned()))
        .unwrap_or_default();
    Ok(Some((omp, bun_dir)))
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};

    use airport_machine::host::env_of;

    use super::find_in_path;
    use crate::machine::test_support::unique_temp_dir;

    fn write_exec(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[test]
    fn find_in_path_returns_none_when_unset_empty_non_executable_or_directory() {
        let dir = unique_temp_dir("path-miss");
        let empty = dir.join("empty");
        let nonexec = dir.join("nonexec");
        let dir_bin = dir.join("dirbin");
        fs::create_dir_all(&empty).unwrap();
        fs::create_dir_all(&nonexec).unwrap();
        fs::create_dir_all(dir_bin.join("omp")).unwrap();
        fs::write(nonexec.join("omp"), "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(nonexec.join("omp"), fs::Permissions::from_mode(0o644)).unwrap();
        }

        for (label, env) in [
            ("PATH unset", env_of(&[])),
            ("PATH empty", env_of(&[("PATH", "")])),
            ("empty dir", env_of(&[("PATH", empty.to_str().unwrap())])),
            (
                "non-executable file",
                env_of(&[("PATH", nonexec.to_str().unwrap())]),
            ),
            (
                "directory named omp",
                env_of(&[("PATH", dir_bin.to_str().unwrap())]),
            ),
        ] {
            assert_eq!(find_in_path(&env, "omp").unwrap(), None, "{label}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn find_in_path_skips_unusable_entries_honors_order_and_absolutizes_relative_entries() {
        let dir = unique_temp_dir("path-hit");
        let nonexec = dir.join("nonexec");
        let dir_bin = dir.join("dirbin");
        let first = dir.join("first with 'spaces' and $var");
        let second = dir.join("second");
        fs::create_dir_all(&nonexec).unwrap();
        fs::create_dir_all(dir_bin.join("omp")).unwrap();
        fs::write(nonexec.join("omp"), "#!/bin/sh\n").unwrap();
        write_exec(&first.join("omp"));
        write_exec(&second.join("omp"));

        let cwd = std::env::current_dir().unwrap();
        let mut rel_first = PathBuf::new();
        for _ in 0..cwd.components().count() {
            rel_first.push("..");
        }
        rel_first.push(first.strip_prefix("/").unwrap());
        let path_var = std::env::join_paths([
            Path::new(""),
            nonexec.as_path(),
            dir_bin.as_path(),
            rel_first.as_path(),
            second.as_path(),
        ])
        .unwrap();

        let env = env_of(&[("PATH", path_var.to_str().unwrap())]);
        let found = find_in_path(&env, "omp").unwrap().unwrap();
        assert!(found.is_absolute(), "{found:?}");
        assert_eq!(
            fs::canonicalize(&found).unwrap(),
            fs::canonicalize(first.join("omp")).unwrap()
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
