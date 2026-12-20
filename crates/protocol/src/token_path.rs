use std::path::{Path, PathBuf};

/// Resolved path to the person's bootstrap `human-token` file and whether it came from an explicit
/// `AIRPORT_ADMIN_TOKEN_FILE` override.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HumanTokenResolution {
    pub path: PathBuf,
    pub is_explicit_override: bool,
}

fn resolve_abs(path: PathBuf, cwd: Option<&Path>) -> Result<PathBuf, String> {
    if path.is_absolute() {
        return Ok(path);
    }
    let base = match cwd {
        Some(dir) => dir.to_path_buf(),
        None => std::env::current_dir().map_err(|e| format!("current_dir: {e}"))?,
    };
    Ok(base.join(path))
}

/// Resolves the canonical `human-token` location shared by `airport-server`, `airport install`,
/// `airport server-agent`, and plain-terminal `airport` host operations:
///
/// 1. `AIRPORT_ADMIN_TOKEN_FILE` when set and non-blank (`is_explicit_override = true`).
/// 2. `$XDG_CONFIG_HOME/airport/human-token` when `XDG_CONFIG_HOME` is set and non-blank.
/// 3. `$HOME/.config/airport/human-token`, allowed only when `server_home` is `None` or equals
///    `$HOME/.local/state/airport-server`.
pub fn resolve_human_token_path(
    admin_token_file: Option<&str>,
    xdg_config_home: Option<&str>,
    user_home: Option<&Path>,
    cwd: Option<&Path>,
    server_home: Option<&Path>,
) -> Result<HumanTokenResolution, String> {
    if let Some(raw) = admin_token_file.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(HumanTokenResolution {
            path: resolve_abs(PathBuf::from(raw), cwd)?,
            is_explicit_override: true,
        });
    }
    if let Some(raw) = xdg_config_home.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(HumanTokenResolution {
            path: resolve_abs(PathBuf::from(raw), cwd)?
                .join("airport")
                .join("human-token"),
            is_explicit_override: false,
        });
    }
    let home = user_home
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| {
            "AIRPORT_ADMIN_TOKEN_FILE, XDG_CONFIG_HOME, or HOME must be set".to_string()
        })?;
    if let Some(srv) = server_home {
        let default_home = home.join(".local/state/airport-server");
        if srv != default_home {
            return Err(format!(
                "server home {} is not ~/.local/state/airport-server; set AIRPORT_ADMIN_TOKEN_FILE or XDG_CONFIG_HOME to tell airport-server where to read/write human-token",
                srv.display()
            ));
        }
    }
    Ok(HumanTokenResolution {
        path: home.join(".config").join("airport").join("human-token"),
        is_explicit_override: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_explicit_xdg_default_and_refuses_custom_home_without_override() {
        let home = Path::new("/u/person");
        let cwd = Path::new("/u/work");
        let default_srv = home.join(".local/state/airport-server");
        let custom_srv = Path::new("/u/custom-srv");

        let explicit = resolve_human_token_path(
            Some("rel/tok"),
            Some("/u/xdg"),
            Some(home),
            Some(cwd),
            Some(custom_srv),
        )
        .unwrap();
        assert_eq!(
            explicit,
            HumanTokenResolution {
                path: PathBuf::from("/u/work/rel/tok"),
                is_explicit_override: true,
            }
        );

        let xdg = resolve_human_token_path(
            Some("  "),
            Some("/u/xdg"),
            Some(home),
            Some(cwd),
            Some(custom_srv),
        )
        .unwrap();
        assert_eq!(
            xdg,
            HumanTokenResolution {
                path: PathBuf::from("/u/xdg/airport/human-token"),
                is_explicit_override: false,
            }
        );

        let def = resolve_human_token_path(None, None, Some(home), Some(cwd), Some(&default_srv))
            .unwrap();
        assert_eq!(
            def,
            HumanTokenResolution {
                path: PathBuf::from("/u/person/.config/airport/human-token"),
                is_explicit_override: false,
            }
        );

        let err = resolve_human_token_path(None, None, Some(home), Some(cwd), Some(custom_srv))
            .unwrap_err();
        assert!(err.contains("AIRPORT_ADMIN_TOKEN_FILE"));
        assert!(err.contains("XDG_CONFIG_HOME"));
    }
}
