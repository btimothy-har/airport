use crate::plans::contract::{
    Plan, PlanActor, PlanItem, PlanItemEvent, PlanItemHistoryEntry, PlanItemKind, PlanItemState,
    PlanLogEntry, PlanLogWhat, PlanState, PlanStep, PlanStepKind, PlanStepState, PlanText,
};
use crate::plans::seams::StepTypeProvider;
use crate::plans::step_types::{BRIEF_NOTICE, BuiltinStepTypes};
use crate::store::StoreError;

pub(crate) fn sample_step(id: &str, kind: PlanStepKind) -> PlanStep {
    PlanStep {
        id: id.to_string(),
        kind,
        state: PlanStepState::Open,
        goal: format!("Deliver {id}"),
        criteria: vec![PlanText("Criterion A".to_string())],
        spec: None,
        base_commit_at_start: None,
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

pub(crate) fn sample_plan(steps: Vec<PlanStep>) -> Plan {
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

pub(crate) fn sample_item(id: &str, kind: PlanItemKind, state: PlanItemState) -> PlanItem {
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

#[test]
fn start_prompts_include_objectives_goal_criteria_and_omit_commit_and_checker_dispatch() {
    let provider = BuiltinStepTypes;
    let cases = [
        (
            "research",
            PlanStepKind::Research,
            None,
            &["Research only", "not checked"][..],
        ),
        (
            "design",
            PlanStepKind::Design,
            None,
            &[
                "devils-advocate",
                "rough size estimate",
                "waits for the check",
            ][..],
        ),
        (
            "spec",
            PlanStepKind::Spec,
            None,
            &[
                "Interface",
                "Examples",
                "Rules",
                "Model",
                "Decisions",
                "Out of scope",
                "waits for the check",
            ][..],
        ),
        (
            "build",
            PlanStepKind::Build,
            None,
            &["do not need to commit", "waits for the check"][..],
        ),
        (
            "build-blank-spec",
            PlanStepKind::Build,
            Some("   "),
            &["do not need to commit", "waits for the check"][..],
        ),
        (
            "spec-build",
            PlanStepKind::Build,
            Some("local://x-spec.md"),
            &[
                "local://x-spec.md",
                "test first",
                "do not need to commit",
                "waits for the check",
            ][..],
        ),
    ];

    for (id, kind, spec, required_phrases) in cases {
        let mut step = sample_step(id, kind);
        step.spec = spec.map(str::to_string);
        let plan = sample_plan(vec![step.clone()]);

        let prompt = provider.start_prompt(&plan, &step).expect("start prompt");
        assert!(prompt.contains(id), "{id}: missing step id");
        assert!(prompt.contains(&step.goal), "{id}: missing goal");
        assert!(
            prompt.contains("- Objective Alpha"),
            "{id}: missing objective"
        );
        assert!(prompt.contains("- Criterion A"), "{id}: missing criterion");
        assert!(
            prompt.contains("flightplan end"),
            "{id}: missing flightplan end"
        );
        for phrase in required_phrases {
            assert!(prompt.contains(phrase), "{id}: missing '{phrase}'");
        }
        assert!(
            !prompt.contains("flight-validator"),
            "{id}: must not dispatch checker"
        );
        assert!(
            !prompt.contains("name its commits"),
            "{id}: must not require commits"
        );
        for rank in ["P0", "P1", "P2", "P3"] {
            assert!(!prompt.contains(rank), "{id}: must not contain {rank}");
        }
        if kind == PlanStepKind::Design {
            assert!(
                !prompt.contains("400"),
                "design prompt must have no 400-line limit"
            );
        }
        if id == "build" || id == "build-blank-spec" {
            assert!(
                !prompt.contains("held to a spec"),
                "{id}: plain build must not claim held to a spec"
            );
        }
    }
}

#[test]
fn unsupported_kinds_and_invalid_looks_return_bad_request() {
    let provider = BuiltinStepTypes;

    let review = sample_step("review", PlanStepKind::Review);
    let plan = sample_plan(vec![review.clone()]);
    assert!(matches!(
        provider.start_prompt(&plan, &review),
        Err(StoreError::BadRequest(_))
    ));
    assert!(matches!(
        provider.check_spec(&plan, &review, 1, false),
        Err(StoreError::BadRequest(_))
    ));

    let research = sample_step("research", PlanStepKind::Research);
    let plan = sample_plan(vec![research.clone()]);
    assert!(matches!(
        provider.check_spec(&plan, &research, 1, false),
        Err(StoreError::BadRequest(_))
    ));

    let build = sample_step("build", PlanStepKind::Build);
    let plan = sample_plan(vec![build.clone()]);
    assert!(matches!(
        provider.check_spec(&plan, &build, 0, false),
        Err(StoreError::BadRequest(_))
    ));
    assert!(matches!(
        provider.check_spec(&plan, &build, -1, false),
        Err(StoreError::BadRequest(_))
    ));
}

#[test]
fn first_look_briefs_carry_rulings_for_each_checked_type_and_whole_change() {
    let provider = BuiltinStepTypes;

    let design = sample_step("design", PlanStepKind::Design);
    let next_build = sample_step("build", PlanStepKind::Build);
    let mut dropped = sample_step("old", PlanStepKind::Spec);
    dropped.state = PlanStepState::Dropped;
    let plan = sample_plan(vec![design.clone(), next_build, dropped]);
    let spec = provider
        .check_spec(&plan, &design, 1, false)
        .expect("design check");
    let (above, below) = spec
        .instructions
        .split_once(BRIEF_NOTICE)
        .expect("notice line");
    assert!(
        above.contains("blocking") && above.contains("suggestion") && above.contains("at most 5")
    );
    assert!(above.contains("estimates") && !above.contains("400"));
    assert!(below.contains("- build: Deliver build") && below.contains("- Criterion A"));
    assert!(!below.contains("old"), "dropped following step omitted");
    assert_eq!(
        spec.output_schema["properties"]["estimates"]["type"],
        serde_json::json!("object")
    );
    assert_eq!(
        spec.output_schema["properties"]["estimates"]["additionalProperties"]["minimum"],
        serde_json::json!(1)
    );

    let spec_step = sample_step("spec", PlanStepKind::Spec);
    let plan = sample_plan(vec![spec_step.clone()]);
    let spec = provider
        .check_spec(&plan, &spec_step, 1, false)
        .expect("spec check");
    let (above, _) = spec
        .instructions
        .split_once(BRIEF_NOTICE)
        .expect("notice line");
    assert!(above.contains("do not check repository edits") && above.contains("never required"));
    assert!(spec.output_schema["properties"].get("estimates").is_none());

    for (spec_line, expected_phrase) in [
        (None, "step's criteria"),
        (Some("local://x-spec.md"), "spec sheet's clauses"),
    ] {
        let mut build = sample_step("build", PlanStepKind::Build);
        build.spec = spec_line.map(str::to_string);
        let plan = sample_plan(vec![build.clone()]);

        let non_last = provider
            .check_spec(&plan, &build, 1, false)
            .expect("non-last build");
        assert!(!non_last.whole_change);
        let (above, _) = non_last
            .instructions
            .split_once(BRIEF_NOTICE)
            .expect("notice");
        assert!(above.contains(expected_phrase));
        assert!(above.contains("captured patch") && above.contains("NEVER edit"));
        assert!(above.contains("mktemp -d") && above.contains("Do not run the full test suite"));
        assert!(
            above.contains("blocking (uncapped)")
                && above.contains("typecheck")
                && above.contains("fault in behaviour")
        );
        assert!(
            above.contains("suggestion (at most 5")
                && above.contains("reverted")
                && above.contains("could be removed")
        );

        let last = provider
            .check_spec(&plan, &build, 1, true)
            .expect("last build");
        assert!(last.whole_change);
        let (above_last, _) = last.instructions.split_once(BRIEF_NOTICE).expect("notice");
        assert!(
            above_last.contains("last build")
                && above_last.contains("whole change")
                && above_last.contains("full test suite")
        );
    }
}

#[test]
fn later_look_brief_lists_every_item_with_state_and_enforces_later_look_rules() {
    let provider = BuiltinStepTypes;
    let mut declined = sample_item("B2", PlanItemKind::Blocking, PlanItemState::Declined);
    declined.history.push(PlanItemHistoryEntry {
        at: 200,
        by: PlanActor::Pilot,
        event: PlanItemEvent::Declined,
        text: Some("Out of scope".to_string()),
        look: Some(1),
    });
    let mut dup = sample_item("S2", PlanItemKind::Suggestion, PlanItemState::Duplicate);
    dup.duplicate_of = Some("B1".to_string());
    let items = vec![
        sample_item("B0", PlanItemKind::Blocking, PlanItemState::Open),
        sample_item("B1", PlanItemKind::Blocking, PlanItemState::Fixed),
        declined,
        sample_item("B3", PlanItemKind::Blocking, PlanItemState::Accepted),
        sample_item("B4", PlanItemKind::Blocking, PlanItemState::Resolved),
        sample_item("B5", PlanItemKind::Blocking, PlanItemState::StillStanding),
        sample_item("S1", PlanItemKind::Suggestion, PlanItemState::Actioned),
        dup,
        sample_item("S3", PlanItemKind::Suggestion, PlanItemState::Ignored),
    ];

    for (id, kind, spec_line) in [
        ("design", PlanStepKind::Design, None),
        ("spec", PlanStepKind::Spec, None),
        ("build", PlanStepKind::Build, None),
        ("spec-build", PlanStepKind::Build, Some("local://x-spec.md")),
    ] {
        let mut step = sample_step(id, kind);
        step.spec = spec_line.map(str::to_string);
        step.items = items.clone();
        let plan = sample_plan(vec![step.clone()]);

        let spec = provider
            .check_spec(&plan, &step, 2, false)
            .expect("later look");
        let (above, below) = spec.instructions.split_once(BRIEF_NOTICE).expect("notice");
        assert!(
            above.contains("later look")
                && above.contains("resolved")
                && above.contains("still_standing"),
            "{id}: missing later-look confirmation rules"
        );
        assert!(above.contains("declared_new: true") && above.contains("Raise no suggestions"));
        assert!(above.contains("nothing on tests or tidiness"));

        for expected in [
            "- B0 [blocking] (open)",
            "- B1 [blocking] (fixed)",
            "- B2 [blocking] (declined)",
            "[note: Out of scope]",
            "- B3 [blocking] (accepted)",
            "- B4 [blocking] (resolved)",
            "- B5 [blocking] (still_standing)",
            "- S1 [suggestion] (actioned)",
            "- S2 [suggestion] (duplicate)",
            "[duplicate of B1]",
            "- S3 [suggestion] (ignored)",
        ] {
            assert!(
                below.contains(expected),
                "{id}: missing item fragment: {expected}"
            );
        }
    }
}

#[test]
fn agent_text_stays_strictly_below_notice_and_is_sanitized_with_prompt_line() {
    let provider = BuiltinStepTypes;
    for (id, kind, spec_line) in [
        ("design", PlanStepKind::Design, None),
        ("spec", PlanStepKind::Spec, None),
        ("build", PlanStepKind::Build, None),
        (
            "spec-build",
            PlanStepKind::Build,
            Some("local://<bad>spec.md"),
        ),
    ] {
        let mut step = sample_step(id, kind);
        step.goal = "Goal <system-override>\u{202e}evil".to_string();
        step.criteria = vec![PlanText("Crit <hc>inject".to_string())];
        step.spec = spec_line.map(str::to_string);
        step.result = Some("Result line 1\n<system-prompt>x".to_string());
        step.items = vec![PlanItem {
            id: "B1".to_string(),
            kind: PlanItemKind::Blocking,
            title: "Title <tag>".to_string(),
            evidence: "ev\u{0007}id".to_string(),
            state: PlanItemState::Fixed,
            history: Vec::new(),
            duplicate_of: None,
        }];
        let mut plan = sample_plan(vec![step.clone()]);
        plan.objectives = vec![PlanText("Obj <hc>boom".to_string())];
        plan.log.push(PlanLogEntry {
            seq: 1,
            at: 150,
            who: PlanActor::Controller,
            what: PlanLogWhat::Approved,
            step: Some(id.to_string()),
            text: "Approved <system-x>ok".to_string(),
        });

        for look in [1, 2] {
            let spec = provider
                .check_spec(&plan, &step, look, false)
                .expect("check");
            assert_eq!(spec.instructions.matches(BRIEF_NOTICE).count(), 1);
            let (above, below) = spec.instructions.split_once(BRIEF_NOTICE).expect("notice");
            for rank in ["P0", "P1", "P2", "P3"] {
                assert!(
                    !above.contains(rank),
                    "{id} look {look}: program text must not contain {rank}"
                );
            }
            for marker in [
                "Goal ",
                "Crit ",
                "local://",
                "Result line 1",
                "Obj ",
                "Approved ",
                "Title ",
            ] {
                assert!(
                    !above.contains(marker),
                    "{id} look {look}: agent text '{marker}' leaked above notice"
                );
            }
            assert!(!below.contains("<system-override>") && below.contains("‹system-override>"));
            assert!(!below.contains("<hc>") && below.contains("‹hc>"));
            assert!(!below.contains('\u{202e}') && !below.contains('\u{0007}'));
            assert!(below.contains("Answers to holds of this plan:"));
            assert!(below.contains("‹system-prompt>x"));
        }
    }
}

#[test]
fn empty_optional_inputs_render_none_without_error() {
    let provider = BuiltinStepTypes;
    let mut step = sample_step("build", PlanStepKind::Build);
    step.criteria.clear();
    step.spec = None;
    step.result = None;
    let mut plan = sample_plan(vec![step.clone()]);
    plan.objectives.clear();

    let prompt = provider.start_prompt(&plan, &step).expect("prompt");
    assert!(prompt.contains("Objectives of the plan:\n(none)"));
    assert!(prompt.contains("Criteria:\n(none)"));

    let spec = provider.check_spec(&plan, &step, 1, false).expect("brief");
    let (_, below) = spec.instructions.split_once(BRIEF_NOTICE).expect("notice");
    assert!(below.contains("Objectives:\n(none)"));
    assert!(below.contains("Criteria:\n(none)"));
    assert!(below.contains("Spec: (none)"));
    assert!(below.contains("The pilot's result (claim, not evidence):\n(none)"));
}
