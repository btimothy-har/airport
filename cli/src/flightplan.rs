//! `airport flightplan` (controller `show`/`continue`/`approve`/`refuse` and person
//! `resume`/`stop`), matching `program/flights/flightplan.ts` and `program/cli/cli.ts`.

use crate::herdr::space_of;
use crate::http::{HttpClient, ServerConfig, encode_segment};
use crate::ops::{TowerContext, flight_of};
use crate::plan_format::{continued_text, declined_section, next_text, plan_show_text};
use crate::run::CommandRunner;
use crate::text::scrub;
use crate::{AirportError, Clock, Env};
use airport_protocol::{
    CreateDeliveryRequest, CreateDeliveryResponse, DeliveryKind, Plan, PlanAct, PlanActRequest,
    PlanActor, PlanAnswerAction, PlanHoldReason, PlanState, SessionListResponse, WaitOutcome,
};
use regex::Regex;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

pub const PLAN_USAGE: &str = "flightplan needs show <flight> | continue <flight> <holds> <words...> | approve <flight> <holds> [words...] | refuse <flight> <holds> <reason...>";
const MAX_MESSAGE_LENGTH: usize = 2000;
const DELIVERY_MS: i64 = 5000;

static TAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?iu)<[\s\p{Cf}\p{Default_Ignorable_Code_Point}\p{Mn}]*(?:/[\s\p{Cf}\p{Default_Ignorable_Code_Point}\p{Mn}]*)?(?:hc|system-)",
    )
    .expect("valid tag regex")
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanAsk {
    Show,
    Answer {
        action: PlanAnswerAction,
        holds: i64,
        words: String,
    },
}

fn parse_holds(text: Option<&str>) -> Option<i64> {
    let s = text?;
    if s.is_empty() || s.starts_with('0') || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<i64>().ok().filter(|&n| n > 0)
}

pub fn parse_plan(args: &[String]) -> Result<(String, PlanAsk), AirportError> {
    let op = args.first().map(String::as_str).unwrap_or("");
    let flight = args.get(1).map(String::as_str).unwrap_or("");
    let count = args.get(2).map(String::as_str);
    let words = if args.len() > 3 { &args[3..] } else { &[] };
    if !flight.is_empty() && op == "show" && count.is_none() {
        return Ok((flight.to_string(), PlanAsk::Show));
    }
    if !flight.is_empty()
        && let Some(holds) = parse_holds(count)
    {
        let action = match op {
            "approve" => Some(PlanAnswerAction::Approve),
            "continue" if !words.is_empty() => Some(PlanAnswerAction::Continue),
            "refuse" if !words.is_empty() => Some(PlanAnswerAction::Refuse),
            _ => None,
        };
        if let Some(action) = action {
            return Ok((
                flight.to_string(),
                PlanAsk::Answer {
                    action,
                    holds,
                    words: words.join(" "),
                },
            ));
        }
    }
    Err(AirportError::new(PLAN_USAGE))
}

pub fn check_text(op: &str, text: &str, blank: bool, limited: bool) -> Result<(), AirportError> {
    let has_control = text.chars().any(|c| {
        (c.is_control() && c != '\n' && c != '\t') || matches!(c, '\u{2028}' | '\u{2029}')
    });
    if (blank && text.trim().is_empty())
        || (limited && text.chars().count() > MAX_MESSAGE_LENGTH)
        || has_control
    {
        let size = match (limited, blank) {
            (true, true) => format!("of 1 to {MAX_MESSAGE_LENGTH} characters, not all blank, "),
            (true, false) => format!("of at most {MAX_MESSAGE_LENGTH} characters, "),
            (false, _) => String::new(),
        };
        return Err(AirportError::new(format!(
            "{op} needs a text {size}with no control character or line separator but newline and tab"
        )));
    }
    if TAG_RE.is_match(text) || TAG_RE.is_match(&text.nfkc().collect::<String>()) {
        return Err(AirportError::new(format!(
            "{op} needs a text with no <hc> or <system-…> tag"
        )));
    }
    Ok(())
}

