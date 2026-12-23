pub use airport_protocol::{
    AnswerPlanItemsRequest, CheckerFirstLookItem, CheckerFirstLookReport, CheckerItemStatus,
    CheckerLaterLookReport, CheckerLaterStatus, CheckerNewBlocking, CheckerReport,
    EndPlanStepRequest, EndPlanStepResponse, EndStepOutcome, NewPlanStep, Plan, PlanAct,
    PlanActRequest, PlanActor, PlanAnswerAction, PlanBlockingItemView, PlanEnded, PlanHold,
    PlanHoldReason, PlanItem, PlanItemAnswer, PlanItemDisposition, PlanItemEvent,
    PlanItemHistoryEntry, PlanItemKind, PlanItemState, PlanLogEntry, PlanLogWhat, PlanState,
    PlanStep, PlanStepCheckState, PlanStepKind, PlanStepPatch, PlanStepState,
    PlanSuggestionItemView, PlanText, StartPlanStepRequest, StartPlanStepResponse,
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct NewFlightPlanStep {
    #[schema(pattern = "^[a-z0-9][a-z0-9-]*$")]
    pub id: String,
    pub kind: PlanStepKind,
    #[schema(min_length = 1, max_length = 4000)]
    pub goal: String,
    pub criteria: Vec<PlanText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 1)]
    pub estimate_lines: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CreateFlightPlanRequest {
    pub flight_id: airport_protocol::FlightId,
    #[schema(max_length = 4000)]
    pub base: String,
    #[schema(min_items = 1)]
    pub objectives: Vec<PlanText>,
    #[serde(default)]
    pub tickets: Vec<i64>,
    #[schema(min_items = 1)]
    pub steps: Vec<NewFlightPlanStep>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlanEventData {
    pub plan_id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flight_id: Option<airport_protocol::FlightId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callsign: Option<airport_protocol::Callsign>,
    pub state: PlanState,
    pub holds: i64,
}
