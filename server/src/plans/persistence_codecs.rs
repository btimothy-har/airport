//! Enum and JSON column codecs for normalized flight plan tables.

use crate::plans::contract::{
    PlanActor, PlanHold, PlanHoldReason, PlanItemEvent, PlanItemKind, PlanItemState, PlanLogWhat,
    PlanState, PlanStepKind, PlanStepState,
};
use crate::store::{StoreError, internal};
use serde::de::DeserializeOwned;

macro_rules! enum_codec {
    ($ty:ty, $to:ident, $from:ident, $label:literal, { $($var:ident => $str:literal),+ $(,)? }) => {
        pub(super) fn $to(v: $ty) -> &'static str {
            match v { $( <$ty>::$var => $str, )+ }
        }
        pub(super) fn $from(s: &str) -> Result<$ty, StoreError> {
            match s {
                $( $str => Ok(<$ty>::$var), )+
                _ => Err(StoreError::Internal(format!("unknown {}: {s}", $label))),
            }
        }
    };
}

pub(super) fn parse_plan_state(s: &str) -> Result<PlanState, StoreError> {
    match s {
        "active" => Ok(PlanState::Active),
        "held" => Ok(PlanState::Held),
        "complete" => Ok(PlanState::Complete),
        "ended" => Ok(PlanState::Ended),
        _ => Err(StoreError::Internal(format!("unknown plan state: {s}"))),
    }
}

enum_codec!(PlanHoldReason, hold_reason_to_str, parse_hold_reason, "hold reason", {
    Declined => "declined",
    BlockingStanding => "blocking_standing",
    CheckerFailed => "checker_failed",
    Drop => "drop",
    Criteria => "criteria",
    Objective => "objective",
});
enum_codec!(PlanActor, actor_to_str, parse_actor, "plan actor", {
    Pilot => "pilot",
    Checker => "checker",
    Controller => "controller",
    Person => "person",
    Program => "program",
});
enum_codec!(PlanStepKind, step_kind_to_str, parse_step_kind, "step kind", {
    Research => "research",
    Design => "design",
    Spec => "spec",
    Build => "build",
});
enum_codec!(PlanStepState, step_state_to_str, parse_step_state, "step state", {
    Planned => "planned",
    Open => "open",
    Held => "held",
    Checking => "checking",
    Completed => "completed",
    Dropped => "dropped",
});
enum_codec!(PlanItemKind, item_kind_to_str, parse_item_kind, "item kind", {
    Blocking => "blocking",
    Suggestion => "suggestion",
});
enum_codec!(PlanItemState, item_state_to_str, parse_item_state, "item state", {
    Open => "open",
    Fixed => "fixed",
    Declined => "declined",
    Accepted => "accepted",
    Resolved => "resolved",
    StillStanding => "still_standing",
    Actioned => "actioned",
    Ignored => "ignored",
    Duplicate => "duplicate",
});
enum_codec!(PlanItemEvent, item_event_to_str, parse_item_event, "item event", {
    Raised => "raised",
    Fixed => "fixed",
    Declined => "declined",
    Accepted => "accepted",
    Reopened => "reopened",
    Resolved => "resolved",
    StillStanding => "still_standing",
    Actioned => "actioned",
    Ignored => "ignored",
    Duplicate => "duplicate",
});
enum_codec!(PlanLogWhat, log_what_to_str, parse_log_what, "plan log what", {
    Filed => "filed",
    Started => "started",
    Checking => "checking",
    Passed => "passed",
    Failed => "failed",
    Held => "held",
    Continued => "continued",
    Asked => "asked",
    Approved => "approved",
    Refused => "refused",
    Added => "added",
    Moved => "moved",
    Dropped => "dropped",
    Changed => "changed",
    Completed => "completed",
    Stopped => "stopped",
});

pub(super) fn parse_json<T: DeserializeOwned>(
    raw: &str,
    plan_id: i64,
    flight_id: &str,
    col: &str,
) -> Result<T, StoreError> {
    serde_json::from_str(raw).map_err(|err| {
        StoreError::Internal(format!(
            "flight plan {plan_id} of flight {flight_id} has invalid {col} JSON: {err}"
        ))
    })
}

pub(super) fn to_opt_json<T: serde::Serialize>(
    val: Option<&T>,
) -> Result<Option<String>, StoreError> {
    val.map(serde_json::to_string).transpose().map_err(internal)
}

pub(super) type HoldCols<'a> = (
    Option<&'static str>,
    Option<&'a str>,
    Option<&'a str>,
    Option<String>,
    Option<i64>,
);

pub(super) fn hold_columns(hold: Option<&PlanHold>) -> Result<HoldCols<'_>, StoreError> {
    match hold {
        Some(h) => Ok((
            Some(hold_reason_to_str(h.reason)),
            h.step.as_deref(),
            Some(h.text.as_str()),
            to_opt_json(h.value.as_ref())?,
            Some(h.since),
        )),
        None => Ok((None, None, None, None, None)),
    }
}
