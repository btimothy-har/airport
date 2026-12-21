//! Tower display label helper.

use airport_protocol::Tower;
use std::path::Path;

pub(crate) fn tower_label(tower: &Tower) -> Option<&str> {
    tower
        .label
        .as_deref()
        .or(tower.repo_label.as_deref())
        .or_else(|| Path::new(&tower.place_path).file_name()?.to_str())
}
