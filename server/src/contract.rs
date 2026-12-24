use crate::agents::flights::FlightEventData;
use crate::agents::sessions::SessionPresenceEventData;
use crate::agents::towers::{InboxUnreadEventData, TowerCreatedEventData};
use crate::deliveries::{DeliveryCreatedData, DeliveryUpdatedData};
use crate::log::ServerErrorReason;
use crate::messages::MessageEventData;
use crate::plans::PlanEventData;
use crate::scratchpad::ScratchpadEventData;
use crate::tickets::{
    TicketAssignedEventData, TicketCreatedEventData, TicketMetadataUpdatedEventData,
    TicketUpdatedEventData,
};
use crate::workspace::{
    WorkspaceChannelUpdatedData, WorkspaceMessageEventData, WorkspaceUnreadEventData,
};
use axum::{Json, http::StatusCode, response::IntoResponse};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

pub use airport_protocol::{ErrorResponse, HealthResponse};

/// Builds a JSON error response. For 5xx statuses, a safe static error category (never the raw
/// error text) is attached for `<home>/requests.log`.
pub fn api_error(
    status: StatusCode,
    code: &str,
    msg: impl Into<String>,
) -> axum::response::Response {
    let message = msg.into();
    let mut resp = (
        status,
        Json(ErrorResponse {
            error: code.to_string(),
            message: message.clone(),
        }),
    )
        .into_response();
    if status.is_server_error() {
        resp.extensions_mut()
            .insert(ServerErrorReason(crate::log::classify_server_error(
                status, &message,
            )));
    }
    resp
}

pub use airport_protocol::API_VERSION;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum EventType {
    TowerCreated,
    DeliveryCreated,
    DeliveryUpdated,
    WorkspaceMessage,
    WorkspaceChannelUpdated,
    WorkspaceUnread,
    TicketCreated,
    TicketUpdated,
    TicketMetadataUpdated,
    TicketAssigned,
    MessageCreated,
    ScratchpadUpdated,
    FlightUpdated,
    PlanUpdated,
    SessionPresenceUpdated,
    InboxUnreadUpdated,
    ControllerCheckoutUpdated,
    Resync,
}