fn is_open(plan: &Plan) -> bool {
    matches!(plan.state, PlanState::Active | PlanState::Held)
}

fn fetch_plan_by_session(client: &HttpClient, omp: &str) -> Result<Option<Plan>, AirportError> {
    let path = format!("/api/v1/plans/by-session/{}", encode_segment(omp));
    match client.request_json::<Plan>("GET", &path, true) {
        Ok(p) => Ok(Some(p)),
        Err(e) if e.status == 404 && e.code == "not_found" => Ok(None),
        Err(e) => Err(AirportError::new(e.message)),
    }
}

fn post_plan_act(
    actor_client: &HttpClient,
    lookup_client: &HttpClient,
    omp: &str,
    by: PlanActor,
    act: PlanAct,
) -> Result<Plan, AirportError> {
    let Some(existing) = fetch_plan_by_session(lookup_client, omp)? else {
        return Err(AirportError::new("no open flight plan; file one"));
    };
    let path = format!("/api/v1/plans/{}/act", existing.id);
    match actor_client.post_json::<_, Plan>(&path, &PlanActRequest { by, act }, true) {
        Ok(p) => Ok(p),
        Err(e) if e.status == 400 || e.status == 409 => Err(AirportError::new(scrub(&e.message))),
        Err(e) => Err(AirportError::new(e.message)),
    }
}

pub fn run_flightplan(
    cfg: &ServerConfig,
    ctx: &TowerContext,
    flight_id: &str,
    ask: PlanAsk,
    env: &dyn Env,
    clock: &dyn Clock,
) -> Result<String, AirportError> {
    let flight = flight_of(&ctx.flights, flight_id)?;
    let caller = cfg.caller_client(env, &ctx.space)?;
    let key = format!("{}/{flight_id}@{}", ctx.space, flight.terminal);
    let sessions_path = format!(
        "/api/v1/towers/{}/sessions?prefix={}",
        encode_segment(&ctx.space),
        encode_segment(&key)
    );
    let listed: SessionListResponse = caller
        .request_json("GET", &sessions_path, true)
        .map_err(|e| AirportError::new(e.message))?;
    let omp = listed
        .sessions
        .into_iter()
        .find(|s| s.key == key)
        .and_then(|s| s.omp_session_id);
    let plan = omp
        .as_deref()
        .map(|id| fetch_plan_by_session(&caller, id))
        .transpose()?
        .flatten();
    let (Some(omp), Some(plan)) = (omp, plan) else {
        return Err(AirportError::new(format!(
            "flight {flight_id} has no flight plan"
        )));
    };

    let PlanAsk::Answer {
        action,
        holds,
        words,
    } = ask
    else {
        return Ok(plan_show_text(&plan, clock.epoch_ms()));
    };
    if !is_open(&plan) {
        return Err(AirportError::new(next_text(&plan)));
    }
    let (op_name, verb) = match action {
        PlanAnswerAction::Continue => (
            "flightplan continue",
            "let the held step of your flight plan continue",
        ),
        PlanAnswerAction::Approve => (
            "flightplan approve",
            "approved your request, so the plan is now as you asked",
        ),
        PlanAnswerAction::Refuse => (
            "flightplan refuse",
            "refused your request, so the plan stays as it was",
        ),
    };
    check_text(op_name, &words, action != PlanAnswerAction::Approve, true)?;

    let ctrl = cfg.controller_client(env, &ctx.space)?;
    let answered = post_plan_act(
        &ctrl,
        &ctrl,
        &omp,
        PlanActor::Controller,
        PlanAct::Answer {
            action,
            words: words.clone(),
            holds,
        },
    )?;

    let suffix = if words.is_empty() {
        String::new()
    } else {
        format!(": {words}")
    };
    let declined = if answered.state == PlanState::Complete {
        declined_section(&answered)
    } else {
        String::new()
    };
    let payload = format!(
        "The controller {verb}{suffix}\nNext: {}{declined}",
        next_text(&answered)
    );
    let req = CreateDeliveryRequest {
        tower_id: ctx.space.clone(),
        terminal_key: flight.terminal.clone(),
        kind: DeliveryKind::PlanHold,
        sender: "controller".to_string(),
        payload: serde_json::Value::String(payload),
        ttl_ms: Some(DELIVERY_MS),
        expect_report: None,
    };
    let delivered =
        ctrl.post_json::<_, CreateDeliveryResponse>("/api/v1/deliveries?wait=true", &req, true);
    let ok = delivered
        .ok()
        .and_then(|d| d.outcome)
        .is_some_and(|o| matches!(o, WaitOutcome::IdleStarted | WaitOutcome::QueuedAside));
    let told = if ok {
        "answered".to_string()
    } else {
        format!(
            "answered, but flight {flight_id} did not take the message: tell it with flight send"
        )
    };
    if action == PlanAnswerAction::Continue {
        let step = plan
            .hold
            .as_ref()
            .and_then(|h| h.step.as_deref())
            .unwrap_or("");
        Ok(format!("{told}\n{}", continued_text(&answered, step)))
    } else {
        Ok(told)
    }
}

