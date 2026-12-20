use super::*;
use crate::plan_format::plan_line;
use airport_protocol::{
    FlightRecord, PlaceRef, Plan, PlanState, PlanStep, PlanStepKind, PlanStepState,
    WorkingCopyKind, WorkingCopyRecord,
};

fn sample_flight(id: &str, terminal: &str) -> FlightRecord {
    FlightRecord {
        id: id.into(),
        title: "Nightly export".into(),
        charter: "Ship it".into(),
        repo: PlaceRef {
            key: "/repo/.git".into(),
            label: "alpha".into(),
            main: "/repo".into(),
            folder: None,
        },
        effort: None,
        terminal: terminal.into(),
        launched: 1_000,
        copy: WorkingCopyRecord {
            kind: WorkingCopyKind::Full,
            path: "/wt/a".into(),
            branch: "wt/a".into(),
            base: "refs/heads/main".into(),
            subfolder: None,
            custom: None,
        },
    }
}

#[test]
fn classify_live_condition_enforces_exact_activity_matches_done_idle_and_priority() {
    // Near-miss statuses must never trigger Blocked or Error.
    for near_miss in [
        "Blocked",
        "ERROR",
        "blocked now",
        "errors",
        " blocked",
        "error ",
        "blocked\n",
        "",
    ] {
        let (cond, holds) = classify_live_condition(
            false,
            || Ok(false),
            true,
            1_000,
            5_000,
            Some(near_miss),
            None,
            || Ok(false),
        )
        .unwrap();
        assert_eq!(
            cond, None,
            "near-miss {near_miss:?} must yield no condition"
        );
        assert_eq!(holds, None);
    }

    // Activity "done" at rest is non-working, so idle() == true yields Idle, while "working" does not.
    let (done_idle, _) = classify_live_condition(
        false,
        || Ok(false),
        true,
        1_000,
        700_000,
        Some("done"),
        None,
        || Ok(true),
    )
    .unwrap();
    assert_eq!(done_idle, Some(StatusCondition::Idle));

    let (working_not_idle, _) = classify_live_condition(
        false,
        || Ok(false),
        true,
        1_000,
        700_000,
        Some("working"),
        None,
        || panic!("idle() must not be polled when activity is working"),
    )
    .unwrap();
    assert_eq!(working_not_idle, None);

    // Priority: unplaced > shared > unregistered (at 120_000 ms, not 119_999 ms) > blocked/error > held > idle.
    let cases = [
        (
            "unplaced beats blocked",
            true,
            true,
            500_000,
            Some("blocked"),
            Some(2),
            Some(StatusCondition::Unplaced),
        ),
        (
            "unregistered at 120_000 ms beats blocked",
            false,
            false,
            121_000,
            Some("blocked"),
            None,
            Some(StatusCondition::Unregistered),
        ),
        (
            "unregistered at 119_999 ms yields blocked",
            false,
            false,
            120_999,
            Some("blocked"),
            None,
            Some(StatusCondition::Blocked),
        ),
        (
            "error beats held and idle",
            false,
            true,
            500_000,
            Some("error"),
            Some(3),
            Some(StatusCondition::Error),
        ),
        (
            "held beats idle",
            false,
            true,
            500_000,
            Some("idle"),
            Some(2),
            Some(StatusCondition::Held),
        ),
    ];
    for (label, unplaced, registered, now, act, held, expected) in cases {
        let (cond, _) = classify_live_condition(
            unplaced,
            || Ok(false),
            registered,
            1_000,
            now,
            act,
            held,
            || Ok(true),
        )
        .unwrap();
        assert_eq!(cond, expected, "{label}");
    }
}

#[test]
fn status_text_scrubs_bidi_in_plan_line_emits_one_plan_mark_and_renders_version_and_blanks() {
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
        tickets: vec![210],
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

    let view = StatusView {
        label: "alpha".into(),
        version: build_text(None),
        server: None,
        place: None,
        flights: vec![
            FlightView {
                flight: sample_flight("a", "t1"),
                session: StatusSession::Live,
                activity: Some(" working ".into()),
                worktree: Some("/wt/a".into()),
                omp: Some("omp-a".into()),
                session_file: None,
                condition: None,
                plan: Some(pl.clone()),
                plan_holds: None,
                holds: vec![],
                given: vec![],
            },
            FlightView {
                flight: sample_flight("b", "t2"),
                session: StatusSession::Live,
                activity: Some("idle".into()),
                worktree: None,
                omp: Some("omp-b".into()),
                session_file: None,
                condition: None,
                plan: Some(pl),
                plan_holds: None,
                holds: vec![],
                given: vec![],
            },
        ],
        queues: vec![],
        unreadable: false,
    };

    let rendered = status_text(&view);
    let lines: Vec<&str> = rendered.lines().collect();
    // Version line says no version file when build_text(None).
    assert_eq!(
        lines[0],
        "Tower alpha: 2 flights, airport none (no version file)"
    );
    // Exactly one PLAN_MARK line above two plan lines.
    assert_eq!(lines.iter().filter(|&&l| l == PLAN_MARK).count(), 1);
    assert_eq!(lines[1], PLAN_MARK);
    // Control and bidi characters in plan objective are scrubbed/replaced with U+FFFD.
    assert!(
        !rendered
            .chars()
            .any(|c| matches!(c, '\u{0000}'..='\u{0009}' | '\u{000b}'..='\u{001f}' | '\u{007f}'..='\u{009f}' | '\u{202e}')),
        "raw control or bidi char leaked: {rendered:?}"
    );
    assert!(
        rendered.contains("plan 1 \"Export]0;owned 2J \u{fffd}now\" (210)"),
        "rendered: {rendered}"
    );
    // Activity is shown verbatim with surrounding blanks.
    assert!(
        rendered.contains("  repo alpha, terminal t1 ( working ), omp session omp-a\n"),
        "rendered: {rendered}"
    );
}
