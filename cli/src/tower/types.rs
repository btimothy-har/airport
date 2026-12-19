//! Herdr workspace shape returned by `herdr-app ls`, matching `program/tower/types.ts`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppTerminal {
    pub terminal: String,
    pub pane: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppTab {
    pub id: String,
    pub name: String,
    pub terminals: Vec<AppTerminal>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppSpace {
    pub id: String,
    pub folder: String,
    #[serde(default)]
    pub machine: Option<String>,
    #[serde(default)]
    pub tabs: Vec<AppTab>,
}
