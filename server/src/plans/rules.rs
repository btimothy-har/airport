use crate::plans::contract::{
    CreatePlanRequest, NewPlanStep, Plan, PlanAct, PlanActor, PlanAnswerAction, PlanCheck,
    PlanCommandResult, PlanEnded, PlanFinding, PlanFindingAnswer, PlanFindingDisposition, PlanHold,
    PlanHoldReason, PlanLogEntry, PlanLogWhat, PlanPriority, PlanState, PlanStep, PlanStepKind,
    PlanStepState, PlanText, PlanVerdict,
};
use crate::store::StoreError;
use std::collections::HashSet;

pub const TRIES: i64 = 2;
pub const MAX_TEXT: usize = 4000;
pub(crate) const HEADLINE_MAX: usize = 200;

const BLOCKING_HOLD_TEXT: &str = "failed checks included a failing command or P0/P1 finding";

fn is_p2_p3_only_fail(commands: &[PlanCommandResult], findings: &[PlanFinding]) -> bool {
    !commands.iter().any(|c| c.exit_code != 0)
        && !findings.is_empty()
        && !findings
            .iter()
            .any(|f| matches!(f.priority, PlanPriority::P0 | PlanPriority::P1))
}

#[derive(Debug, Clone)]
pub struct ApplyOutcome {
    pub plan: Plan,
    pub mutated: bool,
}

fn kind_to_str(k: PlanStepKind) -> &'static str {
    match k {
        PlanStepKind::Research => "research",
        PlanStepKind::Design => "design",
        PlanStepKind::Spec => "spec",
        PlanStepKind::Build => "build",
        PlanStepKind::Review => "review",
    }
}

fn step_state_to_str(s: PlanStepState) -> &'static str {
    match s {
        PlanStepState::Planned => "planned",
        PlanStepState::Open => "open",
        PlanStepState::Checking => "checking",
        PlanStepState::Completed => "completed",
        PlanStepState::Dropped => "dropped",
    }
}

fn actor_to_str(a: PlanActor) -> &'static str {
    match a {
        PlanActor::Pilot => "pilot",
        PlanActor::Checker => "checker",
        PlanActor::Controller => "controller",
        PlanActor::Person => "person",
    }
}

fn is_checked(kind: PlanStepKind) -> bool {
    matches!(
        kind,
        PlanStepKind::Design | PlanStepKind::Spec | PlanStepKind::Build
    )
}

fn is_done(step: &PlanStep) -> bool {
    matches!(
        step.state,
        PlanStepState::Completed | PlanStepState::Dropped
    )
}

fn step_name(kind: PlanStepKind, id: &str) -> String {
    let k = kind_to_str(kind);
    if id == k {
        id.to_string()
    } else {
        format!("{k}:{id}")
    }
}

