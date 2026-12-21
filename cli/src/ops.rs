//! Shared tower lookup helpers.

use crate::AirportError;
use crate::http::{HttpClient, Transport};
use airport_machine::Clock;
use airport_machine::text::encode_segment;
use airport_protocol::{Tower, TowerListResponse};

/// Returns the attached Herdr workspace id for `tower`, if any.
pub fn workspace_of(tower: &Tower) -> Option<&str> {
    tower.workspace_id.as_deref()
}

/// Resolves the active tower attached to `ws`.
pub fn resolve_tower_for_workspace<T: Transport, C: Clock>(
    c: &HttpClient<T, C>,
    ws: &str,
) -> Result<Option<Tower>, AirportError> {
    let p = format!("/api/v1/towers?workspace_id={}", encode_segment(ws));
    let r: TowerListResponse = c
        .request_json("GET", &p, true)
        .map_err(|e| AirportError::new(e.message))?;
    Ok(r.towers
        .into_iter()
        .find(|t| t.workspace_id.as_deref() == Some(ws)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_of_returns_attached_workspace_id() {
        for (id, ws, want) in [
            ("tw_1", Some("ws-1"), Some("ws-1")),
            ("tw_1", None, None),
            ("sp1", None, None),
        ] {
            let t: Tower = serde_json::from_value(serde_json::json!({
                "id": id, "place_key": "/r", "place_path": "/r", "repo_label": "r",
                "controller_terminal_key": null, "ended_at": null, "reports_enabled": false,
                "created_at": 0, "workspace_id": ws
            }))
            .unwrap();
            assert_eq!(workspace_of(&t), want);
        }
    }
}
