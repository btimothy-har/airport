use crate::agents::flights::FlightEventData;
use crate::agents::sessions::SessionPresenceEventData;
use crate::agents::towers::{InboxUnreadEventData, Tower};
use crate::deliveries::{DeliveryCreatedData, DeliveryUpdatedData};
use crate::log::ServerErrorReason;
use crate::message_board::{MessageBoardPostEventData, MessageBoardTopicEventData};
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

pub async fn not_implemented() -> axum::response::Response {
    api_error(
        StatusCode::NOT_IMPLEMENTED,
        "not_implemented",
        "not implemented in this stage",
    )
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
    MessageBoardTopicCreated,
    MessageBoardPostCreated,
    ScratchpadUpdated,
    FlightUpdated,
    PlanUpdated,
    SessionPresenceUpdated,
    InboxUnreadUpdated,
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
            Self::MessageBoardTopicCreated => "message_board_topic_created",
            Self::MessageBoardPostCreated => "message_board_post_created",
            Self::ScratchpadUpdated => "scratchpad_updated",
            Self::FlightUpdated => "flight_updated",
            Self::PlanUpdated => "plan_updated",
            Self::SessionPresenceUpdated => "session_presence_updated",
            Self::InboxUnreadUpdated => "inbox_unread_updated",
            Self::Resync => "resync",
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

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(untagged)]
#[allow(clippy::large_enum_variant)]
pub enum ServerEventData {
    TowerCreated(Tower),
    DeliveryCreated(DeliveryCreatedData),
    DeliveryUpdated(DeliveryUpdatedData),
    WorkspaceMessage(WorkspaceMessageEventData),
    WorkspaceChannelUpdated(WorkspaceChannelUpdatedData),
    WorkspaceUnread(WorkspaceUnreadEventData),
    TicketCreated(TicketCreatedEventData),
    TicketUpdated(TicketUpdatedEventData),
    TicketAssigned(TicketAssignedEventData),
    TicketMetadataUpdated(TicketMetadataUpdatedEventData),
    MessageBoardPostCreated(MessageBoardPostEventData),
    MessageBoardTopicCreated(MessageBoardTopicEventData),
    ScratchpadUpdated(ScratchpadEventData),
    FlightUpdated(FlightEventData),
    PlanUpdated(PlanEventData),
    SessionPresenceUpdated(SessionPresenceEventData),
    InboxUnreadUpdated(InboxUnreadEventData),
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

/// Deserialize a stored `ServerEvent` by dispatching `data` on `event_type`
/// rather than relying on untagged variant order.
pub fn parse_server_event(raw: &str) -> Result<ServerEvent, serde_json::Error> {
    #[derive(Deserialize)]
    struct RawServerEvent {
        id: i64,
        #[serde(rename = "type")]
        event_type: EventType,
        tower_id: Option<String>,
        at: i64,
        data: serde_json::Value,
    }
    let raw_ev: RawServerEvent = serde_json::from_str(raw)?;
    let data = match raw_ev.event_type {
        EventType::TowerCreated => {
            ServerEventData::TowerCreated(serde_json::from_value(raw_ev.data)?)
        }
        EventType::DeliveryCreated => {
            ServerEventData::DeliveryCreated(serde_json::from_value(raw_ev.data)?)
        }
        EventType::DeliveryUpdated => {
            ServerEventData::DeliveryUpdated(serde_json::from_value(raw_ev.data)?)
        }
        EventType::WorkspaceMessage => {
            ServerEventData::WorkspaceMessage(serde_json::from_value(raw_ev.data)?)
        }
        EventType::WorkspaceChannelUpdated => {
            ServerEventData::WorkspaceChannelUpdated(serde_json::from_value(raw_ev.data)?)
        }
        EventType::WorkspaceUnread => {
            ServerEventData::WorkspaceUnread(serde_json::from_value(raw_ev.data)?)
        }
        EventType::TicketCreated => {
            ServerEventData::TicketCreated(serde_json::from_value(raw_ev.data)?)
        }
        EventType::TicketUpdated => {
            ServerEventData::TicketUpdated(serde_json::from_value(raw_ev.data)?)
        }
        EventType::TicketMetadataUpdated => {
            ServerEventData::TicketMetadataUpdated(serde_json::from_value(raw_ev.data)?)
        }
        EventType::TicketAssigned => {
            ServerEventData::TicketAssigned(serde_json::from_value(raw_ev.data)?)
        }
        EventType::MessageBoardTopicCreated => {
            ServerEventData::MessageBoardTopicCreated(serde_json::from_value(raw_ev.data)?)
        }
        EventType::MessageBoardPostCreated => {
            ServerEventData::MessageBoardPostCreated(serde_json::from_value(raw_ev.data)?)
        }
        EventType::ScratchpadUpdated => {
            ServerEventData::ScratchpadUpdated(serde_json::from_value(raw_ev.data)?)
        }
        EventType::FlightUpdated => {
            ServerEventData::FlightUpdated(serde_json::from_value(raw_ev.data)?)
        }
        EventType::PlanUpdated => {
            ServerEventData::PlanUpdated(serde_json::from_value(raw_ev.data)?)
        }
        EventType::SessionPresenceUpdated => {
            ServerEventData::SessionPresenceUpdated(serde_json::from_value(raw_ev.data)?)
        }
        EventType::InboxUnreadUpdated => {
            ServerEventData::InboxUnreadUpdated(serde_json::from_value(raw_ev.data)?)
        }
        EventType::Resync => ServerEventData::Resync(serde_json::from_value(raw_ev.data)?),
    };
    Ok(ServerEvent {
        id: raw_ev.id,
        event_type: raw_ev.event_type,
        tower_id: raw_ev.tower_id,
        at: raw_ev.at,
        data,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::deliveries::{AckMode, DeliveryKind, DeliveryState};
    use crate::plans::PlanState;
    use crate::tickets::TicketState;
    use crate::workspace::{WorkspaceAsk, WorkspaceAuthor, WorkspaceMessage};
    use airport_protocol::{Callsign, FlightId};

    #[test]
    fn every_server_event_variant_round_trips_losslessly() {
        let samples: Vec<(EventType, ServerEventData)> = vec![
            (
                EventType::TowerCreated,
                ServerEventData::TowerCreated(Tower {
                    id: "t1".into(),
                    place_key: "/tmp/repo".into(),
                    controller_terminal_key: None,
                    ended_at: None,
                    workspace_id: None,
                    reports_enabled: false,
                    created_at: 1,
                    label: "repo".into(),
                    folder: "/tmp/repo".into(),
                    space_folder: None,
                    repo: None,
                    controller: None,
                }),
            ),
            (
                EventType::DeliveryCreated,
                ServerEventData::DeliveryCreated(DeliveryCreatedData {
                    delivery_id: 1,
                    terminal_key: "pilot:falcon-1".into(),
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
                        ask: WorkspaceAsk::None,
                        sent_now: false,
                        seen: true,
                        moved_from: None,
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
                    waiting_channels: 0,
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
                    assigned_to: Some("falcon-1".into()),
                }),
            ),
            (
                EventType::MessageBoardTopicCreated,
                ServerEventData::MessageBoardTopicCreated(MessageBoardTopicEventData {
                    topic_id: 3,
                    tower_id: "t1".into(),
                }),
            ),
            (
                EventType::MessageBoardPostCreated,
                ServerEventData::MessageBoardPostCreated(MessageBoardPostEventData {
                    tower_id: "t1".into(),
                    topic_id: 3,
                    post_id: 9,
                    post_count: 4,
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
                    flight_id: Some("f1".into()),
                    state: PlanState::Active,
                    holds: 0,
                }),
            ),
            (
                EventType::SessionPresenceUpdated,
                ServerEventData::SessionPresenceUpdated(SessionPresenceEventData {
                    tower_id: "t1".into(),
                    session_key: "t1/f1@p1".into(),
                    terminal: "p1".into(),
                    run_id: "r1".into(),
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
                EventType::Resync,
                ServerEventData::Resync(ResyncData {
                    reason: ResyncReason::Lagged,
                    latest_id: 42,
                }),
            ),
        ];
        for (idx, (event_type, data)) in samples.into_iter().enumerate() {
            let ev = ServerEvent {
                id: (idx + 1) as i64,
                event_type,
                tower_id: Some("t1".into()),
                at: 1000,
                data,
            };
            let before = serde_json::to_value(&ev).expect("serialize before");
            let raw = serde_json::to_string(&ev).expect("serialize raw");
            let parsed = parse_server_event(&raw).expect("parse_server_event");
            let after = serde_json::to_value(&parsed).expect("serialize after");
            assert_eq!(after, before, "lossy round-trip for {:?}", event_type);
        }
    }
}