pub fn is_valid_step_id(id: &str) -> bool {
    let mut bytes = id.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn opt_non_blank(val: Option<String>) -> Option<String> {
    val.and_then(|s| {
        let trimmed = s.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    })
}

fn filled_texts(items: Vec<PlanText>) -> Vec<PlanText> {
    items
        .into_iter()
        .filter(|item| !item.0.trim().is_empty())
        .collect()
}

fn filled_strings(items: Vec<String>) -> Vec<String> {
    items
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn check_len(text: &str, field: &str) -> Result<(), StoreError> {
    let len = text.chars().count();
    if len > MAX_TEXT {
        return Err(StoreError::BadRequest(format!(
            "{field} is {len} characters; keep it to {MAX_TEXT} or fewer"
        )));
    }
    Ok(())
}

fn check_texts_len(items: &[PlanText], field: &str) -> Result<(), StoreError> {
    for item in items {
        check_len(&item.0, field)?;
    }
    Ok(())
}

/// First line of `text` collapsed to single spaces and capped at 200 code points, matching `core/store/plans.ts`.
pub fn headline(text: &str) -> String {
    let first_line = text.trim().split('\n').next().unwrap_or("");
    let collapsed: String = first_line.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = collapsed.chars().collect();
    if chars.len() <= HEADLINE_MAX {
        return collapsed;
    }
    let kept = &chars[..HEADLINE_MAX - 1];
    let space = if chars[HEADLINE_MAX - 1] == ' ' {
        Some(kept.len())
    } else {
        kept.iter().rposition(|&c| c == ' ')
    };
    let word_end = chars[HEADLINE_MAX - 1..]
        .iter()
        .position(|&c| c == ' ')
        .map(|rel| HEADLINE_MAX - 1 + rel)
        .unwrap_or(chars.len());
    let cut = match space {
        Some(sp) if sp > 0 && word_end.saturating_sub(sp + 1) <= HEADLINE_MAX => sp,
        _ => kept.len(),
    };
    let prefix: String = kept[..cut].iter().collect();
    format!("{prefix}…")
}

fn planned_step(step: NewPlanStep) -> PlanStep {
    PlanStep {
        id: step.id,
        kind: step.kind,
        state: PlanStepState::Planned,
        goal: step.goal,
        criteria: filled_texts(step.criteria),
        spec: None,
        base_commit_at_start: None,
        result: None,
        dropped: None,
        fails: 0,
        holds_at: TRIES,
        started: None,
        finished: None,
        checks: Vec::new(),
    }
}

fn ends_in_review(steps: &[PlanStep]) -> bool {
    steps
        .iter()
        .rev()
        .find(|s| s.state != PlanStepState::Dropped)
        .is_some_and(|s| s.kind == PlanStepKind::Review)
}

fn not_ending_in_review(steps: &[PlanStep]) -> StoreError {
    let last = steps
        .iter()
        .rev()
        .find(|s| s.state != PlanStepState::Dropped)
        .expect("caller checks at least one non-dropped step");
    StoreError::Conflict(format!(
        "a plan ends with a review: this would leave {} as the last step; put the change before the plan's last review, or add a review after {} first",
        step_name(last.kind, &last.id),
        last.id
    ))
}

fn waiting_for(plan: &Plan, then: &str) -> Option<StoreError> {
    plan.steps
        .iter()
        .find(|s| s.state == PlanStepState::Checking)
        .map(|s| {
            StoreError::Conflict(format!(
                "step {} is being checked: wait for its verdict{then}",
                s.id
            ))
        })
}

fn target_index(plan: &Plan, id: &str) -> Result<usize, StoreError> {
    let Some(idx) = plan.steps.iter().position(|s| s.id == id) else {
        return Err(StoreError::BadRequest(format!(
            "step {id} is not in the plan"
        )));
    };
    match plan.steps[idx].state {
        PlanStepState::Completed => Err(StoreError::Conflict(format!(
            "step {id} is completed and stays in the plan"
        ))),
        PlanStepState::Dropped => Err(StoreError::Conflict(format!(
            "step {id} is dropped already"
        ))),
        _ => Ok(idx),
    }
}

fn placement(steps: &[PlanStep], after: Option<&str>, subject: &str) -> Result<usize, StoreError> {
    let open = steps.iter().position(|s| s.state == PlanStepState::Open);
    let Some(after_id) = after else {
        return Ok(match open {
            Some(i) => i + 1,
            None => steps
                .iter()
                .position(|s| !is_done(s))
                .unwrap_or(steps.len()),
        });
    };
    let Some(idx) = steps.iter().position(|s| s.id == after_id) else {
        return Err(StoreError::BadRequest(format!(
            "after: step {after_id} is not in the plan"
        )));
    };
    let floor = match open {
        Some(i) => Some(i),
        None => steps
            .iter()
            .rposition(|s| s.state == PlanStepState::Completed),
    };
    if let Some(f) = floor
        && idx < f
    {
        return Err(StoreError::Conflict(format!(
            "{subject} goes after {} or later",
            steps[f].id
        )));
    }
    Ok(idx + 1)
}

fn push_log(
    plan: &mut Plan,
    at: i64,
    who: PlanActor,
    what: PlanLogWhat,
    step: Option<String>,
    text: String,
) {
    plan.log.push(PlanLogEntry {
        seq: (plan.log.len() as i64) + 1,
        at,
        who,
        what,
        step,
        text,
    });
}

fn hold_plan(
    plan: &mut Plan,
    reason: PlanHoldReason,
    step: Option<String>,
    text: String,
    value: Option<Vec<PlanText>>,
    at: i64,
) {
    plan.state = PlanState::Held;
    plan.hold = Some(PlanHold {
        reason,
        step,
        text,
        value,
        since: at,
    });
    plan.holds += 1;
}

pub fn new_plan(req: CreatePlanRequest, at: i64) -> Result<Plan, StoreError> {
    const MAX_IMPORT_ID: i64 = (1_i64 << 53) - 1;
    if let Some(id) = req.id
        && !(1..=MAX_IMPORT_ID).contains(&id)
    {
        return Err(StoreError::BadRequest(format!(
            "plan id must be between 1 and {MAX_IMPORT_ID}"
        )));
    }
    let session = req.omp_session_id.trim().to_string();
    if session.is_empty() {
        return Err(StoreError::BadRequest(
            "omp_session_id must be non-empty".into(),
        ));
    }
    check_len(&session, "omp_session_id")?;
    check_len(&req.base, "base")?;
    check_texts_len(&req.objectives, "objectives")?;
    let objectives = filled_texts(req.objectives);
    if objectives.is_empty() {
        return Err(StoreError::BadRequest(
            "file needs objectives: the work you were given, one or more".into(),
        ));
    }
    if req.steps.len() < 2 {
        return Err(StoreError::BadRequest(
            "a plan needs at least two steps; the smallest plan is a build and its review".into(),
        ));
    }
    let mut seen = HashSet::new();
    let mut steps = Vec::with_capacity(req.steps.len());
    for step in req.steps {
        if !is_valid_step_id(&step.id) {
            return Err(StoreError::BadRequest(format!(
                "step id {:?} is invalid; use lowercase letters, digits and hyphens",
                step.id
            )));
        }
        check_len(&step.id, "id")?;
        if !seen.insert(step.id.clone()) {
            return Err(StoreError::BadRequest(format!(
                "step id \"{}\" repeats; give each step its own id",
                step.id
            )));
        }
        check_len(&step.goal, "goal")?;
        if step.goal.trim().is_empty() {
            return Err(StoreError::BadRequest(format!(
                "step {} needs a goal",
                step_name(step.kind, &step.id)
            )));
        }
        check_texts_len(&step.criteria, "criteria")?;
        steps.push(planned_step(step));
    }
    if !ends_in_review(&steps) {
        return Err(StoreError::BadRequest(
            "a plan ends with a review: file a review as the last step, e.g. build, review or design, build, review".into(),
        ));
    }
    let log = vec![PlanLogEntry {
        seq: 1,
        at,
        who: PlanActor::Pilot,
        what: PlanLogWhat::Filed,
        step: None,
        text: headline(&objectives[0].0),
    }];
    Ok(Plan {
        id: req.id.unwrap_or(0),
        omp_session_id: session,
        state: PlanState::Active,
        base: req.base,
        filed: at,
        closed: None,
        ended: None,
        hold: None,
        holds: 0,
        objectives,
        tickets: req.tickets,
        steps,
        log,
    })
}

fn check_act_lengths(act: &PlanAct) -> Result<(), StoreError> {
    match act {
        PlanAct::Start {
            id,
            spec,
            base_commit,
        } => {
            check_len(id, "id")?;
            if let Some(s) = spec {
                check_len(s, "spec")?;
            }
            if let Some(b) = base_commit {
                check_len(b, "base_commit")?;
            }
        }
        PlanAct::End {
            id,
            result,
            commits,
            answers,
        } => {
            check_len(id, "id")?;
            check_len(result, "result")?;
            check_texts_len(commits, "commits")?;
            for answer in answers {
                if let Some(reason) = &answer.reason {
                    check_len(reason, "reason")?;
                }
            }
        }
        PlanAct::Add {
            step,
            after,
            reason,
        } => {
            check_len(&step.id, "id")?;
            check_len(&step.goal, "goal")?;
            check_texts_len(&step.criteria, "criteria")?;
            if let Some(a) = after {
                check_len(a, "after")?;
            }
            check_len(reason, "reason")?;
        }
        PlanAct::Move { id, after, reason } => {
            check_len(id, "id")?;
            if let Some(a) = after {
                check_len(a, "after")?;
            }
            check_len(reason, "reason")?;
        }
        PlanAct::Drop { id, reason } => {
            check_len(id, "id")?;
            check_len(reason, "reason")?;
        }
        PlanAct::Criteria {
            id,
            criteria,
            reason,
        } => {
            check_len(id, "id")?;
            check_texts_len(criteria, "criteria")?;
            check_len(reason, "reason")?;
        }
        PlanAct::Objective { objectives, reason } => {
            check_texts_len(objectives, "objectives")?;
            check_len(reason, "reason")?;
        }
        // A checker's verdict is never refused for length: the pilot would wait on a check that cannot close.
        PlanAct::Verdict { .. } => {}
        PlanAct::Answer { words, .. } => {
            check_len(words, "words")?;
        }
        PlanAct::Stop { reason } => {
            check_len(reason, "reason")?;
        }
    }
    Ok(())
}

fn check_plan_state_allows(plan: &Plan, act: &PlanAct) -> Result<(), StoreError> {
    if let Some(ended) = &plan.ended {
        return Err(StoreError::Conflict(format!(
            "the plan was ended by {}: {:?}",
            actor_to_str(ended.by),
            ended.reason
        )));
    }
    match plan.state {
        PlanState::Complete => Err(StoreError::Conflict("the plan is complete".into())),
        PlanState::Ended => Err(StoreError::Conflict("the plan is ended".into())),
        PlanState::Held if !matches!(act, PlanAct::Answer { .. } | PlanAct::Stop { .. }) => Err(
            StoreError::Conflict("the plan is held: answer the hold or stop the plan".into()),
        ),
        _ => Ok(()),
    }
}

pub fn apply_act(
    plan: &Plan,
    act: PlanAct,
    by: PlanActor,
    at: i64,
) -> Result<ApplyOutcome, StoreError> {
    check_plan_state_allows(plan, &act)?;
    check_act_lengths(&act)?;
    let mut next = plan.clone();

    match act {
        PlanAct::Start {
            id,
            spec,
            base_commit,
        } => {
            let idx = target_index(&next, &id)?;
            if next.steps[idx].state == PlanStepState::Checking {
                return Err(waiting_for(&next, "").unwrap_or_else(|| {
                    StoreError::Conflict(format!("step {id} is being checked"))
                }));
            }
            if next.steps[idx].state == PlanStepState::Open {
                return Ok(ApplyOutcome {
                    plan: next,
                    mutated: false,
                });
            }
            if let Some(before) = next.steps[..idx].iter().find(|s| !is_done(s)) {
                return Err(StoreError::Conflict(format!(
                    "step {id} starts once the steps before it are done: {} is {}",
                    before.id,
                    step_state_to_str(before.state)
                )));
            }
            let kind = next.steps[idx].kind;
            if is_checked(kind) && next.steps[idx].criteria.is_empty() {
                return Err(StoreError::Conflict(format!(
                    "step {id} needs a criterion before it starts: set them with criteria"
                )));
            }
            let spec = opt_non_blank(spec);
            let base_commit = opt_non_blank(base_commit);
            if spec.is_some() && kind != PlanStepKind::Build {
                return Err(StoreError::BadRequest(format!(
                    "spec names a spec sheet for a build step; {id} is a {}",
                    kind_to_str(kind)
                )));
            }
            let log_text = spec.clone().unwrap_or_default();
            let step = &mut next.steps[idx];
            step.state = PlanStepState::Open;
            step.started = Some(at);
            step.spec = spec;
            step.base_commit_at_start = if kind == PlanStepKind::Build {
                base_commit
            } else {
                None
            };
            push_log(&mut next, at, by, PlanLogWhat::Started, Some(id), log_text);
        }

        PlanAct::End {
            id,
            result,
            commits,
            answers,
        } => {
            let idx = target_index(&next, &id)?;
            if next.steps[idx].state == PlanStepState::Planned {
                return Err(StoreError::Conflict(format!("step {id} is not started")));
            }
            if result.trim().is_empty() {
                return Err(StoreError::BadRequest("end needs result".into()));
            }
            let commits = filled_strings(commits.into_iter().map(|c| c.0).collect());
            let kind = next.steps[idx].kind;
            if kind == PlanStepKind::Build && commits.is_empty() {
                return Err(StoreError::BadRequest(
                    "end needs commits: name the commits you made for this step".into(),
                ));
            }
            if !matches!(kind, PlanStepKind::Build | PlanStepKind::Review) && !commits.is_empty() {
                return Err(StoreError::BadRequest(
                    "commits are named on build and review steps".into(),
                ));
            }
            let was_checking = next.steps[idx].state == PlanStepState::Checking;
            let last_failed_idx = next.steps[idx]
                .checks
                .iter()
                .rposition(|c| c.verdict == Some(PlanVerdict::Fail));
            let expected_answers = last_failed_idx
                .map(|i| next.steps[idx].checks[i].findings.len())
                .unwrap_or(0);
            if expected_answers == 0 {
                if !answers.is_empty() {
                    return Err(StoreError::BadRequest(
                        "answers are only given after a failed check with findings".into(),
                    ));
                }
            } else {
                let fail_idx = last_failed_idx.expect("expected_answers > 0 implies failed check");
                let already_answered = next.steps[idx].checks[fail_idx]
                    .findings
                    .iter()
                    .all(|f| f.answer.is_some());
                if !(was_checking && already_answered && answers.is_empty()) {
                    let check_n = next.steps[idx].checks[fail_idx].n;
                    if answers.len() != expected_answers {
                        return Err(StoreError::BadRequest(format!(
                            "end needs {expected_answers} answers for the findings of check {check_n} (got {})",
                            answers.len()
                        )));
                    }
                    let mut normalized = Vec::with_capacity(answers.len());
                    for (i, answer) in answers.into_iter().enumerate() {
                        let reason = opt_non_blank(answer.reason);
                        if answer.disposition == PlanFindingDisposition::Declined
                            && reason.is_none()
                        {
                            return Err(StoreError::BadRequest(format!(
                                "declined finding {} needs a reason",
                                i + 1
                            )));
                        }
                        normalized.push(PlanFindingAnswer {
                            disposition: answer.disposition,
                            reason,
                        });
                    }
                    for (finding, answer) in next.steps[idx].checks[fail_idx]
                        .findings
                        .iter_mut()
                        .zip(normalized)
                    {
                        finding.answer = Some(answer);
                    }
                }
            }
            let step = &mut next.steps[idx];
            step.result = Some(result.clone());
            if is_checked(kind) || was_checking {
                step.state = PlanStepState::Checking;
                let n = (step.checks.len() as i64) + 1;
                step.checks.push(PlanCheck {
                    n,
                    started: at,
                    commits,
                    verdict: None,
                    at: None,
                    explanation: None,
                    findings: Vec::new(),
                    corrections: Vec::new(),
                    commands: Vec::new(),
                    checker: None,
                });
                push_log(&mut next, at, by, PlanLogWhat::Checking, Some(id), result);
            } else {
                step.state = PlanStepState::Completed;
                step.finished = Some(at);
                push_log(&mut next, at, by, PlanLogWhat::Completed, Some(id), result);
            }
        }

        PlanAct::Verdict {
            id,
            n,
            verdict,
            explanation,
            findings,
            corrections,
            commands,
            checker,
        } => {
            let Some(idx) = next.steps.iter().position(|s| s.id == id) else {
                return Err(StoreError::Conflict(format!(
                    "step {id} is not being checked"
                )));
            };
            if next.steps[idx].state != PlanStepState::Checking {
                return Err(StoreError::Conflict(format!(
                    "step {id} is not being checked"
                )));
            }
            let is_later_review = next.steps[idx].checks.iter().any(|c| c.verdict.is_some());
            let Some(check) = next.steps[idx].checks.last_mut() else {
                return Err(StoreError::Conflict(format!("step {id} has no open check")));
            };
            if n != check.n {
                return Err(StoreError::Conflict(format!(
                    "check {n} of {id} is not its open check ({})",
                    check.n
                )));
            }
            let corrections = filled_strings(corrections);
            let checker = opt_non_blank(Some(checker));
            let findings: Vec<PlanFinding> = findings
                .into_iter()
                .map(|mut f| {
                    f.answer = None;
                    f
                })
                .collect();
            let p2_p3_only = is_p2_p3_only_fail(&commands, &findings);
            let effective_verdict = if verdict == PlanVerdict::Fail && is_later_review && p2_p3_only
            {
                PlanVerdict::Pass
            } else {
                verdict
            };
            let consumes_try = !p2_p3_only;
            check.verdict = Some(effective_verdict);
            check.at = Some(at);
            check.explanation = Some(explanation.clone());
            check.findings = findings;
            check.corrections = corrections;
            check.commands = commands;
            check.checker = checker;

            match effective_verdict {
                PlanVerdict::Pass => {
                    next.steps[idx].state = PlanStepState::Completed;
                    next.steps[idx].finished = Some(at);
                    push_log(
                        &mut next,
                        at,
                        by,
                        PlanLogWhat::Passed,
                        Some(id),
                        explanation,
                    );
                }
                PlanVerdict::Fail => {
                    next.steps[idx].state = PlanStepState::Open;
                    if consumes_try {
                        next.steps[idx].fails += 1;
                        if next.steps[idx].fails < next.steps[idx].holds_at {
                            push_log(
                                &mut next,
                                at,
                                by,
                                PlanLogWhat::Failed,
                                Some(id),
                                explanation,
                            );
                        } else {
                            hold_plan(
                                &mut next,
                                PlanHoldReason::Failed,
                                Some(id.clone()),
                                BLOCKING_HOLD_TEXT.to_string(),
                                None,
                                at,
                            );
                            push_log(&mut next, at, by, PlanLogWhat::Held, Some(id), explanation);
                        }
                    } else {
                        push_log(
                            &mut next,
                            at,
                            by,
                            PlanLogWhat::Failed,
                            Some(id),
                            explanation,
                        );
                    }
                }
            }
        }

        PlanAct::Add {
            step,
            after,
            reason,
        } => {
            if reason.trim().is_empty() {
                return Err(StoreError::BadRequest(
                    "add needs reason: why the plan gets this step".into(),
                ));
            }
            if let Some(err) = waiting_for(&next, "") {
                return Err(err);
            }
            if !is_valid_step_id(&step.id) {
                return Err(StoreError::BadRequest(format!(
                    "step id {:?} is invalid; use lowercase letters, digits and hyphens",
                    step.id
                )));
            }
            if next.steps.iter().any(|s| s.id == step.id) {
                return Err(StoreError::Conflict(format!(
                    "step id \"{}\" repeats; give each step its own id",
                    step.id
                )));
            }
            if step.goal.trim().is_empty() {
                return Err(StoreError::BadRequest(format!(
                    "step {} needs a goal",
                    step_name(step.kind, &step.id)
                )));
            }
            let after = opt_non_blank(after);
            let place = placement(&next.steps, after.as_deref(), "a new step")?;
            let added_id = step.id.clone();
            next.steps.insert(place, planned_step(step));
            if !ends_in_review(&next.steps) {
                return Err(not_ending_in_review(&next.steps));
            }
            push_log(
                &mut next,
                at,
                by,
                PlanLogWhat::Added,
                Some(added_id),
                reason,
            );
        }

        PlanAct::Move { id, after, reason } => {
            if reason.trim().is_empty() {
                return Err(StoreError::BadRequest(
                    "move needs reason: why the step moves".into(),
                ));
            }
            if let Some(err) = waiting_for(&next, "") {
                return Err(err);
            }
            let from = target_index(&next, &id)?;
            if next.steps[from].state == PlanStepState::Open {
                return Err(StoreError::Conflict(format!(
                    "step {id} is open and stays where it is"
                )));
            }
            let after = opt_non_blank(after);
            let place = placement(&next.steps, after.as_deref(), &format!("step {id}"))?;
            let step = next.steps.remove(from);
            let dest = if place > from { place - 1 } else { place };
            next.steps.insert(dest, step);
            if !ends_in_review(&next.steps) {
                return Err(not_ending_in_review(&next.steps));
            }
            push_log(&mut next, at, by, PlanLogWhat::Moved, Some(id), reason);
        }

        PlanAct::Drop { id, reason } => {
            if reason.trim().is_empty() {
                return Err(StoreError::BadRequest(
                    "drop needs reason: why the step goes".into(),
                ));
            }
            if let Some(err) = waiting_for(&next, ", then ask to drop it") {
                return Err(err);
            }
            let idx = target_index(&next, &id)?;
            let others_left = next
                .steps
                .iter()
                .enumerate()
                .any(|(i, s)| i != idx && s.state != PlanStepState::Dropped);
            if !others_left {
                return Err(StoreError::Conflict(
                    "the plan needs a step left: a person stops a plan with /flightplan stop"
                        .into(),
                ));
            }
            let remaining: Vec<PlanStep> = next
                .steps
                .iter()
                .enumerate()
                .filter(|(i, _)| *i != idx)
                .map(|(_, s)| s.clone())
                .collect();
            if !ends_in_review(&remaining) {
                return Err(not_ending_in_review(&remaining));
            }
            if next.steps[idx].state == PlanStepState::Planned {
                next.steps[idx].state = PlanStepState::Dropped;
                next.steps[idx].dropped = Some(reason.clone());
                next.steps[idx].finished = Some(at);
                push_log(&mut next, at, by, PlanLogWhat::Dropped, Some(id), reason);
            } else {
                hold_plan(
                    &mut next,
                    PlanHoldReason::Drop,
                    Some(id.clone()),
                    reason.clone(),
                    None,
                    at,
                );
                push_log(&mut next, at, by, PlanLogWhat::Asked, Some(id), reason);
            }
        }

        PlanAct::Criteria {
            id,
            criteria,
            reason,
        } => {
            if reason.trim().is_empty() {
                return Err(StoreError::BadRequest(
                    "criteria needs reason: why the criteria change".into(),
                ));
            }
            if let Some(err) = waiting_for(&next, ", then ask to change its criteria") {
                return Err(err);
            }
            let idx = target_index(&next, &id)?;
            let criteria = filled_texts(criteria);
            if is_checked(next.steps[idx].kind) && criteria.is_empty() {
                return Err(StoreError::BadRequest(format!(
                    "step {id} is checked: it keeps at least one criterion"
                )));
            }
            if next.steps[idx].state == PlanStepState::Planned {
                next.steps[idx].criteria = criteria;
                push_log(&mut next, at, by, PlanLogWhat::Changed, Some(id), reason);
            } else {
                hold_plan(
                    &mut next,
                    PlanHoldReason::Criteria,
                    Some(id.clone()),
                    reason.clone(),
                    Some(criteria),
                    at,
                );
                push_log(&mut next, at, by, PlanLogWhat::Asked, Some(id), reason);
            }
        }

        PlanAct::Objective { objectives, reason } => {
            if reason.trim().is_empty() {
                return Err(StoreError::BadRequest(
                    "objective needs reason: why the objective changes".into(),
                ));
            }
            if let Some(err) = waiting_for(&next, ", then ask to change the objective") {
                return Err(err);
            }
            let objectives = filled_texts(objectives);
            if objectives.is_empty() {
                return Err(StoreError::BadRequest(
                    "objective needs objectives: the work you were given, one or more".into(),
                ));
            }
            hold_plan(
                &mut next,
                PlanHoldReason::Objective,
                None,
                reason.clone(),
                Some(objectives),
                at,
            );
            push_log(&mut next, at, by, PlanLogWhat::Asked, None, reason);
        }

        PlanAct::Answer {
            action,
            words,
            holds,
        } => {
            let Some(asked) = next.hold.clone() else {
                return Err(StoreError::Conflict("the plan is not held".into()));
            };
            if holds != next.holds {
                return Err(StoreError::Conflict(format!(
                    "the hold changed: this answer is for hold {holds}, the plan is now on hold {}; read its status and answer again",
                    next.holds
                )));
            }
            let step_idx = asked
                .step
                .as_deref()
                .and_then(|sid| next.steps.iter().position(|s| s.id == sid));
            if asked.reason == PlanHoldReason::Failed && action != PlanAnswerAction::Continue {
                let sname = asked.step.as_deref().unwrap_or("");
                return Err(StoreError::Conflict(format!(
                    "the hold on {sname} is answered with continue"
                )));
            }
            if asked.reason != PlanHoldReason::Failed && action == PlanAnswerAction::Continue {
                return Err(StoreError::Conflict(match &asked.step {
                    None => {
                        "the hold is a request to change the objective: answer approve or refuse"
                            .into()
                    }
                    Some(sid) => {
                        format!("the hold on {sid} is a request: answer approve or refuse")
                    }
                }));
            }
            match action {
                PlanAnswerAction::Approve => match step_idx {
                    None => {
                        if let Some(vals) = asked.value {
                            next.objectives = vals;
                        }
                    }
                    Some(idx) if asked.reason == PlanHoldReason::Drop => {
                        next.steps[idx].state = PlanStepState::Dropped;
                        next.steps[idx].dropped = Some(asked.text);
                        next.steps[idx].finished = Some(at);
                    }
                    Some(idx) => {
                        if let Some(vals) = asked.value {
                            next.steps[idx].criteria = vals;
                        }
                    }
                },
                PlanAnswerAction::Continue => {
                    if let Some(idx) = step_idx {
                        let s = &mut next.steps[idx];
                        s.holds_at = s.holds_at.max(s.fails + 1);
                    }
                }
                PlanAnswerAction::Refuse => {}
            }
            next.state = PlanState::Active;
            next.hold = None;
            let what = match action {
                PlanAnswerAction::Continue => PlanLogWhat::Continued,
                PlanAnswerAction::Approve => PlanLogWhat::Approved,
                PlanAnswerAction::Refuse => PlanLogWhat::Refused,
            };
            push_log(&mut next, at, by, what, asked.step, words);
        }

        PlanAct::Stop { reason } => {
            if reason.trim().is_empty() {
                return Err(StoreError::BadRequest("stop needs a reason".into()));
            }
            next.state = PlanState::Ended;
            next.ended = Some(PlanEnded {
                by,
                reason: reason.clone(),
            });
            next.closed = Some(at);
            next.hold = None;
            push_log(&mut next, at, by, PlanLogWhat::Stopped, None, reason);
        }
    }

    if next.state == PlanState::Active && next.steps.iter().all(is_done) {
        next.state = PlanState::Complete;
        next.closed = Some(at);
        push_log(
            &mut next,
            at,
            by,
            PlanLogWhat::Completed,
            None,
            String::new(),
        );
    }

    Ok(ApplyOutcome {
        plan: next,
        mutated: true,
    })
}
