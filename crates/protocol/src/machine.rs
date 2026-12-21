use crate::agents::{FlightEffort, FlightRecord};
use crate::deliveries::WaitOutcome;
use crate::plans::{Plan, PlanAnswerAction};
use serde::{Deserialize, Serialize};

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct OpenTowerRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    #[serde(default = "default_true")]
    #[cfg_attr(feature = "openapi", schema(default = true))]
    pub restore: bool,
}

impl Default for OpenTowerRequest {
    fn default() -> Self {
        Self {
            workspace_id: None,
            folder: None,
            restore: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct OpenTowerResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tower_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
    pub created: bool,
    pub plain_omp: bool,
    pub text: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ReconcileTowerRequest {
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ReconcileTowerResponse {
    pub dry_run: bool,
    pub checked_flights: i64,
    pub ended_sessions: Vec<String>,
    pub released_tickets: Vec<i64>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct NewFlightRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub title: String,
    pub charter: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<FlightEffort>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct NewFlightResponse {
    pub flight: FlightRecord,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct StartFlightResponse {
    pub flight: FlightRecord,
    pub remade_copy: bool,
    pub released_tickets: Vec<i64>,
    pub unclaimed_assigned_tickets: Vec<i64>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct CloseFlightResponse {
    pub flight_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patch_path: Option<String>,
    pub released_tickets: Vec<i64>,
    pub unclaimed_assigned_tickets: Vec<i64>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ParkFlightResponse {
    pub terminal: String,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum MachineSessionKind {
    Controller,
    Listed,
    Earlier,
    Closed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct MachineSessionEntry {
    pub name: String,
    pub kind: MachineSessionKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub tower_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub omp_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_file: Option<String>,
    pub held_tickets: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct MachineSessionsResponse {
    pub sessions: Vec<MachineSessionEntry>,
    pub more: i64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct SendMessageRequest {
    pub to: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct SendMessageResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<WaitOutcome>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct AssignFlightRequest {
    pub ticket: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "openapi", schema(max_length = 2000))]
    pub text: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct AssignFlightResponse {
    pub recorded: bool,
    pub sent_back: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<WaitOutcome>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct AnswerPlanRequest {
    pub action: PlanAnswerAction,
    pub holds: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "openapi", schema(max_length = 2000))]
    pub words: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct AnswerPlanResponse {
    pub plan: Plan,
    pub delivered: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<WaitOutcome>,
    pub text: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn machine_requests_apply_defaults_and_omit_none_fields() {
        let reconcile: ReconcileTowerRequest = serde_json::from_str("{}").expect("empty object");
        assert!(!reconcile.dry_run);

        let empty_open: OpenTowerRequest = serde_json::from_str("{}").expect("empty open");
        assert_eq!(empty_open.workspace_id, None);
        assert_eq!(empty_open.folder, None);
        assert!(empty_open.restore);

        let open = OpenTowerRequest {
            workspace_id: None,
            folder: Some("/work/repo".into()),
            restore: false,
        };
        let open_json = serde_json::to_value(&open).expect("serialize open");
        assert_eq!(
            open_json,
            serde_json::json!({ "folder": "/work/repo", "restore": false })
        );
        let new_flight = NewFlightRequest {
            id: None,
            title: "Build contract".into(),
            charter: "Add shared types".into(),
            repo: None,
            effort: Some(FlightEffort::Med),
        };
        let new_json = serde_json::to_value(&new_flight).expect("serialize new_flight");
        assert_eq!(
            new_json,
            serde_json::json!({
                "title": "Build contract",
                "charter": "Add shared types",
                "effort": "med",
            })
        );

        let answer = AnswerPlanRequest {
            action: PlanAnswerAction::Approve,
            holds: 2,
            words: None,
        };
        let answer_json = serde_json::to_value(&answer).expect("serialize answer");
        assert_eq!(
            answer_json,
            serde_json::json!({ "action": "approve", "holds": 2 })
        );

        let entry = MachineSessionEntry {
            name: "falcon-10".into(),
            kind: MachineSessionKind::Earlier,
            title: None,
            tower_id: "tw_0123456789abcdef".into(),
            terminal: None,
            worktree: None,
            started_at: None,
            updated_at: None,
            omp_session_id: None,
            session_file: None,
            held_tickets: vec![42],
        };
        let entry_json = serde_json::to_value(&entry).expect("serialize entry");
        assert_eq!(
            entry_json,
            serde_json::json!({
                "name": "falcon-10",
                "kind": "earlier",
                "tower_id": "tw_0123456789abcdef",
                "held_tickets": [42],
            })
        );
    }
}
