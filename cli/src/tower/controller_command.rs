//! Workspace folder resolution for the CLI's tower commands.

use crate::AirportError;
use crate::herdr::hc_json;
use airport_machine::controller::{ControllerFolder, resolve_controller_folder};
use airport_machine::herdr_app::AppSpace;
use airport_machine::run::CommandRunner;
use serde::Deserialize;
use std::path::Path;

#[derive(Deserialize)]
struct TerminalCwdInfo {
    cwd: String,
    #[serde(default)]
    foreground: Option<ForegroundCwd>,
}

#[derive(Deserialize)]
struct ForegroundCwd {
    #[serde(default)]
    cwd: Option<String>,
}

/// Where the workspace's controller starts: the main checkout of the repository `terminal` is in
/// (or the workspace's first terminal when `terminal` is `None`), else that folder.
pub fn controller_folder(
    runner: &dyn CommandRunner,
    user_home: &Path,
    space: &AppSpace,
    terminal: Option<&str>,
) -> Result<ControllerFolder, AirportError> {
    let target = terminal.or_else(|| {
        space
            .tabs
            .first()
            .and_then(|t| t.terminals.first())
            .map(|e| e.terminal.as_str())
    });
    let mut start = space.folder.clone();
    if let Some(term) = target
        && let Ok(info) = hc_json::<TerminalCwdInfo>(runner, &["get", term, "--json"])
    {
        let fg = info
            .foreground
            .and_then(|f| f.cwd)
            .filter(|s| !s.is_empty());
        start = fg.unwrap_or(info.cwd);
    }
    resolve_controller_folder(&start, runner, user_home).map_err(AirportError::new)
}