impl EventType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::TowerCreated => "tower_created",
            Self::DeliveryCreated => "delivery_created",
            Self::DeliveryUpdated => "delivery_updated",
            Self::WorkspaceMessage => "workspace_message",
            Self::WorkspaceChannelUpdated => "workspace_channel_updated",
            Self::WorkspaceUnread => "workspace_unread",
            Self::TicketCreated => "ticket_created",
            Self::TicketUpdated => "ticket_updated",
            Self::TicketMetadataUpdated => "ticket_metadata_updated",
            Self::TicketAssigned => "ticket_assigned",
            Self::MessageCreated => "message_created",
            Self::ScratchpadUpdated => "scratchpad_updated",
            Self::FlightUpdated => "flight_updated",
            Self::PlanUpdated => "plan_updated",
            Self::SessionPresenceUpdated => "session_presence_updated",
            Self::InboxUnreadUpdated => "inbox_unread_updated",
            Self::ControllerCheckoutUpdated => "controller_checkout_updated",
            Self::Resync => "resync",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "tower_created" => Some(Self::TowerCreated),
            "delivery_created" => Some(Self::DeliveryCreated),
            "delivery_updated" => Some(Self::DeliveryUpdated),
            "workspace_message" => Some(Self::WorkspaceMessage),
            "workspace_channel_updated" => Some(Self::WorkspaceChannelUpdated),
            "workspace_unread" => Some(Self::WorkspaceUnread),
            "ticket_created" => Some(Self::TicketCreated),
            "ticket_updated" => Some(Self::TicketUpdated),
            "ticket_metadata_updated" => Some(Self::TicketMetadataUpdated),
            "ticket_assigned" => Some(Self::TicketAssigned),
            "message_created" => Some(Self::MessageCreated),
            "scratchpad_updated" => Some(Self::ScratchpadUpdated),
            "flight_updated" => Some(Self::FlightUpdated),
            "plan_updated" => Some(Self::PlanUpdated),
            "session_presence_updated" => Some(Self::SessionPresenceUpdated),
            "inbox_unread_updated" => Some(Self::InboxUnreadUpdated),
            "controller_checkout_updated" => Some(Self::ControllerCheckoutUpdated),
            "resync" => Some(Self::Resync),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ResyncReason {
    HistoryPruned,
    InvalidCursor,
    Lagged,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ResyncData {
    pub reason: ResyncReason,
    pub latest_id: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ControllerCheckoutErrorKind {
    FetchFailed,
    NoDefaultBranch,
    CheckoutUnreadable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ControllerCheckoutUpdatedData {
    pub tower_id: String,
    pub checkout_path: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub target: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub error_kind: Option<ControllerCheckoutErrorKind>,
    pub seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(untagged)]
#[allow(clippy::large_enum_variant)]
pub enum ServerEventData {
    TowerCreated(TowerCreatedEventData),
    DeliveryCreated(DeliveryCreatedData),
    DeliveryUpdated(DeliveryUpdatedData),
    WorkspaceMessage(WorkspaceMessageEventData),
    WorkspaceChannelUpdated(WorkspaceChannelUpdatedData),
    WorkspaceUnread(WorkspaceUnreadEventData),
    TicketCreated(TicketCreatedEventData),
    TicketUpdated(TicketUpdatedEventData),
    TicketAssigned(TicketAssignedEventData),
    TicketMetadataUpdated(TicketMetadataUpdatedEventData),
    MessageCreated(MessageEventData),
    ScratchpadUpdated(ScratchpadEventData),
    FlightUpdated(FlightEventData),
    PlanUpdated(PlanEventData),
    SessionPresenceUpdated(SessionPresenceEventData),
    InboxUnreadUpdated(InboxUnreadEventData),
    ControllerCheckoutUpdated(ControllerCheckoutUpdatedData),
    Resync(ResyncData),
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ServerEvent {
    pub id: i64,
    #[serde(rename = "type")]
    pub event_type: EventType,
    pub tower_id: Option<String>,
    pub at: i64,
    pub data: ServerEventData,
}

/// Deserialize a stored event's `data_json` by dispatching on its `event_type`
/// column rather than relying on untagged variant order.
pub fn parse_server_event_data(
    event_type: EventType,
    raw: &str,
) -> Result<ServerEventData, serde_json::Error> {
    Ok(match event_type {
        EventType::TowerCreated => ServerEventData::TowerCreated(serde_json::from_str(raw)?),
        EventType::DeliveryCreated => ServerEventData::DeliveryCreated(serde_json::from_str(raw)?),
        EventType::DeliveryUpdated => ServerEventData::DeliveryUpdated(serde_json::from_str(raw)?),
        EventType::WorkspaceMessage => {
            ServerEventData::WorkspaceMessage(serde_json::from_str(raw)?)
        }
        EventType::WorkspaceChannelUpdated => {
            ServerEventData::WorkspaceChannelUpdated(serde_json::from_str(raw)?)
        }
        EventType::WorkspaceUnread => ServerEventData::WorkspaceUnread(serde_json::from_str(raw)?),
        EventType::TicketCreated => ServerEventData::TicketCreated(serde_json::from_str(raw)?),
        EventType::TicketUpdated => ServerEventData::TicketUpdated(serde_json::from_str(raw)?),
        EventType::TicketMetadataUpdated => {
            ServerEventData::TicketMetadataUpdated(serde_json::from_str(raw)?)
        }
        EventType::TicketAssigned => ServerEventData::TicketAssigned(serde_json::from_str(raw)?),
        EventType::MessageCreated => ServerEventData::MessageCreated(serde_json::from_str(raw)?),
        EventType::ScratchpadUpdated => {
            ServerEventData::ScratchpadUpdated(serde_json::from_str(raw)?)
        }
        EventType::FlightUpdated => ServerEventData::FlightUpdated(serde_json::from_str(raw)?),
        EventType::PlanUpdated => ServerEventData::PlanUpdated(serde_json::from_str(raw)?),
        EventType::SessionPresenceUpdated => {
            ServerEventData::SessionPresenceUpdated(serde_json::from_str(raw)?)
        }
        EventType::InboxUnreadUpdated => {
            ServerEventData::InboxUnreadUpdated(serde_json::from_str(raw)?)
        }
        EventType::ControllerCheckoutUpdated => {
            ServerEventData::ControllerCheckoutUpdated(serde_json::from_str(raw)?)
        }
        EventType::Resync => ServerEventData::Resync(serde_json::from_str(raw)?),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::deliveries::{AckMode, DeliveryKind, DeliveryState};
    use crate::messages::MessageSenderKind;
    use crate::plans::PlanState;
    use crate::tickets::TicketState;
    use crate::workspace::{WorkspaceAuthor, WorkspaceMessage};
    use airport_protocol::{AgentId, Callsign, FlightId, SessionId};

    #[test]
    fn every_server_event_variant_round_trips_losslessly() {
        let samples: Vec<(EventType, ServerEventData)> = vec![
            (
                EventType::TowerCreated,
                ServerEventData::TowerCreated(TowerCreatedEventData {
                    place_key: "/tmp/repo".into(),
                    ended_at: None,
                    workspace_id: None,
                    reports_enabled: false,
                    label: "repo".into(),
                    space_folder: None,
                    repo: None,
                    controller: None,
                }),
            ),
            (
                EventType::DeliveryCreated,
                ServerEventData::DeliveryCreated(DeliveryCreatedData {
                    delivery_id: 1,
                    recipient_agent_id: airport_protocol::AgentId::new("ag_0000000000000001"),
                    sender_agent_id: Some(airport_protocol::AgentId::new("ag_0000000000000002")),
                    kind: DeliveryKind::Direct,
                }),
            ),
            (
                EventType::DeliveryUpdated,
                ServerEventData::DeliveryUpdated(DeliveryUpdatedData {
                    delivery_id: 1,
                    state: DeliveryState::Delivered,
                    ack_mode: Some(AckMode::IdleStarted),
                }),
            ),
            (
                EventType::WorkspaceMessage,
                ServerEventData::WorkspaceMessage(WorkspaceMessageEventData {
                    channel_id: 1,
                    message: WorkspaceMessage {
                        id: 1,
                        channel_id: 1,
                        author_kind: WorkspaceAuthor::Human,
                        text: "hi".into(),
                        seen: true,
                        at: 1,
                    },
                }),
            ),
            (
                EventType::WorkspaceChannelUpdated,
                ServerEventData::WorkspaceChannelUpdated(WorkspaceChannelUpdatedData {
                    channel_id: 1,
                }),
            ),
            (
                EventType::WorkspaceUnread,
                ServerEventData::WorkspaceUnread(WorkspaceUnreadEventData {
                    tower_id: "t1".into(),
                    unread_messages: 1,
                    unread_channels: 1,
                }),
            ),
            (
                EventType::TicketCreated,
                ServerEventData::TicketCreated(TicketCreatedEventData {
                    ticket_id: 10,
                    state: TicketState::New,
                    place_key: "/tmp/repo".into(),
                }),
            ),
            (
                EventType::TicketUpdated,
                ServerEventData::TicketUpdated(TicketUpdatedEventData {
                    ticket_id: 10,
                    state: TicketState::Claimed,
                    update_id: 2,
                }),
            ),
            (
                EventType::TicketMetadataUpdated,
                ServerEventData::TicketMetadataUpdated(TicketMetadataUpdatedEventData {
                    ticket_id: 10,
                }),
            ),
            (
                EventType::TicketAssigned,
                ServerEventData::TicketAssigned(TicketAssignedEventData {
                    ticket_id: 10,
                    flight_id: Some(airport_protocol::FlightId::new("fl_0000000000000001")),
                    callsign: Some(airport_protocol::Callsign::new("falcon-1")),
                }),
            ),
            (
                EventType::MessageCreated,
                ServerEventData::MessageCreated(MessageEventData {
                    message_id: 9,
                    tower_id: "t1".into(),
                    sender_kind: MessageSenderKind::Pilot,
                }),
            ),
            (
                EventType::ScratchpadUpdated,
                ServerEventData::ScratchpadUpdated(ScratchpadEventData {
                    tower_id: "t1".into(),
                    entry_id: 7,
                }),
            ),
            (
                EventType::FlightUpdated,
                ServerEventData::FlightUpdated(FlightEventData {
                    tower_id: "t1".into(),
                    flight_id: FlightId::new("fl_0000000000000001"),
                    callsign: Callsign::new("hawk-1"),
                    removed: false,
                }),
            ),
            (
                EventType::PlanUpdated,
                ServerEventData::PlanUpdated(PlanEventData {
                    plan_id: 5,
                    flight_id: Some(FlightId::new("fl_0000000000000001")),
                    callsign: None,
                    state: PlanState::Active,
                    holds: 0,
                }),
            ),
            (
                EventType::SessionPresenceUpdated,
                ServerEventData::SessionPresenceUpdated(SessionPresenceEventData {
                    tower_id: "tw_0000000000000001".into(),
                    agent_id: AgentId::new("ag_0000000000000001"),
                    session_id: SessionId::new("run_0000000000000001"),
                    flight_id: Some(FlightId::new("fl_0000000000000001")),
                    callsign: Some(Callsign::new("hawk-1")),
                    session_key: "tw_0000000000000001/hawk-1@p1".into(),
                    terminal: "p1".into(),
                    run_id: "run_0000000000000001".into(),
                    presence: airport_protocol::SessionPresence::Live,
                    ended_reason: None,
                }),
            ),
            (
                EventType::InboxUnreadUpdated,
                ServerEventData::InboxUnreadUpdated(InboxUnreadEventData {
                    tower_id: "t1".into(),
                    total: 3,
                    updates: 1,
                    messages: 1,
                    conditions: 1,
                }),
            ),
            (
                EventType::ControllerCheckoutUpdated,
                ServerEventData::ControllerCheckoutUpdated(ControllerCheckoutUpdatedData {
                    tower_id: "tw_0000000000000001".into(),
                    checkout_path: "/work/app/controller-tw_0000000000000001".into(),
                    branch: Some("main".into()),
                    head: Some("1111111111111111111111111111111111111111".into()),
                    target: Some("2222222222222222222222222222222222222222".into()),
                    ahead: 0,
                    behind: 2,
                    error_kind: None,
                    seq: 1,
                }),
            ),
            (
                EventType::ControllerCheckoutUpdated,
                ServerEventData::ControllerCheckoutUpdated(ControllerCheckoutUpdatedData {
                    tower_id: "tw_0000000000000001".into(),
                    checkout_path: "/work/app/controller-tw_0000000000000001".into(),
                    branch: None,
                    head: Some("1111111111111111111111111111111111111111".into()),
                    target: None,
                    ahead: 0,
                    behind: 0,
                    error_kind: Some(ControllerCheckoutErrorKind::FetchFailed),
                    seq: 2,
                }),
            ),
            (
                EventType::Resync,
                ServerEventData::Resync(ResyncData {
                    reason: ResyncReason::Lagged,
                    latest_id: 42,
                }),
            ),
        ];
        for (event_type, data) in samples {
            assert_eq!(
                EventType::parse(event_type.as_str()),
                Some(event_type),
                "EventType::parse round-trip for {:?}",
                event_type
            );
            let before = serde_json::to_value(&data).expect("serialize before");
            let raw = serde_json::to_string(&data).expect("serialize raw");
            let parsed =
                parse_server_event_data(event_type, &raw).expect("parse_server_event_data");
            let after = serde_json::to_value(&parsed).expect("serialize after");
            assert_eq!(after, before, "lossy round-trip for {:?}", event_type);
        }
    }
}
