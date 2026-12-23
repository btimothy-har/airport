//! Checks that the server's `PATH` contains an executable `omp` before starting a checker.

use std::fs;
use std::path::{Path, PathBuf};

use airport_machine::host::Env;

fn is_executable_file(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|m| {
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
}

/// Returns `env`'s `PATH` with empty and relative entries dropped, when one of the remaining
/// absolute entries holds an executable regular file named `omp`.
pub(crate) fn server_path_with_omp(env: &dyn Env) -> Option<String> {
    let path_var = env.get("PATH")?;
    let dirs: Vec<PathBuf> = std::env::split_paths(&path_var)
        .filter(|dir| dir.is_absolute())
        .collect();
    if !dirs.iter().any(|dir| is_executable_file(&dir.join("omp"))) {
        return None;
    }
    std::env::join_paths(dirs)
        .ok()
        .and_then(|s| s.into_string().ok())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use airport_machine::host::env_of;

    use super::server_path_with_omp;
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
    fn server_path_with_omp_rejects_unset_empty_relative_non_executable_and_directory() {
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
            ("relative only", env_of(&[("PATH", ".:rel/bin")])),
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
            assert_eq!(server_path_with_omp(&env), None, "{label}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn server_path_with_omp_drops_empty_and_relative_entries_and_preserves_absolute_order() {
        let dir = unique_temp_dir("path-hit");
        let nonexec = dir.join("nonexec");
        let good = dir.join("bin with 'spaces' and $var");
        let tools = dir.join("tools with 'spaces'");
        fs::create_dir_all(&nonexec).unwrap();
        fs::create_dir_all(&tools).unwrap();
        fs::write(nonexec.join("omp"), "#!/bin/sh\n").unwrap();
        write_exec(&good.join("omp"));

        let raw = std::env::join_paths([
            Path::new(""),
            Path::new("."),
            Path::new("rel/bin"),
            nonexec.as_path(),
            good.as_path(),
            tools.as_path(),
        ])
        .unwrap();
        let expected =
            std::env::join_paths([nonexec.as_path(), good.as_path(), tools.as_path()]).unwrap();
        let env = env_of(&[("PATH", raw.to_str().unwrap())]);
        assert_eq!(server_path_with_omp(&env).as_deref(), expected.to_str());
        let _ = fs::remove_dir_all(&dir);
    }
}
