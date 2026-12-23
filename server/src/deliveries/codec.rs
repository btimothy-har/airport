use crate::deliveries::contract::{AckMode, DeliveryKind, DeliverySenderKind, DeliveryState};

pub(super) fn kind_to_str(k: DeliveryKind) -> &'static str {
    match k {
        DeliveryKind::Assignment => "assignment",
        DeliveryKind::Direct => "direct",
        DeliveryKind::WorkspaceSendNow => "workspace_send_now",
        DeliveryKind::PlanHold => "plan_hold",
        DeliveryKind::PlanCheck => "plan_check",
    }
}

pub(super) fn str_to_kind(s: &str) -> rusqlite::Result<DeliveryKind> {
    match s {
        "assignment" => Ok(DeliveryKind::Assignment),
        "direct" => Ok(DeliveryKind::Direct),
        "workspace_send_now" => Ok(DeliveryKind::WorkspaceSendNow),
        "plan_hold" => Ok(DeliveryKind::PlanHold),
        "plan_check" => Ok(DeliveryKind::PlanCheck),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "kind".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

pub(super) fn state_to_str(s: DeliveryState) -> &'static str {
    match s {
        DeliveryState::Pending => "pending",
        DeliveryState::Claimed => "claimed",
        DeliveryState::Delivered => "delivered",
        DeliveryState::Failed => "failed",
        DeliveryState::Withdrawn => "withdrawn",
    }
}

pub(super) fn str_to_state(s: &str) -> rusqlite::Result<DeliveryState> {
    match s {
        "pending" => Ok(DeliveryState::Pending),
        "claimed" => Ok(DeliveryState::Claimed),
        "delivered" => Ok(DeliveryState::Delivered),
        "failed" => Ok(DeliveryState::Failed),
        "withdrawn" => Ok(DeliveryState::Withdrawn),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "state".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

pub(super) fn ack_to_str(m: AckMode) -> &'static str {
    match m {
        AckMode::IdleStarted => "idle_started",
        AckMode::QueuedAside => "queued_aside",
        AckMode::Failed => "failed",
    }
}

pub(super) fn str_to_ack(s: &str) -> rusqlite::Result<AckMode> {
    match s {
        "idle_started" => Ok(AckMode::IdleStarted),
        "queued_aside" => Ok(AckMode::QueuedAside),
        "failed" => Ok(AckMode::Failed),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "ack_mode".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

pub(super) fn sender_kind_to_str(k: DeliverySenderKind) -> &'static str {
    match k {
        DeliverySenderKind::Controller => "controller",
        DeliverySenderKind::Pilot => "pilot",
        DeliverySenderKind::Program => "program",
        DeliverySenderKind::Human => "human",
    }
}

pub(super) fn str_to_sender_kind(s: &str) -> rusqlite::Result<DeliverySenderKind> {
    match s {
        "controller" => Ok(DeliverySenderKind::Controller),
        "pilot" => Ok(DeliverySenderKind::Pilot),
        "program" => Ok(DeliverySenderKind::Program),
        "human" => Ok(DeliverySenderKind::Human),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "sender_kind".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

pub(super) fn project_sender(sender_kind: DeliverySenderKind, callsign: Option<String>) -> String {
    use crate::agents::identities::store::project_agent_sender;
    use airport_protocol::AgentKind;
    match sender_kind {
        DeliverySenderKind::Controller => {
            project_agent_sender(AgentKind::Controller, None).unwrap()
        }
        DeliverySenderKind::Pilot => {
            project_agent_sender(AgentKind::Pilot, callsign).unwrap_or_default()
        }
        DeliverySenderKind::Program => "airport".to_string(),
        DeliverySenderKind::Human => "human".to_string(),
    }
}
