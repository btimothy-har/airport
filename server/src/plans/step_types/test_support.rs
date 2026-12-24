use crate::plans::contract::{
    Plan, PlanItem, PlanItemKind, PlanItemState, PlanState, PlanStep, PlanStepKind, PlanStepState,
    PlanText,
};
use crate::plans::seams::CheckPatches;

pub(super) fn sample_step(id: &str, kind: PlanStepKind) -> PlanStep {
    PlanStep {
        id: id.to_string(),
        kind,
        state: PlanStepState::Open,
        goal: format!("Deliver {id}"),
        criteria: vec![PlanText("Criterion A".to_string())],
        spec: None,
        start_tree: None,
        result: Some("Completed work and ran cargo test.".to_string()),
        dropped: None,
        started: Some(100),
        items: Vec::new(),
        check_state: None,
        checker_agent_id: None,
        patch: None,
        estimate_lines: None,
        size_noticed: false,
        looks: None,
        finished: None,
    }
}

pub(super) fn sample_plan(steps: Vec<PlanStep>) -> Plan {
    Plan {
        id: 7,
        flight_id: Some(airport_protocol::FlightId::new("fl_0000000000000001")),
        callsign: None,
        state: PlanState::Active,
        base: "feat/plan-checks".to_string(),
        filed: 100,
        closed: None,
        ended: None,
        hold: None,
        holds: 0,
        objectives: vec![PlanText("Objective Alpha".to_string())],
        tickets: vec![1],
        steps,
        log: Vec::new(),
    }
}

pub(super) fn sample_item(id: &str, kind: PlanItemKind, state: PlanItemState) -> PlanItem {
    PlanItem {
        id: id.to_string(),
        kind,
        title: format!("Item {id}"),
        evidence: format!("src/file.rs:{}", id.len()),
        state,
        history: Vec::new(),
        duplicate_of: None,
    }
}

pub(super) fn sample_patches() -> CheckPatches {
    CheckPatches {
        step_file: "/checks/step.patch".to_string(),
        whole_file: "/checks/whole.patch".to_string(),
        base_commit: "0a1b2c".to_string(),
        step_from_base: false,
    }
}
