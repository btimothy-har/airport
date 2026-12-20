use super::*;
use crate::plan_format::plan_line;
use airport_protocol::{
    PlaceRef, Plan, PlanState, PlanStep, PlanStepKind, PlanStepState, WorkingCopyKind,
    WorkingCopyRecord,
};

fn sample_flight_view(id: &str, terminal: &str, session: StatusSession) -> FlightView {
    FlightView {
        id: id.into(),
        title: "Nightly export".into(),
        terminal: terminal.into(),
        effort: None,
        repo: PlaceRef {
            key: "/repo/.git".into(),
            label: "alpha".into(),
            main: "/repo".into(),
            folder: None,
        },
        copy: WorkingCopyRecord {
            kind: WorkingCopyKind::Full,
            path: "/wt/a".into(),
            branch: "wt/a".into(),
            base: "refs/heads/main".into(),
            subfolder: None,
            custom: None,
        },
        session,
        activity: Some("working".into()),
        worktree: Some("/wt/a".into()),
        omp: Some(format!("omp-{id}")),
        condition: None,
        session_file: None,
        plan_holds: None,
        plan: None,
        holds: vec![],
        given: vec![],
    }
}

#[test]
fn status_text_scrubs_bidi_in_plan_line_and_emits_one_plan_mark() {
    let plan = Plan {
        id: 1,
        omp_session_id: "omp-a".into(),
        state: PlanState::Active,
        base: "main".into(),
        filed: 1_000,
        closed: None,
        ended: None,
        hold: None,
        holds: 0,
        objectives: vec![airport_protocol::PlanText(
            "Export\u{001b}]0;owned\u{0007} \u{009b}2J \u{202e}now".into(),
        )],
        tickets: vec![10001],
        steps: vec![PlanStep {
            id: "build".into(),
            kind: PlanStepKind::Build,
            state: PlanStepState::Open,
            goal: "g".into(),
            criteria: vec![],
            spec: None,
            base_commit_at_start: None,
            result: None,
            dropped: None,
            fails: 0,
            holds_at: 2,
            started: None,
            finished: None,
            checks: vec![],
        }],
        log: vec![],
    };
    let pl = plan_line(&plan, 5_000);

    let mut fa = sample_flight_view("a", "t1", StatusSession::Live);
    fa.plan = Some(pl.clone());
    let mut fb = sample_flight_view("b", "t2", StatusSession::Live);
    fb.activity = Some("idle".into());
    fb.worktree = None;
    fb.plan = Some(pl);

    let view = StatusView {
        label: "alpha".into(),
        version: "0.1.0".into(),
        server: None,
        place: None,
        flights: vec![fa, fb],
        queues: vec![],
    };

    let rendered = status_text(&view);
    let lines: Vec<&str> = rendered.lines().collect();
    assert_eq!(lines.iter().filter(|&&l| l == PLAN_MARK).count(), 1);
    let mark_idx = lines.iter().position(|&l| l == PLAN_MARK).unwrap();
    let plan_indices: Vec<usize> = lines
        .iter()
        .enumerate()
        .filter_map(|(i, l)| l.contains("plan 1 ").then_some(i))
        .collect();
    assert_eq!(plan_indices.len(), 2);
    assert!(plan_indices.iter().all(|&i| mark_idx < i));
    assert!(
        !rendered
            .chars()
            .any(|c| matches!(c, '\u{0000}'..='\u{0009}' | '\u{000b}'..='\u{001f}' | '\u{007f}'..='\u{009f}' | '\u{202e}')),
        "raw control or bidi char leaked: {rendered:?}"
    );
    assert!(
        rendered.contains("plan 1 \"Export]0;owned 2J \u{fffd}now\" (10001)"),
        "rendered: {rendered}"
    );
}

#[test]
fn status_text_scrubs_title_worktree_activity_and_session_file() {
    let mut fv = sample_flight_view("a", "t1", StatusSession::Live);
    fv.title = "Fix\x1b[31m\u{202e}bug".into();
    fv.activity = Some("working\x1b[32m".into());
    fv.worktree = Some("/wt/\x1b[33mother".into());
    fv.session_file = Some("/s/\x1b[34mfile.jsonl".into());
    fv.omp = Some("omp\x1b[35m\nfake".into());
    let view = StatusView {
        label: "alpha".into(),
        version: "0.1.0".into(),
        server: Some("1234567".into()),
        place: None,
        flights: vec![fv],
        queues: vec![],
    };

    let rendered = status_text(&view);
    assert!(!rendered.contains('\x1b'));
    assert!(!rendered.contains('\u{202e}'));
    assert!(!rendered.contains("\nfake"));
    assert!(rendered.contains("server 1234567"));
    assert!(rendered.contains("Fix\u{fffd}[31m\u{fffd}bug"));
    assert!(rendered.contains(", omp session omp\u{fffd}[35m\u{fffd}fake"));
}
