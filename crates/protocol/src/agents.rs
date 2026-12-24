pub use crate::ids::{AgentId, AgentKind, Callsign, FlightId, FlightStatus, SessionId};
use serde::{Deserialize, Serialize};
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum FlightEffort {
    Lo,
    Med,
    Hi,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlaceRef {
    pub key: String,
    pub label: String,
    pub main: String,
    #[serde(default)]
    pub folder: Option<bool>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum WorkingCopyKind {
    #[default]
    Full,
    Partial,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct WorkingCopyRecord {
    pub kind: WorkingCopyKind,
    pub path: String,
    pub branch: String,
    pub base: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subfolder: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct FlightRecord {
    pub id: FlightId,
    pub callsign: Callsign,
    pub pilot_agent_id: AgentId,
    #[serde(default)]
    pub status: FlightStatus,
    #[serde(default)]
    pub closed_at: Option<i64>,
    pub title: String,
    pub charter: String,
    pub repo: PlaceRef,
    #[serde(default)]
    pub effort: Option<FlightEffort>,
    pub terminal: String,
    pub launched: i64,
    pub copy: WorkingCopyRecord,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct UpsertFlightRequest {
    pub callsign: Callsign,
    pub title: String,
    pub charter: String,
    pub repo: PlaceRef,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<FlightEffort>,
    pub terminal: String,
    pub launched: i64,
    pub copy: WorkingCopyRecord,
}

impl FlightRecord {
    pub fn to_upsert(&self) -> UpsertFlightRequest {
        UpsertFlightRequest {
            callsign: self.callsign.clone(),
            title: self.title.clone(),
            charter: self.charter.clone(),
            repo: self.repo.clone(),
            effort: self.effort,
            terminal: self.terminal.clone(),
            launched: self.launched,
            copy: self.copy.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct FlightListResponse {
    pub flights: Vec<FlightRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ControllerRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<AgentId>,
    pub terminal: String,
    pub tab: String,
    pub since: i64,
    pub launched: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct AgentRecord {
    pub id: AgentId,
    pub tower_id: String,
    #[serde(default)]
    pub flight_id: Option<FlightId>,
    pub kind: AgentKind,
    pub created_at: i64,
    pub present: bool,
    pub since: i64,
    #[serde(default)]
    pub current_session_id: Option<SessionId>,
    #[serde(default)]
    pub terminal: Option<String>,
    #[serde(default)]
    pub tab: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct AgentListResponse {
    pub agents: Vec<AgentRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct CreateAgentRequest {
    pub kind: AgentKind,
    #[serde(default)]
    pub flight_id: Option<FlightId>,
    #[serde(default)]
    pub terminal: Option<String>,
    #[serde(default)]
    pub tab: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct Tower {
    pub id: String,
    pub place_key: String,
    pub label: String,
    pub created_at: i64,
    #[serde(default)]
    pub ended_at: Option<i64>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub space_folder: Option<String>,
    #[serde(default)]
    pub repo: Option<PlaceRef>,
    pub reports_enabled: bool,
    #[serde(default)]
    pub controller_checkout_path: Option<String>,
    #[serde(default)]
    pub controller: Option<ControllerRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TowerListResponse {
    pub towers: Vec<Tower>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct EndTowerResponse {
    pub tower: Tower,
    pub ended: bool,
    pub released_tickets: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct SessionRecord {
    pub key: String,
    pub terminal: String,
    pub worktree: Option<String>,
    pub omp_session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct SessionListResponse {
    pub sessions: Vec<SessionRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct FolderClaim {
    pub place_key: String,
    pub tower_id: String,
    pub token_id: String,
    pub claimed_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct FolderClaimListResponse {
    pub claims: Vec<FolderClaim>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct FolderClaimHolder {
    pub place_key: String,
    pub tower_id: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct FolderClaimConflictResponse {
    pub error: String,
    pub message: String,
    pub claim: FolderClaimHolder,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct CreateTowerRequest {
    pub place_key: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub reports_enabled: Option<bool>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub space_folder: Option<String>,
    #[serde(default)]
    pub repo: Option<PlaceRef>,
    #[serde(default)]
    pub controller: Option<ControllerRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct UpdateTowerRequest {
    #[serde(default)]
    pub space_folder: Option<String>,
    #[serde(default)]
    pub repo: Option<PlaceRef>,
    #[serde(default)]
    pub controller: Option<ControllerRecord>,
    #[serde(default)]
    pub reports_enabled: Option<bool>,
    #[serde(
        default,
        deserialize_with = "deserialize_workspace_patch",
        skip_serializing_if = "Option::is_none"
    )]
    pub workspace_id: Option<Option<String>>,
}

fn deserialize_workspace_patch<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ConnectionRecord {
    pub connection_id: u64,
    pub token_id: String,
    pub role: crate::TokenRole,
    pub tower_id: Option<String>,
    pub flight_id: Option<FlightId>,
    pub terminal_key: Option<String>,
    pub session_key: Option<String>,
    pub connected_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ConnectionListResponse {
    pub connections: Vec<ConnectionRecord>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum SessionPresence {
    Live,
    Ended,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum SessionEndedReason {
    ProcessGone,
    Replaced,
    Closed,
    TowerEnded,
    Switched,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum SessionActivity {
    Working,
    Idle,
    Blocked,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum InboxCondition {
    Ended,
    Blocked,
    Error,
    Unregistered,
    Held,
    Idle,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TowerStatusTicketRef {
    pub id: i64,
    pub title: String,
    pub state: crate::TicketState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assigned_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TowerStatusPlanSummary {
    pub id: i64,
    pub state: crate::plans::PlanState,
    pub holds: i64,
    pub active_step: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TowerStatusFlight {
    pub id: FlightId,
    pub callsign: Callsign,
    pub title: String,
    pub terminal: String,
    pub effort: Option<FlightEffort>,
    pub launched: i64,
    pub repo: PlaceRef,
    pub copy: WorkingCopyRecord,
    pub presence: Option<SessionPresence>,
    pub run_id: Option<String>,
    pub worktree: Option<String>,
    pub omp_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_file: Option<String>,
    pub presence_changed_at: Option<i64>,
    pub activity: Option<SessionActivity>,
    pub activity_changed_at: Option<i64>,
    pub condition: Option<InboxCondition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hold_number: Option<i64>,
    pub plan: Option<TowerStatusPlanSummary>,
    pub holds: Vec<TowerStatusTicketRef>,
    pub assigned: Vec<TowerStatusTicketRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TowerStatusQueue {
    pub ready: Vec<TowerStatusTicketRef>,
    pub fresh: Vec<TowerStatusTicketRef>,
    pub done: Vec<TowerStatusTicketRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TowerStatusResponse {
    pub tower_id: String,
    pub label: Option<String>,
    pub place_key: String,
    pub place_path: String,
    pub server_commit: String,
    pub controller_presence: Option<SessionPresence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<crate::PlaceSettings>,
    pub flights: Vec<TowerStatusFlight>,
    pub queue: TowerStatusQueue,
}

#[cfg(test)]
mod tests {
    use super::{Tower, UpdateTowerRequest, WorkingCopyKind, WorkingCopyRecord};

    #[test]
    fn update_tower_workspace_id_omitted_vs_null_round_trips() {
        let omitted = UpdateTowerRequest {
            space_folder: None,
            repo: None,
            controller: None,
            workspace_id: None,
            reports_enabled: None,
        };
        let omitted_val = serde_json::to_value(&omitted).unwrap();
        assert!(omitted_val.get("workspace_id").is_none(), "{omitted_val}");
        let back: UpdateTowerRequest = serde_json::from_value(omitted_val).unwrap();
        assert_eq!(back.workspace_id, None);

        let cleared = UpdateTowerRequest {
            workspace_id: Some(None),
            ..omitted
        };
        let cleared_val = serde_json::to_value(&cleared).unwrap();
        assert_eq!(
            cleared_val.get("workspace_id"),
            Some(&serde_json::Value::Null)
        );
        let back: UpdateTowerRequest = serde_json::from_value(cleared_val).unwrap();
        assert_eq!(back.workspace_id, Some(None));
    }

    #[test]
    fn working_copy_record_ignores_unknown_fields_and_omits_them() {
        for raw in [
            r#"{"kind":"full","path":"/w","branch":"wt/1","base":"main","custom":null}"#,
            r#"{"kind":"full","path":"/w","branch":"wt/1","base":"main","custom":"cmd","extra":123}"#,
        ] {
            let rec: WorkingCopyRecord = serde_json::from_str(raw).unwrap();
            assert_eq!(rec.kind, WorkingCopyKind::Full);
            assert_eq!(rec.path, "/w");
            assert_eq!(rec.branch, "wt/1");
            assert_eq!(rec.base, "main");
            let out = serde_json::to_value(&rec).unwrap();
            assert!(out.get("custom").is_none(), "{out}");
            assert!(out.get("extra").is_none(), "{out}");
        }
    }

    #[test]
    fn tower_controller_checkout_path_defaults_to_none_and_round_trips() {
        let without_field = r#"{
            "id": "tw_1",
            "place_key": "/repo",
            "label": "repo",
            "created_at": 1000,
            "reports_enabled": false
        }"#;
        let decoded: Tower = serde_json::from_str(without_field).unwrap();
        assert_eq!(decoded.controller_checkout_path, None);

        let with_path = Tower {
            controller_checkout_path: Some("/wt/repo/controller-tw_1".into()),
            ..decoded
        };
        let json = serde_json::to_value(&with_path).unwrap();
        assert_eq!(
            json.get("controller_checkout_path"),
            Some(&serde_json::Value::String(
                "/wt/repo/controller-tw_1".into()
            ))
        );
        let round_tripped: Tower = serde_json::from_value(json).unwrap();
        assert_eq!(
            round_tripped.controller_checkout_path.as_deref(),
            Some("/wt/repo/controller-tw_1")
        );
    }
}
