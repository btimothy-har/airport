//! Filesystem, path, wrapper, and bin-link helpers for `airport install`.

use std::collections::HashSet;
use std::fs;
use std::io::{self, ErrorKind};
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};

use crate::copies::io_error_code;
use crate::http::SERVER_URL_FILE_ENV;
use crate::server_agent::{
    default_server_home as agent_default_server_home, resolve_path, server_home_from_env,
};
use crate::{AirportError, Env, auth};

pub fn io_err_at(op: &str, path: &Path, err: io::Error) -> AirportError {
    AirportError::new(format!(
        "{}: {err}, {op} '{}'",
        io_error_code(&err),
        path.display()
    ))
}

pub fn quote_shell(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub fn read_wrapper_var(text: &str, name: &str) -> Option<String> {
    let prefix = format!("{name}='");
    let start = text.find(&prefix)? + prefix.len();
    let rest = &text[start..];
    let mut out = String::new();
    let mut i = 0;
    let bytes = rest.as_bytes();
    while i < bytes.len() {
        if bytes[i] == b'\'' {
            if rest[i..].starts_with("'\\''") {
                out.push('\'');
                i += 4;
                continue;
            }
            return Some(out);
        }
        let ch = rest[i..].chars().next()?;
        out.push(ch);
        i += ch.len_utf8();
    }
    None
}

pub type WrapperVars = (Option<String>, Option<String>);

pub fn read_wrapper(wrapper_path: &Path) -> Result<Option<WrapperVars>, AirportError> {
    let text = match fs::read_to_string(wrapper_path) {
        Ok(t) => t,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(io_err_at("open", wrapper_path, err)),
    };
    Ok(Some((
        read_wrapper_var(&text, SERVER_URL_FILE_ENV).filter(|v| !v.is_empty()),
        read_wrapper_var(&text, "AIRPORT_HOME").filter(|v| !v.is_empty()),
    )))
}
/// True when `candidate` resolves inside (or equal to) `parent_real`, following symlinks
/// on the nearest existing ancestor.
pub fn is_inside(parent_real: &Path, candidate: &Path) -> bool {
    let mut tail = Vec::new();
    let mut cur = candidate;
    while !cur.exists() {
        let Some(name) = cur.file_name() else {
            break;
        };
        tail.push(name.to_os_string());
        let Some(parent) = cur.parent() else {
            break;
        };
        cur = parent;
    }
    let mut resolved = fs::canonicalize(cur).unwrap_or_else(|_| cur.to_path_buf());
    for part in tail.into_iter().rev() {
        resolved.push(part);
    }
    resolved.starts_with(parent_real)
}

fn resolve_user_home(env: &dyn Env, user_home: Option<&Path>) -> Result<PathBuf, AirportError> {
    env.get("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| user_home.map(Path::to_path_buf))
        .or_else(auth::user_home_dir)
        .ok_or_else(|| AirportError::new("cannot locate user home directory"))
}

/// The server's default home folder under `HOME` (ignoring `AIRPORT_SERVER_HOME` and
/// `XDG_STATE_HOME`), matching `defaultServerHome` in `core/host/server-env.ts`.
pub fn default_server_home(
    env: &dyn Env,
    user_home: Option<&Path>,
    cwd: &Path,
) -> Result<PathBuf, AirportError> {
    Ok(agent_default_server_home(
        &resolve_user_home(env, user_home)?,
        cwd,
    ))
}

/// Resolves the server home matching `serverHome` in `core/host/server-env.ts`
/// (`AIRPORT_SERVER_HOME`, else `$XDG_STATE_HOME/airport-server`, else `default_server_home`),
/// sharing `server_agent::server_home_from_env`.
pub fn server_home(
    env: &dyn Env,
    user_home: Option<&Path>,
    cwd: &Path,
) -> Result<PathBuf, AirportError> {
    Ok(server_home_from_env(
        env,
        &resolve_user_home(env, user_home)?,
        cwd,
    ))
}

pub fn which_in_path(name: &str, path_env: Option<&str>, cwd: &Path) -> Option<PathBuf> {
    let paths = path_env?;
    for dir in paths.split(':').filter(|d| !d.is_empty()) {
        let candidate = resolve_path(cwd, &Path::new(dir).join(name));
        if !candidate.is_absolute() {
            continue;
        }
        if let Ok(meta) = fs::metadata(&candidate)
            && meta.is_file()
            && (meta.permissions().mode() & 0o111 != 0)
        {
            return Some(candidate);
        }
    }
    None
}

fn is_checkout_root(dir: &Path) -> bool {
    dir.join("herdr-views/keeper/main.js").is_file() && dir.join("program/cli/cli.ts").is_file()
}

pub fn resolve_checkout_source(exe: Option<&Path>) -> Result<PathBuf, AirportError> {
    if let Some(raw) = exe {
        let resolved = fs::canonicalize(raw).unwrap_or_else(|_| raw.to_path_buf());
        // Only accept `<checkout>/target/<profile>/<exe>` or `<checkout>/target/<triple>/<profile>/<exe>`.
        let profile_dir = resolved.parent();
        let candidates = [
            profile_dir.and_then(Path::parent),
            profile_dir.and_then(Path::parent).and_then(Path::parent),
        ];
        for target_dir in candidates.into_iter().flatten() {
            if target_dir.file_name().and_then(|n| n.to_str()) == Some("target")
                && let Some(checkout) = target_dir.parent()
                && is_checkout_root(checkout)
            {
                return Ok(checkout.to_path_buf());
            }
        }
    }
    Err(AirportError::new(
        "airport install: must be run from a checkout",
    ))
}

pub fn copy_file(
    from: &Path,
    to_dir: &Path,
    written: &mut Vec<PathBuf>,
) -> Result<(), AirportError> {
    fs::create_dir_all(to_dir).map_err(|e| io_err_at("mkdir", to_dir, e))?;
    let name = from
        .file_name()
        .ok_or_else(|| AirportError::new(format!("missing file name: {}", from.display())))?;
    let to = to_dir.join(name);
    if let Ok(meta) = fs::symlink_metadata(&to)
        && meta.file_type().is_symlink()
    {
        fs::remove_file(&to).map_err(|e| io_err_at("unlink", &to, e))?;
    }
    fs::copy(from, &to).map_err(|e| io_err_at("copyfile", from, e))?;
    written.push(to);
    Ok(())
}

pub fn copy_tree(
    source: &Path,
    program: &Path,
    folder: &str,
    wanted: &dyn Fn(&str) -> bool,
    written: &mut Vec<PathBuf>,
) -> Result<(), AirportError> {
    let dir = source.join(folder);
    for entry in fs::read_dir(&dir).map_err(|e| io_err_at("scandir", &dir, e))? {
        let entry = entry.map_err(|e| io_err_at("scandir", &dir, e))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == "tests" || name == "node_modules" {
            continue;
        }
        let rel = format!("{folder}/{name}");
        let ft = entry
            .file_type()
            .map_err(|e| io_err_at("lstat", &entry.path(), e))?;
        if ft.is_dir() {
            copy_tree(source, program, &rel, wanted, written)?;
        } else if ft.is_file() && wanted(&rel) {
            let to_dir = program.join(Path::new(&rel).parent().unwrap_or(Path::new("")));
            copy_file(&source.join(&rel), &to_dir, written)?;
        }
    }
    Ok(())
}

pub fn stage_executable(src: &Path, dst: &Path) -> Result<(), AirportError> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| io_err_at("mkdir", parent, e))?;
    }
    let mut staged_os = dst.as_os_str().to_os_string();
    staged_os.push(format!(".new-{}", std::process::id()));
    let staged = PathBuf::from(staged_os);
    let res = fs::copy(src, &staged)
        .map_err(|e| io_err_at("copyfile", src, e))
        .and_then(|_| {
            fs::set_permissions(&staged, fs::Permissions::from_mode(0o755))
                .map_err(|e| io_err_at("chmod", &staged, e))
        })
        .and_then(|()| fs::rename(&staged, dst).map_err(|e| io_err_at("rename", dst, e)));
    if res.is_err() {
        let _ = fs::remove_file(&staged);
    }
    res
}

