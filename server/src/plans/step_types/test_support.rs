use crate::plans::contract::{
    Plan, PlanItem, PlanItemKind, PlanItemState, PlanState, PlanStep, PlanStepKind, PlanStepState,
    PlanText,
};

pub(super) fn sample_step(id: &str, kind: PlanStepKind) -> PlanStep {
    PlanStep {
        id: id.to_string(),
        kind,
        state: PlanStepState::Open,
        goal: format!("Deliver {id}"),
        criteria: vec![PlanText("Criterion A".to_string())],
        spec: None,
        base_commit_at_start: None,
        start_tree: None,
        result: Some("Completed work and ran cargo test.".to_string()),
        dropped: None,
        fails: 0,
        holds_at: 2,
        started: Some(100),
        items: Vec::new(),
        check_state: None,
        patch: None,
        estimate_lines: None,
        looks: None,
        finished: None,
        checks: Vec::new(),
    }
}

pub(super) fn sample_plan(steps: Vec<PlanStep>) -> Plan {
    Plan {
        id: 7,
        omp_session_id: "sess_1".to_string(),
        flight_id: Some("flight-1".to_string()),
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