pub fn run_flightplan_person(
    args: &[String],
    runner: &dyn CommandRunner,
    env: &dyn Env,
) -> Result<String, AirportError> {
    let op = args.first().map(String::as_str).unwrap_or("");
    let session = args.get(1).map(String::as_str).unwrap_or("");
    let (is_resume, holds, text) = if op == "resume" {
        let Some(holds) =
            parse_holds(args.get(2).map(String::as_str)).filter(|_| !session.is_empty())
        else {
            return Err(AirportError::new(
                "flightplan resume needs <session> <holds> [words...]",
            ));
        };
        (true, holds, args.get(3..).unwrap_or(&[]).join(" "))
    } else {
        let reason = args.get(2..).unwrap_or(&[]).join(" ");
        if session.is_empty() || reason.trim().is_empty() {
            return Err(AirportError::new(
                "flightplan stop needs <session> <reason...>",
            ));
        }
        (false, 0, reason)
    };

    let space = space_of(runner, env)?;
    let Some(cfg) = ServerConfig::from_env(env) else {
        return Err(AirportError::new(
            "flightplan resume and stop run through the airport program only in server mode",
        ));
    };
    let (caller, ctrl, admin) = (
        cfg.caller_client(env, &space)?,
        cfg.controller_client(env, &space)?,
        cfg.admin_client(env)?,
    );

    if is_resume {
        let Some(plan) = fetch_plan_by_session(&caller, session)?.filter(is_open) else {
            return Err(AirportError::new("no open flight plan"));
        };
        let Some(hold) = plan.hold.as_ref().filter(|_| plan.state == PlanState::Held) else {
            return Err(AirportError::new("the flight plan is not held"));
        };
        let action = if hold.reason == PlanHoldReason::Failed {
            PlanAnswerAction::Continue
        } else {
            PlanAnswerAction::Refuse
        };
        let answered = post_plan_act(
            &admin,
            &ctrl,
            session,
            PlanActor::Person,
            PlanAct::Answer {
                action,
                words: text,
                holds,
            },
        )?;
        Ok(next_text(&answered))
    } else {
        post_plan_act(
            &admin,
            &ctrl,
            session,
            PlanActor::Person,
            PlanAct::Stop { reason: text },
        )?;
        Ok("ended".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run::{CommandOutput, RunOptions};
    use crate::test_env::env_of;
    use airport_protocol::{
        PlanHold, PlanLogEntry, PlanLogWhat, PlanStep, PlanStepKind, PlanStepState, PlanText,
    };

    fn sv(items: &[&str]) -> Vec<String> {
        items.iter().map(|v| (*v).to_string()).collect()
    }

    #[test]
    fn parses_validates_formats_and_refuses_no_server_for_person_commands() {
        assert_eq!(
            parse_plan(&sv(&["show", "owl-1"])).unwrap().1,
            PlanAsk::Show
        );
        assert_eq!(
            parse_plan(&sv(&["approve", "owl-1", "2"])).unwrap().1,
            PlanAsk::Answer {
                action: PlanAnswerAction::Approve,
                holds: 2,
                words: String::new()
            }
        );
        assert_eq!(
            parse_plan(&sv(&["continue", "owl-1", "1", "change", "plan"]))
                .unwrap()
                .1,
            PlanAsk::Answer {
                action: PlanAnswerAction::Continue,
                holds: 1,
                words: "change plan".into()
            }
        );
        for bad in [
            &["show"][..],
            &["show", "owl-1", "x"],
            &["continue", "owl-1", "1"],
            &["refuse", "owl-1", "0", "no"],
            &["approve", "owl-1", "01"],
        ] {
            assert_eq!(parse_plan(&sv(bad)).unwrap_err().message, PLAN_USAGE);
        }

        assert!(check_text("flightplan approve", "", false, true).is_ok());
        assert!(check_text("flightplan continue", "   ", true, true).is_err());
        assert!(check_text("flightplan continue", "a\u{0007}b", true, true).is_err());
        assert!(check_text("flightplan continue", "a\u{2028}b", true, true).is_err());
        let tag_err = check_text("flightplan continue", "<\u{200B}hc>", true, true).unwrap_err();
        assert!(tag_err.message.contains("no <hc> or <system-…> tag"));
        assert!(check_text("flightplan continue", "\u{FF1C}system-note>", true, true).is_err());

        struct SpaceRunner;
        impl CommandRunner for SpaceRunner {
            fn run(&self, _: &str, _: &[&str], _: RunOptions<'_>) -> CommandOutput {
                CommandOutput {
                    code: 0,
                    stdout: r#"{"labels":{"herdr.space":"sp1"}}"#.into(),
                    stderr: String::new(),
                }
            }
        }
        let no_srv = run_flightplan_person(
            &sv(&["resume", "s1", "1"]),
            &SpaceRunner,
            &env_of(&[("HC_TERMINAL_ID", "t1")]),
        )
        .unwrap_err();
        assert_eq!(
            no_srv.message,
            "flightplan resume and stop run through the airport program only in server mode"
        );

        let plan = Plan {
            id: 7,
            omp_session_id: "s1".into(),
            state: PlanState::Held,
            base: "main".into(),
            filed: 0,
            closed: None,
            ended: None,
            holds: 2,
            hold: Some(PlanHold {
                reason: PlanHoldReason::Failed,
                step: Some("build".into()),
                text: String::new(),
                value: None,
                since: 1000,
            }),
            objectives: vec![PlanText("Ship parser".into())],
            tickets: vec![42],
            steps: vec![PlanStep {
                id: "build".into(),
                kind: PlanStepKind::Build,
                state: PlanStepState::Open,
                goal: "Write parser".into(),
                criteria: vec![PlanText("tests pass".into())],
                spec: None,
                base_commit_at_start: None,
                result: None,
                dropped: None,
                fails: 3,
                holds_at: 3,
                started: None,
                finished: None,
                checks: vec![],
            }],
            log: vec![PlanLogEntry {
                seq: 1,
                at: 500,
                who: PlanActor::Controller,
                what: PlanLogWhat::Continued,
                step: Some("build".into()),
                text: "fix edge case".into(),
            }],
        };
        let shown = plan_show_text(&plan, 61_000);
        assert!(
            shown.contains(
                "held: failed 1m; held again after a continue: it may be going in circles"
            )
        );
        assert!(shown.contains("hold 2: step build failed 3 checks; continued 1 time"));
        assert!(shown.contains("- controller continued build: \"fix edge case\""));
        assert!(continued_text(&plan, "build").contains("continued 1 time"));
    }
}
