//! Shared test builders for flight plan rules, checks, items, and store unit tests.

use crate::plans::contract::{
    CheckerFirstLookItem, CheckerFirstLookReport, CheckerLaterLookReport, CheckerLaterStatus,
    CheckerNewBlocking, CheckerReport, CreateFlightPlanRequest, NewFlightPlanStep, Plan,
    PlanItemAnswer, PlanItemDisposition, PlanItemKind, PlanStepKind, PlanText,
};
use crate::plans::rules::{end_flight_step, new_flight_plan, start_flight_step};
use crate::plans::seams::EndStepDecision;
use std::collections::BTreeMap;

pub fn build_step(id: &str, estimate_lines: Option<i64>) -> NewFlightPlanStep {
    NewFlightPlanStep {
        id: id.into(),
        kind: PlanStepKind::Build,
        goal: format!("Build {id}"),
        criteria: vec![PlanText("tests pass".into())],
        estimate_lines,
    }
}

pub fn design_step(id: &str) -> NewFlightPlanStep {
    NewFlightPlanStep {
        id: id.into(),
        kind: PlanStepKind::Design,
        goal: format!("Design {id}"),
        criteria: vec![PlanText("clear".into())],
        estimate_lines: None,
    }
}

pub fn single_build_plan(estimate_lines: Option<i64>) -> Plan {
    let req = CreateFlightPlanRequest {
        flight_id: airport_protocol::FlightId::new("fl_0000000000000001"),
        base: "main".into(),
        objectives: vec![PlanText("Ship single build".into())],
        tickets: vec![],
        steps: vec![build_step("build", estimate_lines)],
    };
    let p = new_flight_plan(req, 100).unwrap();
    start_flight_step(&p, "build", None, 110).unwrap().plan
}

pub fn start_check(plan: &Plan, step_id: &str, at: i64) -> Plan {
    match end_flight_step(plan, step_id, "ready".into(), at).unwrap() {
        EndStepDecision::StartCheck { plan, .. } => plan,
        other => panic!("expected StartCheck, got {other:?}"),
    }
}

pub fn ans(
    item: &str,
    disposition: PlanItemDisposition,
    places: &[&str],
    reason: Option<&str>,
    dup: Option<&str>,
) -> PlanItemAnswer {
    PlanItemAnswer {
        item: item.into(),
        disposition,
        places: places.iter().map(|p| (*p).into()).collect(),
        reason: reason.map(String::from),
        duplicate_of: dup.map(String::from),
    }
}

pub fn item(kind: PlanItemKind, title: &str, evidence: &str) -> CheckerFirstLookItem {
    CheckerFirstLookItem {
        kind,
        title: title.into(),
        evidence: evidence.into(),
    }
}

pub fn first_look(
    summary: &str,
    items: Vec<CheckerFirstLookItem>,
    estimates: BTreeMap<String, i64>,
) -> CheckerReport {
    CheckerReport::FirstLook(CheckerFirstLookReport {
        summary: summary.into(),
        items,
        estimates: Some(estimates),
    })
}

pub fn later_look(
    summary: &str,
    statuses: Vec<CheckerLaterStatus>,
    new_blocking: Vec<CheckerNewBlocking>,
) -> CheckerReport {
    CheckerReport::LaterLook(CheckerLaterLookReport {
        summary: summary.into(),
        statuses,
        new_blocking,
    })
}
