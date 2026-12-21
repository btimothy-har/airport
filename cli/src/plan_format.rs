//! Flight plan text formatting, matching `core/store/plans.ts` and `core/format/text.ts`.

use airport_machine::plan_format::{collapse_js_ws, current_step, quote, step_name, wire_str};
use airport_machine::text::trim_js;
use airport_protocol::{Plan, PlanHoldReason, PlanState, PlanStepState};

const TRIES: i64 = 2;
const HEADLINE_MAX: usize = 200;
fn duration_text(ms: i64) -> String {
    let secs = ((ms as f64) / 1000.0).round().max(0.0) as i64;
    if secs < 60 {
        return format!("{secs}s");
    }
    let mins = secs / 60;
    if mins < 60 {
        format!("{mins}m")
    } else {
        format!("{}h {:02}m", mins / 60, mins % 60)
    }
}

fn headline(text: &str) -> String {
    let first_line = trim_js(text).split('\n').next().unwrap_or("");
    let first = trim_js(&collapse_js_ws(first_line)).to_string();
    let chars: Vec<char> = first.chars().collect();
    if chars.len() <= HEADLINE_MAX {
        return first;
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
        .map(|i| i + HEADLINE_MAX - 1)
        .unwrap_or(chars.len());
    let long_word = space.is_none_or(|sp| word_end.saturating_sub(sp + 1) > HEADLINE_MAX);
    let cut = match space {
        Some(sp) if sp > 0 && !long_word => sp,
        _ => kept.len(),
    };
    let prefix: String = kept[..cut].iter().collect();
    format!("{prefix}…")
}

pub(crate) fn plan_line(plan: &Plan, now_ms: i64) -> String {
    let where_str = if let Some(ended) = &plan.ended {
        format!("ended by {}: {}", wire_str(ended.by), quote(&ended.reason))
    } else if let Some(step) = current_step(plan) {
        format!(
            "{} {}",
            step_name(step.kind, &step.id),
            wire_str(step.state)
        )
    } else {
        "complete".to_string()
    };
    let tickets = if plan.tickets.is_empty() {
        "no tickets".to_string()
    } else {
        plan.tickets
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join(", ")
    };
    let first_obj = plan.objectives.first().map_or("", |t| t.0.as_str());
    let mut parts = vec![
        format!(
            "plan {} {} ({tickets})",
            plan.id,
            quote(&headline(first_obj))
        ),
        where_str,
    ];
    if let Some(hold) = &plan.hold {
        let again = if hold.reason == PlanHoldReason::Failed
            && plan
                .steps
                .iter()
                .find(|s| hold.step.as_deref() == Some(s.id.as_str()))
                .is_some_and(|s| s.holds_at > TRIES)
        {
            "; held again after a continue: it may be going in circles"
        } else {
            ""
        };
        parts.push(format!(
            "held: {} {}{again}",
            wire_str(hold.reason),
            duration_text(now_ms - hold.since)
        ));
    }
    let failed_total: i64 = plan.steps.iter().map(|s| s.fails).sum();
    parts.push(format!("failed checks {failed_total}"));
    parts.push(format!("holds {}", plan.holds));
    if plan.state == PlanState::Complete {
        let dropped: Vec<String> = plan
            .steps
            .iter()
            .filter(|s| s.state == PlanStepState::Dropped)
            .map(|s| {
                format!(
                    "{} {}",
                    step_name(s.kind, &s.id),
                    quote(s.dropped.as_deref().unwrap_or(""))
                )
            })
            .collect();
        if !dropped.is_empty() {
            parts.push(format!("dropped: {}", dropped.join("; ")));
        }
    }
    parts.join(" · ")
}