pub fn sweep_stray_files(dir: &Path, kept: &HashSet<PathBuf>) -> Result<(), AirportError> {
    for entry in fs::read_dir(dir).map_err(|e| io_err_at("scandir", dir, e))? {
        let entry = entry.map_err(|e| io_err_at("scandir", dir, e))?;
        let path = entry.path();
        let ft = entry
            .file_type()
            .map_err(|e| io_err_at("lstat", &path, e))?;
        if ft.is_dir() {
            sweep_stray_files(&path, kept)?;
        } else if !kept.contains(&path) {
            fs::remove_file(&path).map_err(|e| io_err_at("unlink", &path, e))?;
        }
    }
    Ok(())
}

pub fn link_into_bin(
    bin_dir: &Path,
    wrapper: &Path,
    env: &dyn Env,
    cwd: &Path,
    notes: &mut Vec<String>,
) {
    let link = bin_dir.join("airport");
    let link_res: io::Result<()> = (|| {
        match fs::symlink_metadata(&link) {
            Err(err) if err.kind() == ErrorKind::NotFound => {
                fs::create_dir_all(bin_dir)?;
                symlink(wrapper, &link)?;
                notes.push(format!(
                    "Linked {} to {}.",
                    link.display(),
                    wrapper.display()
                ));
            }
            Err(err) => return Err(err),
            Ok(meta) => {
                let is_link = meta.file_type().is_symlink();
                if !is_link || fs::read_link(&link).ok().as_deref() != Some(wrapper) {
                    let desc = if is_link {
                        let target = fs::read_link(&link)?;
                        format!("a link to {}", target.display())
                    } else {
                        "not a link".to_string()
                    };
                    notes.push(format!(
                        "{} is {desc}: left as it is; this airport runs as {}",
                        link.display(),
                        wrapper.display()
                    ));
                }
            }
        }
        Ok(())
    })();
    if let Err(err) = link_res {
        notes.push(format!(
            "could not link {}: {err}; this airport runs as {}",
            link.display(),
            wrapper.display()
        ));
    }

    let resolved_bin = resolve_path(cwd, bin_dir);
    let on_path = env
        .get("PATH")
        .unwrap_or_default()
        .split(':')
        .any(|entry| resolve_path(cwd, Path::new(entry)) == resolved_bin);
    if !on_path {
        notes.push(format!(
            "{} is not on PATH: add it to your shell's PATH, or run {}",
            bin_dir.display(),
            wrapper.display()
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_env::env_of;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_root() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "airport-install-support-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(&dir).unwrap()
    }

    #[test]
    fn quote_and_read_wrapper_round_trip_single_quotes_and_server_home_precedence() {
        let val = "/tmp/her dr's/srv'home/server.url";
        let text = format!(
            "export AIRPORT_SERVER_URL_FILE={} AIRPORT_HOME={}\n",
            quote_shell(val),
            quote_shell("/tmp/state's")
        );
        assert_eq!(
            read_wrapper_var(&text, SERVER_URL_FILE_ENV).as_deref(),
            Some(val)
        );
        assert_eq!(
            read_wrapper_var(&text, "AIRPORT_HOME").as_deref(),
            Some("/tmp/state's")
        );

        // server_home ignores AIRPORT_SERVER_URL_FILE and follows AIRPORT_SERVER_HOME > XDG_STATE_HOME > HOME.
        let cwd = Path::new("/work");
        let env1 = env_of(&[
            ("HOME", "/u"),
            ("XDG_STATE_HOME", "/xdg"),
            (crate::http::SERVER_HOME_ENV, " /srv "),
            (SERVER_URL_FILE_ENV, "/ignored/server.url"),
        ]);
        assert_eq!(
            server_home(&env1, None, cwd).unwrap(),
            PathBuf::from("/srv")
        );
        let env2 = env_of(&[("HOME", "/u"), ("XDG_STATE_HOME", "/xdg")]);
        assert_eq!(
            server_home(&env2, None, cwd).unwrap(),
            PathBuf::from("/xdg/airport-server")
        );
        assert_eq!(
            default_server_home(&env2, None, cwd).unwrap(),
            PathBuf::from("/u/.local/state/airport-server")
        );

        // which_in_path resolves relative PATH entries against cwd; read_wrapper returns Err on unreadable file.
        let root = temp_root();
        let rel_bin = root.join("rel-bin");
        fs::create_dir_all(&rel_bin).unwrap();
        let tool = rel_bin.join("fake-tool");
        fs::write(&tool, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            which_in_path("fake-tool", Some("./rel-bin"), &root),
            Some(tool)
        );

        let missing = root.join("no-wrapper");
        assert_eq!(read_wrapper(&missing).unwrap(), None);
        let unreadable = root.join("unreadable-wrapper");
        fs::write(&unreadable, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o000)).unwrap();
        let err = read_wrapper(&unreadable).unwrap_err();
        fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(err.message.contains("open"));
        assert!(err.message.contains(&unreadable.display().to_string()));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn link_into_bin_handles_create_idempotent_conflicts_unwritable_and_path_checks() {
        let root = temp_root();
        let wrapper = root.join("airport/airport");
        fs::create_dir_all(wrapper.parent().unwrap()).unwrap();
        fs::write(&wrapper, "#!/bin/sh\n").unwrap();
        let bin = root.join("a/b/bin");
        let link = bin.join("airport");

        let run = |b: &Path, path_env: &str| {
            let mut notes = Vec::new();
            link_into_bin(
                b,
                &wrapper,
                &env_of(&[("PATH", path_env)]),
                &root,
                &mut notes,
            );
            notes
        };

        assert_eq!(
            run(&bin, &format!("/usr/bin:{}", bin.display())),
            vec![format!(
                "Linked {} to {}.",
                link.display(),
                wrapper.display()
            )]
        );
        assert!(run(&bin, &format!("/usr/bin:{}/../bin", bin.display())).is_empty());
        assert_eq!(
            run(&bin, "/usr/bin"),
            vec![format!(
                "{} is not on PATH: add it to your shell's PATH, or run {}",
                bin.display(),
                wrapper.display()
            )]
        );

        fs::remove_file(&link).unwrap();
        symlink("/somewhere/else", &link).unwrap();
        assert_eq!(
            run(&bin, &bin.to_string_lossy()),
            vec![format!(
                "{} is a link to /somewhere/else: left as it is; this airport runs as {}",
                link.display(),
                wrapper.display()
            )]
        );

        fs::remove_file(&link).unwrap();
        fs::write(&link, "mine").unwrap();
        assert_eq!(
            run(&bin, &bin.to_string_lossy()),
            vec![format!(
                "{} is not a link: left as it is; this airport runs as {}",
                link.display(),
                wrapper.display()
            )]
        );

        let bad_bin = root.join("not-a-dir");
        fs::write(&bad_bin, "x").unwrap();
        let notes = run(&bad_bin, &bad_bin.to_string_lossy());
        assert_eq!(notes.len(), 1);
        assert!(notes[0].starts_with(&format!(
            "could not link {}: ",
            bad_bin.join("airport").display()
        )));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_checkout_source_finds_exe_ancestor_and_refuses_non_checkout() {
        let root = temp_root();
        let outside = root.join("bin/airport");
        assert_eq!(
            resolve_checkout_source(Some(&outside)).unwrap_err().message,
            "airport install: must be run from a checkout"
        );
        assert_eq!(
            resolve_checkout_source(None).unwrap_err().message,
            "airport install: must be run from a checkout"
        );

        let checkout = root.join("repo");
        for rel in ["herdr-views/keeper/main.js", "program/cli/cli.ts"] {
            let p = checkout.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, "// fixture\n").unwrap();
        }
        let exe = checkout.join("target/debug/airport");
        assert_eq!(resolve_checkout_source(Some(&exe)).unwrap(), checkout);

        // Never walk past `target/` into an ancestor directory.
        let planted = checkout.join("other/debug/airport");
        assert_eq!(
            resolve_checkout_source(Some(&planted)).unwrap_err().message,
            "airport install: must be run from a checkout"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
