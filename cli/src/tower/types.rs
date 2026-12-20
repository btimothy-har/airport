//! Herdr workspace shape returned by `herdr-app ls`, matching `program/tower/types.ts`.

use serde::Deserialize;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct AppTerminal {
    pub terminal: String,
    pub pane: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct AppTab {
    pub id: String,
    pub name: String,
    pub terminals: Vec<AppTerminal>,
}

fn present_machine<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct AppSpace {
    pub id: String,
    pub folder: String,
    /// `Some(None)` = explicit JSON `null` (local); `None` = omitted; `Some(Some(m))` = remote.
    #[serde(default, deserialize_with = "present_machine")]
    pub machine: Option<Option<String>>,
    #[serde(default)]
    pub tabs: Vec<AppTab>,
    #[serde(default)]
    pub active: bool,
}

impl AppSpace {
    /// True only when Herdr explicitly reported `"machine": null`, matching TS `space.machine === null`.
    pub fn is_local_machine(&self) -> bool {
        matches!(self.machine, Some(None))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct SpacesResponse {
    pub spaces: Vec<AppSpace>,
}
