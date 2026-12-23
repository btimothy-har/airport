use crate::agents::flights::*;
use crate::agents::sessions::*;
use crate::agents::towers::routes::ListTowersQuery;
use crate::agents::towers::*;
use crate::auth::*;
use crate::checkpoints::*;
use crate::contract::*;
use crate::deliveries::*;
use crate::machine::*;
use crate::message_board::*;
use crate::places::*;
use crate::plans::*;
use crate::scratchpad::*;
use crate::tickets::*;
use crate::workspace::*;
use airport_protocol::{
    Callsign, ConnectionListResponse, ConnectionRecord, FlightId, FlightStatus,
};
use utoipa::{
    Modify, OpenApi,
    openapi::security::{ApiKey, ApiKeyValue, HttpAuthScheme, HttpBuilder, SecurityScheme},
};

#[allow(dead_code)]
mod paths {
    use super::*;

    #[utoipa::path(get, path = "/api/v1/health", responses((status = 200, body = HealthResponse)))]
    pub async fn health() {}

    #[utoipa::path(get, path = "/api/v1/towers", params(ListTowersQuery), responses((status = 200, body = TowerViewListResponse)))]
    pub async fn list_towers() {}

    #[utoipa::path(post, path = "/api/v1/towers", request_body = CreateTowerRequest, responses((status = 201, body = TowerView), (status = 400, body = ErrorResponse), (status = 409, body = ErrorResponse)))]
    pub async fn create_tower() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}", params(("tower_id" = String, Path)), responses((status = 200, body = TowerView), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse)))]
    pub async fn get_tower() {}
    #[utoipa::path(get, path = "/api/v1/events", params(("tower_id" = Option<String>, Query), ("scope" = Option<String>, Query), ("session_key" = Option<String>, Query), ("run_id" = Option<String>, Query)), responses((status = 200, body = ServerEvent, content_type = "text/event-stream"), (status = 409, body = ErrorResponse)))]
    pub async fn stream_events() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/connections", params(("tower_id" = String, Path)), responses((status = 200, body = ConnectionListResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse)))]
    pub async fn list_connections() {}
    #[utoipa::path(get, path = "/auth", params(("t" = String, Query)), responses((status = 302), (status = 401, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn auth_cookie() {}

    #[utoipa::path(get, path = "/api/v1/auth/me", responses((status = 200, body = AuthIdentity), (status = 401, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn auth_me() {}

    #[utoipa::path(post, path = "/api/v1/auth/logout", responses((status = 204), (status = 501, body = ErrorResponse)))]
    pub async fn auth_logout() {}

    #[utoipa::path(get, path = "/api/v1/tokens", responses((status = 200, body = TokenListResponse), (status = 403, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn list_tokens() {}

    #[utoipa::path(post, path = "/api/v1/tokens", request_body = MintTokenRequest, responses((status = 201, body = MintTokenResponse), (status = 403, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn mint_token() {}

    #[utoipa::path(delete, path = "/api/v1/tokens/{token_id}", params(("token_id" = String, Path)), responses((status = 204), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn revoke_token() {}

    #[utoipa::path(get, path = "/api/v1/deliveries", params(("terminal_key" = String, Query), ("state" = Option<DeliveryState>, Query)), responses((status = 200, body = DeliveryListResponse), (status = 501, body = ErrorResponse)))]
    pub async fn list_deliveries() {}

    #[utoipa::path(post, path = "/api/v1/deliveries", params(("wait" = Option<bool>, Query)), request_body = CreateDeliveryRequest, responses((status = 201, body = CreateDeliveryResponse), (status = 200, body = CreateDeliveryResponse), (status = 501, body = ErrorResponse)))]
    pub async fn create_delivery() {}

    #[utoipa::path(get, path = "/api/v1/deliveries/{delivery_id}", params(("delivery_id" = i64, Path)), responses((status = 200, body = Delivery), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn get_delivery() {}

    #[utoipa::path(post, path = "/api/v1/deliveries/{delivery_id}/claim", params(("delivery_id" = i64, Path)), responses((status = 200, body = Delivery), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn claim_delivery() {}

    #[utoipa::path(post, path = "/api/v1/deliveries/{delivery_id}/ack", params(("delivery_id" = i64, Path)), request_body = AckDeliveryRequest, responses((status = 200, body = Delivery), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn ack_delivery() {}

    #[utoipa::path(post, path = "/api/v1/deliveries/{delivery_id}/withdraw", params(("delivery_id" = i64, Path)), responses((status = 200, body = Delivery), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn withdraw_delivery() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/workspace/channels", params(("tower_id" = String, Path), ("show" = Option<WorkspaceShowFilter>, Query), ("word" = Option<String>, Query), ("label" = Option<String>, Query)), responses((status = 200, body = WorkspaceChannelListResponse), (status = 501, body = ErrorResponse)))]
    pub async fn list_workspace_channels() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/workspace/channels", params(("tower_id" = String, Path)), request_body = CreateWorkspaceChannelRequest, responses((status = 201, body = WriteWorkspaceMessageResponse), (status = 400, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn create_workspace_channel() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}", params(("tower_id" = String, Path), ("channel_id" = i64, Path)), responses((status = 200, body = WorkspaceChannelView), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn get_workspace_channel() {}

    #[utoipa::path(patch, path = "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}", params(("tower_id" = String, Path), ("channel_id" = i64, Path)), request_body = UpdateWorkspaceChannelRequest, responses((status = 200, body = WorkspaceChannelView), (status = 400, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn update_workspace_channel() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}/messages", params(("tower_id" = String, Path), ("channel_id" = i64, Path)), request_body = PostWorkspaceMessageRequest, responses((status = 201, body = WriteWorkspaceMessageResponse), (status = 400, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn post_workspace_message() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}/archive", params(("tower_id" = String, Path), ("channel_id" = i64, Path)), responses((status = 200, body = ArchiveWorkspaceChannelResponse), (status = 400, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn archive_workspace_channel() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/workspace/messages/{message_id}/move", params(("tower_id" = String, Path), ("message_id" = i64, Path)), request_body = MoveWorkspaceMessageRequest, responses((status = 201, body = MoveWorkspaceMessageResponse), (status = 400, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn move_workspace_message() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/workspace/seen", params(("tower_id" = String, Path)), request_body = MarkWorkspaceSeenRequest, responses((status = 204), (status = 400, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn mark_workspace_seen() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/workspace/unread", params(("tower_id" = String, Path)), responses((status = 200, body = WorkspaceUnreadResponse), (status = 501, body = ErrorResponse)))]
    pub async fn get_workspace_unread() {}

    // --- Tickets & Labels ---

    #[utoipa::path(get, path = "/api/v1/tickets", params(("place" = Option<Vec<String>>, Query), ("tower_id" = Option<String>, Query), ("state" = Option<Vec<TicketState>>, Query), ("open" = Option<bool>, Query), ("holder" = Option<String>, Query), ("assigned_to" = Option<String>, Query), ("label" = Option<String>, Query)), responses((status = 200, body = TicketListResponse), (status = 501, body = ErrorResponse)))]
    pub async fn list_tickets() {}

    #[utoipa::path(post, path = "/api/v1/tickets", request_body = CreateTicketRequest, responses((status = 201, body = Ticket), (status = 400, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn create_ticket() {}

    #[utoipa::path(post, path = "/api/v1/tickets/release-all", request_body = ReleaseAllTicketsRequest, responses((status = 200, body = ReleaseAllTicketsResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn release_all_tickets() {}

    #[utoipa::path(get, path = "/api/v1/tickets/places", params(("filed_by" = Option<String>, Query)), responses((status = 200, body = TicketPlaceListResponse), (status = 501, body = ErrorResponse)))]
    pub async fn list_ticket_places() {}

    #[utoipa::path(get, path = "/api/v1/tickets/{ticket_id}", params(("ticket_id" = i64, Path)), responses((status = 200, body = TicketView), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn get_ticket() {}

    #[utoipa::path(post, path = "/api/v1/tickets/{ticket_id}/updates", params(("ticket_id" = i64, Path)), request_body = PostTicketUpdateRequest, responses((status = 201, body = PostTicketUpdateResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn post_ticket_update() {}

    #[utoipa::path(patch, path = "/api/v1/tickets/{ticket_id}/metadata", params(("ticket_id" = i64, Path)), request_body = TicketMetadataUpdateRequest, responses((status = 200, body = TicketView), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn update_ticket_metadata() {}

    #[utoipa::path(put, path = "/api/v1/tickets/{ticket_id}/assignment", params(("ticket_id" = i64, Path), ("wait" = Option<bool>, Query)), request_body = AssignTicketRequest, responses((status = 200, body = AssignTicketResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn assign_ticket() {}

    #[utoipa::path(delete, path = "/api/v1/tickets/{ticket_id}/assignment", params(("ticket_id" = i64, Path)), responses((status = 200, body = Ticket), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn withdraw_ticket_assignment() {}

    #[utoipa::path(get, path = "/api/v1/labels", params(("place" = Option<String>, Query)), responses((status = 200, body = LabelListResponse), (status = 501, body = ErrorResponse)))]
    pub async fn list_labels() {}

    #[utoipa::path(patch, path = "/api/v1/labels/{name}", params(("name" = String, Path)), request_body = UpdateLabelColourRequest, responses((status = 200, body = TicketLabel), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn update_label_colour() {}

    // --- Message Board (human reads only; 403 on write) ---

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/message-board/topics", params(("tower_id" = String, Path), ("ticket_id" = Option<i64>, Query)), responses((status = 200, body = MessageBoardTopicListResponse), (status = 501, body = ErrorResponse)))]
    pub async fn list_message_board_topics() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/message-board/topics", params(("tower_id" = String, Path)), request_body = CreateMessageBoardTopicRequest, responses((status = 201, body = MessageBoardTopicView), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn create_message_board_topic() {}

    #[utoipa::path(get, path = "/api/v1/message-board/topics/{topic_id}", params(("topic_id" = i64, Path)), responses((status = 200, body = MessageBoardTopicView), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn get_message_board_topic() {}

    #[utoipa::path(post, path = "/api/v1/message-board/topics/{topic_id}/posts", params(("topic_id" = i64, Path)), request_body = PostMessageBoardMessageRequest, responses((status = 201, body = MessageBoardPost), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn post_message_board_message() {}

    #[utoipa::path(post, path = "/api/v1/message-board/topics/{topic_id}/subscribe", params(("topic_id" = i64, Path)), responses((status = 204), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn subscribe_message_board_topic() {}

    #[utoipa::path(delete, path = "/api/v1/message-board/topics/{topic_id}/subscribe", params(("topic_id" = i64, Path)), responses((status = 204), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn unsubscribe_message_board_topic() {}

    // --- Scratchpad (controller only; 403 for pilot/human) ---

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/scratchpad", params(("tower_id" = String, Path), ("text" = Option<String>, Query, max_length = 200), ("standing_rule" = Option<bool>, Query), ("struck" = Option<bool>, Query), ("all" = Option<bool>, Query), ("limit" = Option<i64>, Query, minimum = 1, maximum = 50), ("ids" = Option<String>, Query, description = "Comma-separated entry IDs (at most 10)")), responses((status = 200, body = ScratchpadListResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn list_scratchpad() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/scratchpad", params(("tower_id" = String, Path)), request_body = CreateScratchpadEntryRequest, responses((status = 201, body = ScratchpadEntry), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn create_scratchpad_entry() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/scratchpad/{entry_id}/strike", params(("tower_id" = String, Path), ("entry_id" = i64, Path)), request_body = StrikeScratchpadEntryRequest, responses((status = 200, body = ScratchpadEntry), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn strike_scratchpad_entry() {}

    // --- Compaction Checkpoints ---

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/checkpoints", params(("tower_id" = String, Path), ("flight" = Option<String>, Query), ("limit" = Option<i64>, Query, minimum = 1, maximum = 200)), responses((status = 200, body = CompactionCheckpointListResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse)))]
    pub async fn list_checkpoints() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/checkpoints", params(("tower_id" = String, Path)), request_body = CreateCompactionCheckpointRequest, responses((status = 201, body = CompactionCheckpoint), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse)))]
    pub async fn create_checkpoint() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/checkpoints/{seq}", params(("tower_id" = String, Path), ("seq" = i64, Path, minimum = 1)), responses((status = 200, body = CompactionCheckpoint), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse)))]
    pub async fn get_checkpoint() {}

    // --- Flights, Sessions, Tower & Controller State ---

    #[utoipa::path(patch, path = "/api/v1/towers/{tower_id}", params(("tower_id" = String, Path)), request_body = UpdateTowerRequest, responses((status = 200, body = TowerView), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn update_tower() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/end", params(("tower_id" = String, Path)), responses((status = 200, body = EndTowerResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse)))]
    pub async fn end_tower() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/flights", params(("tower_id" = String, Path), ("include_closed" = Option<bool>, Query)), responses((status = 200, body = FlightViewListResponse), (status = 501, body = ErrorResponse)))]
    pub async fn list_flights() {}

    #[utoipa::path(put, path = "/api/v1/towers/{tower_id}/flights/{flight_id}", params(("tower_id" = String, Path), ("flight_id" = String, Path), ("expected_terminal" = Option<String>, Query, description = "Compare-and-swap guard: expected current terminal key, or 'none' when expecting no flight record")), request_body = UpsertFlightRequest, responses((status = 200, body = FlightView), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn upsert_flight() {}
    #[utoipa::path(delete, path = "/api/v1/towers/{tower_id}/flights/{flight_id}", params(("tower_id" = String, Path), ("flight_id" = String, Path), ("expected_terminal" = Option<String>, Query, description = "Compare-and-swap guard: expected current terminal key, or 'none' when expecting no flight record")), responses((status = 204), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn delete_flight() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/sessions", params(("tower_id" = String, Path), ("prefix" = Option<String>, Query)), responses((status = 200, body = SessionViewListResponse), (status = 501, body = ErrorResponse)))]
    pub async fn list_sessions() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/sessions", params(("tower_id" = String, Path)), request_body = RegisterSessionRequest, responses((status = 201, body = SessionView), (status = 400, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn register_session() {}

    #[utoipa::path(delete, path = "/api/v1/towers/{tower_id}/sessions", params(("tower_id" = String, Path), ("prefix" = String, Query, min_length = 1)), responses((status = 204), (status = 403, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn forget_sessions() {}

    #[utoipa::path(patch, path = "/api/v1/towers/{tower_id}/sessions/{session_key}", params(("tower_id" = String, Path), ("session_key" = String, Path)), request_body = UpdateSessionRequest, responses((status = 200, body = SessionView), (status = 400, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn update_session() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/controller", params(("tower_id" = String, Path)), responses((status = 200, body = ControllerState), (status = 403, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn get_controller_state() {}

    #[utoipa::path(patch, path = "/api/v1/towers/{tower_id}/controller", params(("tower_id" = String, Path)), request_body = UpdateControllerStateRequest, responses((status = 200, body = ControllerState), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn update_controller_state() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/inbox", params(("tower_id" = String, Path), ("include_status" = Option<bool>, Query)), responses((status = 200, body = ControllerInboxResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse)))]
    pub async fn get_controller_inbox() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/inbox/read", params(("tower_id" = String, Path)), request_body = MarkInboxReadRequest, responses((status = 200, body = InboxUnreadCounts), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse)))]
    pub async fn mark_inbox_read() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/status", params(("tower_id" = String, Path)), responses((status = 200, body = TowerStatusResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse)))]
    pub async fn get_tower_status() {}

    #[utoipa::path(get, path = "/api/v1/towers/{tower_id}/scrub-context", params(("tower_id" = String, Path)), responses((status = 200, body = ScrubContextResponse), (status = 501, body = ErrorResponse)))]
    pub async fn get_scrub_context() {}

    #[utoipa::path(get, path = "/api/v1/folder-claims", params(("place_key" = Option<String>, Query)), responses((status = 200, body = FolderClaimListResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse)))]
    pub async fn list_folder_claims() {}

    #[utoipa::path(post, path = "/api/v1/towers/{tower_id}/claim", params(("tower_id" = String, Path)), responses((status = 200, body = FolderClaim), (status = 401, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = FolderClaimConflictResponse)))]
    pub async fn claim_folder() {}

    #[utoipa::path(delete, path = "/api/v1/towers/{tower_id}/claim", params(("tower_id" = String, Path), ("expected_token_id" = Option<String>, Query)), responses((status = 204), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse)))]
    pub async fn release_folder_claim() {}

    // --- Flight Plans ---

    #[utoipa::path(post, path = "/api/v1/plans/{plan_id}/act", params(("plan_id" = i64, Path)), request_body = PlanActRequest, responses((status = 200, body = Plan), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn act_on_plan() {}

    #[utoipa::path(post, path = "/api/v1/plans/flight", request_body = CreateFlightPlanRequest, responses((status = 201, body = Plan), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn create_flight_plan() {}

    #[utoipa::path(get, path = "/api/v1/plans/by-flight/{flight_id}", params(("flight_id" = String, Path), ("tower_id" = Option<String>, Query)), responses((status = 200, body = Plan), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn get_plan_by_flight() {}

    #[utoipa::path(get, path = "/api/v1/plans/{plan_id}", params(("plan_id" = i64, Path)), responses((status = 200, body = Plan), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn get_plan_by_id() {}

    #[utoipa::path(get, path = "/api/v1/plans/{plan_id}/steps/{step_id}", params(("plan_id" = i64, Path), ("step_id" = String, Path)), responses((status = 200, body = PlanStep), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn get_plan_step() {}

    #[utoipa::path(post, path = "/api/v1/plans/{plan_id}/steps/{step_id}/start", params(("plan_id" = i64, Path), ("step_id" = String, Path)), request_body = StartPlanStepRequest, responses((status = 200, body = StartPlanStepResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn start_plan_step() {}

    #[utoipa::path(post, path = "/api/v1/plans/{plan_id}/steps/{step_id}/answers", params(("plan_id" = i64, Path), ("step_id" = String, Path)), request_body = AnswerPlanItemsRequest, responses((status = 200, body = Plan), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn answer_plan_items() {}

    #[utoipa::path(post, path = "/api/v1/plans/{plan_id}/steps/{step_id}/end", params(("plan_id" = i64, Path), ("step_id" = String, Path)), request_body = EndPlanStepRequest, responses((status = 200, body = EndPlanStepResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn end_plan_step() {}

    // --- Place Settings ---

    #[utoipa::path(get, path = "/api/v1/places", responses((status = 200, body = PlaceSettingsListResponse), (status = 403, body = ErrorResponse)))]
    pub async fn list_places() {}

    #[utoipa::path(get, path = "/api/v1/places/resolve", params(("folder" = String, Query)), responses((status = 200, body = ResolvePlaceSettingsResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse)))]
    pub async fn resolve_place() {}

    #[utoipa::path(put, path = "/api/v1/places", request_body = PutPlaceSettingsRequest, responses((status = 200, body = PlaceSettings), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse)))]
    pub async fn put_place() {}

    #[utoipa::path(patch, path = "/api/v1/places", request_body = PatchPlaceSettingsRequest, responses((status = 200, body = PlaceSettings), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse)))]
    pub async fn patch_place() {}

    #[utoipa::path(delete, path = "/api/v1/places", params(("folder" = String, Query)), responses((status = 204), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse)))]
    pub async fn delete_place() {}

    // --- Machine Actions ---

    #[utoipa::path(post, path = "/api/v1/machine/towers/open", request_body = OpenTowerRequest, responses((status = 200, body = OpenTowerResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 502, body = ErrorResponse), (status = 503, body = ErrorResponse)))]
    pub async fn machine_open_tower() {}

    #[utoipa::path(post, path = "/api/v1/machine/towers/{tower_id}/flights", params(("tower_id" = String, Path)), request_body = NewFlightRequest, responses((status = 201, body = NewFlightResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 500, body = ErrorResponse), (status = 502, body = ErrorResponse), (status = 503, body = ErrorResponse)))]
    pub async fn machine_new_flight() {}

    #[utoipa::path(post, path = "/api/v1/machine/towers/{tower_id}/flights/{flight_id}/start", params(("tower_id" = String, Path), ("flight_id" = String, Path)), responses((status = 200, body = StartFlightResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 502, body = ErrorResponse), (status = 503, body = ErrorResponse)))]
    pub async fn machine_start_flight() {}

    #[utoipa::path(post, path = "/api/v1/machine/towers/{tower_id}/flights/{flight_id}/close", params(("tower_id" = String, Path), ("flight_id" = String, Path)), responses((status = 200, body = CloseFlightResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 502, body = ErrorResponse), (status = 503, body = ErrorResponse)))]
    pub async fn machine_close_flight() {}

    #[utoipa::path(post, path = "/api/v1/machine/towers/{tower_id}/flights/{flight_id}/park", params(("tower_id" = String, Path), ("flight_id" = String, Path)), responses((status = 200, body = ParkFlightResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 502, body = ErrorResponse), (status = 503, body = ErrorResponse)))]
    pub async fn machine_park_flight() {}

    #[utoipa::path(get, path = "/api/v1/machine/towers/{tower_id}/sessions", params(("tower_id" = String, Path), ("flight" = Option<String>, Query), ("limit" = Option<i64>, Query)), responses((status = 200, body = MachineSessionsResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 501, body = ErrorResponse)))]
    pub async fn machine_list_sessions() {}

    #[utoipa::path(post, path = "/api/v1/machine/towers/{tower_id}/messages", params(("tower_id" = String, Path)), request_body = SendMessageRequest, responses((status = 200, body = SendMessageResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 503, body = ErrorResponse)))]
    pub async fn machine_send_message() {}

    #[utoipa::path(post, path = "/api/v1/machine/towers/{tower_id}/flights/{flight_id}/assign", params(("tower_id" = String, Path), ("flight_id" = String, Path)), request_body = AssignFlightRequest, responses((status = 200, body = AssignFlightResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse), (status = 503, body = ErrorResponse)))]
    pub async fn machine_assign_flight() {}

    #[utoipa::path(post, path = "/api/v1/machine/towers/{tower_id}/plans/{plan_id}/answer", params(("tower_id" = String, Path), ("plan_id" = i64, Path)), request_body = AnswerPlanRequest, responses((status = 200, body = AnswerPlanResponse), (status = 400, body = ErrorResponse), (status = 403, body = ErrorResponse), (status = 404, body = ErrorResponse), (status = 409, body = ErrorResponse)))]
    pub async fn machine_answer_plan() {}
}

struct SecurityAddon;

impl Modify for SecurityAddon {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        let components = openapi.components.get_or_insert_with(Default::default);
        components.add_security_scheme(
            "bearerAuth",
            SecurityScheme::Http(HttpBuilder::new().scheme(HttpAuthScheme::Bearer).build()),
        );
        components.add_security_scheme(
            "cookieAuth",
            SecurityScheme::ApiKey(ApiKey::Cookie(ApiKeyValue::new("airport_session"))),
        );
    }
}

#[derive(OpenApi)]
#[openapi(
    info(title = "Airport Server API", version = "0.1.0"),
    modifiers(&SecurityAddon),
    paths(
        paths::health, paths::list_towers, paths::create_tower, paths::get_tower, paths::stream_events,
        paths::list_connections,
        paths::auth_cookie, paths::auth_me, paths::auth_logout, paths::list_tokens, paths::mint_token,
        paths::revoke_token, paths::list_deliveries, paths::create_delivery, paths::get_delivery,
        paths::claim_delivery, paths::ack_delivery, paths::withdraw_delivery,
        paths::list_workspace_channels, paths::create_workspace_channel, paths::get_workspace_channel,
        paths::update_workspace_channel, paths::post_workspace_message, paths::archive_workspace_channel,
        paths::move_workspace_message, paths::mark_workspace_seen, paths::get_workspace_unread,
        paths::list_tickets, paths::create_ticket, paths::release_all_tickets, paths::list_ticket_places,
        paths::get_ticket, paths::post_ticket_update, paths::update_ticket_metadata,
        paths::assign_ticket, paths::withdraw_ticket_assignment, paths::list_labels, paths::update_label_colour,
        paths::list_message_board_topics, paths::create_message_board_topic, paths::get_message_board_topic,
        paths::post_message_board_message, paths::subscribe_message_board_topic, paths::unsubscribe_message_board_topic,
        paths::list_scratchpad, paths::create_scratchpad_entry, paths::strike_scratchpad_entry,
        paths::list_checkpoints, paths::create_checkpoint, paths::get_checkpoint,
        paths::update_tower, paths::end_tower, paths::list_flights, paths::upsert_flight, paths::delete_flight,
        paths::list_sessions, paths::register_session, paths::forget_sessions, paths::update_session,
        paths::get_controller_state, paths::update_controller_state,
        paths::get_controller_inbox, paths::mark_inbox_read, paths::get_tower_status, paths::get_scrub_context,
        paths::act_on_plan,
        paths::list_folder_claims, paths::claim_folder, paths::release_folder_claim,
        paths::create_flight_plan, paths::get_plan_by_flight, paths::get_plan_by_id,
        paths::get_plan_step,
        paths::start_plan_step, paths::answer_plan_items, paths::end_plan_step,
        paths::list_places, paths::resolve_place, paths::put_place, paths::patch_place, paths::delete_place,
        paths::machine_open_tower, paths::machine_new_flight,
        paths::machine_start_flight, paths::machine_close_flight, paths::machine_park_flight,
        paths::machine_list_sessions, paths::machine_send_message, paths::machine_assign_flight,
        paths::machine_answer_plan,
    ),
    components(schemas(
        ErrorResponse, HealthResponse, Tower, TowerView, CreateTowerRequest, EndTowerResponse, TowerListResponse, TowerViewListResponse,
        EventType, ResyncReason, ResyncData, DeliveryCreatedData, DeliveryUpdatedData,
        WorkspaceMessageEventData, WorkspaceChannelUpdatedData, WorkspaceUnreadEventData,
        TicketCreatedEventData, TicketUpdatedEventData, TicketMetadataUpdatedEventData,
        TicketAssignedEventData, MessageBoardTopicEventData, MessageBoardPostEventData,
        ScratchpadEventData, FlightEventData, PlanEventData, SessionPresenceEventData, InboxUnreadEventData,
        ServerEventData, ServerEvent, TokenRole, AuthIdentity, TokenRecord, TokenListResponse,
        MintTokenRequest, MintTokenResponse, DeliveryKind, DeliveryState, AckMode, WaitOutcome,
        Delivery, CreateDeliveryRequest, CreateDeliveryResponse, DeliveryListResponse,
        AckDeliveryRequest, WorkspaceAuthor, WorkspaceAsk, WorkspaceShowFilter,
        WorkspaceMovedFrom, WorkspaceMovedOut, WorkspaceMessage, WorkspaceLastMessage,
        WorkspaceChannelSummary, WorkspaceChannelListResponse, WorkspaceChannelView,
        CreateWorkspaceChannelRequest, PostWorkspaceMessageRequest, WriteWorkspaceMessageResponse,
        UpdateWorkspaceChannelRequest, ArchiveWorkspaceChannelResponse, MoveWorkspaceMessageRequest,
        MoveWorkspaceMessageResponse, MarkWorkspaceSeenRequest, WorkspaceUnseenItem,
        WorkspaceUnreadResponse,
        TicketState, TicketUpdateKind, CloseReason, LabelColour, LabelName, TicketLabel,
        LabelInUse, LabelListResponse, UpdateLabelColourRequest, Ticket, TicketUpdate, TicketRef,
        TicketWaitRef, TicketUnderCount,
        ListedTicket, TicketListResponse, TicketView, TicketPlace, TicketPlaceListResponse,
        CreateTicketRequest, PostTicketUpdateRequest, PostTicketUpdateResponse,
        TicketMetadataUpdateRequest, AssignTicketRequest, AssignTicketResponse,
        ReleaseAllTicketsRequest, ReleaseAllTicketsResponse,
        MessageBoardAuthorKind, MessageBoardPost, MessageBoardTopicSummary,
        MessageBoardTopicListResponse, MessageBoardTopicView,
        CreateMessageBoardTopicRequest, PostMessageBoardMessageRequest,
        ScratchpadEntry, ScratchpadListResponse, CreateScratchpadEntryRequest,
        StrikeScratchpadEntryRequest,
        CompactionReason, CompactionCheckpoint, CompactionCheckpointSummary,
        CompactionCheckpointListResponse, CreateCompactionCheckpointRequest,
        FlightId, Callsign, FlightStatus, FlightEffort, FlightCondition, InboxCondition, InboxConditionEntry, PlaceRef, WorkingCopyKind, WorkingCopyRecord, FlightRecord, UpsertFlightRequest,
        FlightListResponse, FlightView, FlightViewListResponse, ControllerRecord, UpdateTowerRequest, SessionRecord,
        SessionListResponse, SessionPresence, SessionEndedReason, SessionActivity, SessionView,
        SessionViewListResponse, RegisterSessionRequest, UpdateSessionRequest,
        ConditionEntry, ControllerState, UpdateControllerStateRequest,
        InboxUnreadCounts, ControllerInboxResponse, MarkInboxReadRequest,
        TowerStatusTicketRef, TowerStatusPlanSummary, TowerStatusFlight, TowerStatusQueue, TowerStatusResponse,
        ScrubContextResponse,
        PlanText, PlanStepKind, PlanStepState, PlanState, PlanHoldReason, PlanActor,
        PlanAnswerAction, PlanLogWhat,
        PlanStep, PlanLogEntry, PlanHold, PlanEnded, Plan, NewPlanStep, PlanAct,
        PlanActRequest,
        FolderClaim, FolderClaimHolder, FolderClaimListResponse, FolderClaimConflictResponse,
        PlanItemKind, PlanItemState, PlanItemEvent, PlanItemHistoryEntry, PlanItem,
        PlanItemDisposition, PlanItemAnswer, AnswerPlanItemsRequest, PlanStepCheckState, PlanStepPatch,
        CheckerFirstLookItem, CheckerFirstLookReport, CheckerItemStatus, CheckerLaterStatus,
        CheckerNewBlocking, CheckerLaterLookReport, CheckerReport,
        StartPlanStepRequest, StartPlanStepResponse, EndPlanStepRequest, EndStepOutcome,
        PlanBlockingItemView, PlanSuggestionItemView, EndPlanStepResponse,
        NewFlightPlanStep, CreateFlightPlanRequest,
        PlaceSettings, PutPlaceSettingsRequest, PatchPlaceSettingsRequest, PlaceSettingsListResponse, ResolvePlaceSettingsResponse,
        ConnectionRecord, ConnectionListResponse,
        OpenTowerRequest, OpenTowerResponse,
        NewFlightRequest, NewFlightResponse, StartFlightResponse, CloseFlightResponse,
        ParkFlightResponse, MachineSessionKind, MachineSessionEntry, MachineSessionsResponse,
        SendMessageRequest, SendMessageResponse, AssignFlightRequest, AssignFlightResponse,
        AnswerPlanRequest, AnswerPlanResponse,
    ))
)]
pub struct ApiDoc;

pub fn openapi_json() -> String {
    ApiDoc::openapi()
        .to_pretty_json()
        .expect("serialize OpenAPI spec")
        + "\n"
}
#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    #[test]
    fn checked_in_openapi_matches_generated_and_declares_schemes_and_events() {
        let generated = openapi_json();
        let checked_in = include_str!("../../contract/openapi.json");
        assert_eq!(checked_in, generated, "checked-in openapi.json is stale");

        let doc: serde_json::Value = serde_json::from_str(&generated).expect("valid json");
        let schemes = doc["components"]["securitySchemes"]
            .as_object()
            .expect("securitySchemes");
        assert!(schemes.contains_key("bearerAuth"));
        assert!(schemes.contains_key("cookieAuth"));
        assert!(doc["components"]["schemas"]["ServerEvent"].is_object());
        let op_count: usize = doc["paths"]
            .as_object()
            .expect("paths")
            .values()
            .map(|item| item.as_object().expect("path item").len())
            .sum();
        assert_eq!(op_count, 90);
    }

    #[tokio::test]
    async fn every_unimplemented_contract_operation_returns_501_in_build_router() {
        let doc: serde_json::Value = serde_json::from_str(&openapi_json()).expect("valid json");
        let home = std::env::temp_dir().join(format!(
            "airport-openapi-501-{}-{}",
            std::process::id(),
            crate::store::now_ms()
        ));
        std::fs::create_dir_all(&home).expect("create temp dir");
        let store = std::sync::Arc::new(
            crate::store::Store::open_for_test(
                &home.join("airport.db"),
                &home,
                crate::store::StoreConfig::default(),
            )
            .expect("open store"),
        );
        let (events_tx, _) = tokio::sync::broadcast::channel(16);
        let (shutdown_tx, _) = tokio::sync::watch::channel(false);
        let inbox_notifier = std::sync::Arc::new(crate::agents::towers::InboxNotifier::new(
            std::sync::Arc::clone(&store),
            events_tx.clone(),
            crate::agents::towers::store::ClockConfig::default(),
            crate::machine::HerdrFeed::new(),
        ));
        let router = crate::routes::build_router(crate::routes::AppState {
            store: std::sync::Arc::clone(&store),
            events_tx: events_tx.clone(),
            shutdown_tx: shutdown_tx.clone(),
            on_delivery_acked: None,
            request_log: crate::log::RequestLog::noop(),
            in_flight: crate::restart::InFlightTracker::new(),
            connections: crate::connections::ConnectionRegistry::new(),
            inbox_notifier,
            clock: crate::agents::towers::store::ClockConfig::default(),
            herdr: crate::machine::HerdrFeed::new(),
            machine: std::sync::Arc::new(crate::machine::MachineRuntime::for_tests()),
            plan_checks: crate::machine::plan_checks::PlanCheckCoordinator::new(
                std::sync::Arc::clone(&store),
                events_tx.clone(),
                shutdown_tx.clone(),
                crate::machine::HerdrFeed::new(),
                std::sync::Arc::new(crate::machine::MachineRuntime::for_tests()),
            ),
        });
        let implemented: &[(&str, &str)] = &[
            ("get", "/api/v1/health"),
            ("get", "/api/v1/towers"),
            ("post", "/api/v1/towers"),
            ("get", "/api/v1/towers/{tower_id}"),
            ("get", "/api/v1/towers/{tower_id}/connections"),
            ("get", "/api/v1/events"),
            ("get", "/auth"),
            ("get", "/api/v1/auth/me"),
            ("post", "/api/v1/auth/logout"),
            ("get", "/api/v1/tokens"),
            ("post", "/api/v1/tokens"),
            ("delete", "/api/v1/tokens/{token_id}"),
            ("get", "/api/v1/deliveries"),
            ("post", "/api/v1/deliveries"),
            ("get", "/api/v1/deliveries/{delivery_id}"),
            ("post", "/api/v1/deliveries/{delivery_id}/claim"),
            ("post", "/api/v1/deliveries/{delivery_id}/ack"),
            ("post", "/api/v1/deliveries/{delivery_id}/withdraw"),
            ("get", "/api/v1/towers/{tower_id}/workspace/channels"),
            ("post", "/api/v1/towers/{tower_id}/workspace/channels"),
            (
                "get",
                "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}",
            ),
            (
                "post",
                "/api/v1/towers/{tower_id}/workspace/channels/{channel_id}/messages",
            ),
            ("post", "/api/v1/towers/{tower_id}/workspace/seen"),
            ("get", "/api/v1/towers/{tower_id}/workspace/unread"),
            ("get", "/api/v1/towers/{tower_id}/message-board/topics"),
            ("post", "/api/v1/towers/{tower_id}/message-board/topics"),
            ("get", "/api/v1/message-board/topics/{topic_id}"),
            ("post", "/api/v1/message-board/topics/{topic_id}/posts"),
            ("post", "/api/v1/message-board/topics/{topic_id}/subscribe"),
            (
                "delete",
                "/api/v1/message-board/topics/{topic_id}/subscribe",
            ),
            ("get", "/api/v1/towers/{tower_id}/scratchpad"),
            ("post", "/api/v1/towers/{tower_id}/scratchpad"),
            (
                "post",
                "/api/v1/towers/{tower_id}/scratchpad/{entry_id}/strike",
            ),
            ("get", "/api/v1/towers/{tower_id}/checkpoints"),
            ("post", "/api/v1/towers/{tower_id}/checkpoints"),
            ("get", "/api/v1/towers/{tower_id}/checkpoints/{seq}"),
            ("get", "/api/v1/towers/{tower_id}/flights"),
            ("put", "/api/v1/towers/{tower_id}/flights/{flight_id}"),
            ("delete", "/api/v1/towers/{tower_id}/flights/{flight_id}"),
            ("get", "/api/v1/towers/{tower_id}/sessions"),
            ("post", "/api/v1/towers/{tower_id}/sessions"),
            ("delete", "/api/v1/towers/{tower_id}/sessions"),
            ("patch", "/api/v1/towers/{tower_id}/sessions/{session_key}"),
            ("patch", "/api/v1/towers/{tower_id}"),
            ("post", "/api/v1/towers/{tower_id}/end"),
            ("get", "/api/v1/towers/{tower_id}/controller"),
            ("patch", "/api/v1/towers/{tower_id}/controller"),
            ("get", "/api/v1/towers/{tower_id}/scrub-context"),
            ("get", "/api/v1/folder-claims"),
            ("post", "/api/v1/towers/{tower_id}/claim"),
            ("delete", "/api/v1/towers/{tower_id}/claim"),
            ("post", "/api/v1/plans/{plan_id}/act"),
            ("post", "/api/v1/plans/flight"),
            ("get", "/api/v1/plans/by-flight/{flight_id}"),
            ("get", "/api/v1/plans/{plan_id}"),
            ("get", "/api/v1/plans/{plan_id}/steps/{step_id}"),
            ("post", "/api/v1/plans/{plan_id}/steps/{step_id}/start"),
            ("post", "/api/v1/plans/{plan_id}/steps/{step_id}/answers"),
            ("post", "/api/v1/plans/{plan_id}/steps/{step_id}/end"),
            ("get", "/api/v1/tickets"),
            ("post", "/api/v1/tickets"),
            ("post", "/api/v1/tickets/release-all"),
            ("get", "/api/v1/tickets/places"),
            ("get", "/api/v1/tickets/{ticket_id}"),
            ("post", "/api/v1/tickets/{ticket_id}/updates"),
            ("patch", "/api/v1/tickets/{ticket_id}/metadata"),
            ("put", "/api/v1/tickets/{ticket_id}/assignment"),
            ("delete", "/api/v1/tickets/{ticket_id}/assignment"),
            ("get", "/api/v1/labels"),
            ("patch", "/api/v1/labels/{name}"),
            ("get", "/api/v1/places"),
            ("get", "/api/v1/places/resolve"),
            ("put", "/api/v1/places"),
            ("patch", "/api/v1/places"),
            ("delete", "/api/v1/places"),
            ("get", "/api/v1/towers/{tower_id}/inbox"),
            ("post", "/api/v1/towers/{tower_id}/inbox/read"),
            ("get", "/api/v1/towers/{tower_id}/status"),
            ("post", "/api/v1/machine/towers/{tower_id}/flights"),
            ("get", "/api/v1/machine/towers/{tower_id}/sessions"),
            ("post", "/api/v1/machine/towers/{tower_id}/messages"),
            (
                "post",
                "/api/v1/machine/towers/{tower_id}/flights/{flight_id}/assign",
            ),
            (
                "post",
                "/api/v1/machine/towers/{tower_id}/plans/{plan_id}/answer",
            ),
            (
                "post",
                "/api/v1/machine/towers/{tower_id}/flights/{flight_id}/park",
            ),
            ("post", "/api/v1/machine/towers/open"),
            (
                "post",
                "/api/v1/machine/towers/{tower_id}/flights/{flight_id}/close",
            ),
            (
                "post",
                "/api/v1/machine/towers/{tower_id}/flights/{flight_id}/start",
            ),
        ];
        let mut tested = 0;
        for (template, item) in doc["paths"].as_object().expect("paths") {
            let concrete = template
                .replace("{tower_id}", "t1")
                .replace("{token_id}", "tok1")
                .replace("{delivery_id}", "1")
                .replace("{channel_id}", "1")
                .replace("{message_id}", "1")
                .replace("{ticket_id}", "1")
                .replace("{name}", "bug")
                .replace("{topic_id}", "1")
                .replace("{entry_id}", "1")
                .replace("{flight_id}", "falcon-10")
                .replace("{session_key}", "s1")
                .replace("{plan_id}", "1")
                .replace("{step_id}", "build")
                .replace("{item_id}", "B1")
                .replace("{seq}", "1");
            for method_name in item.as_object().expect("path item").keys() {
                if implemented.contains(&(method_name.as_str(), template.as_str())) {
                    continue;
                }
                let method =
                    Method::from_bytes(method_name.to_uppercase().as_bytes()).expect("method");
                let human_token = std::fs::read_to_string(home.join("human-token"))
                    .expect("read human-token")
                    .trim()
                    .to_string();
                let unauth = Request::builder()
                    .method(method.clone())
                    .uri(&concrete)
                    .body(Body::empty())
                    .unwrap();
                let unauth_resp = router.clone().oneshot(unauth).await.unwrap();
                assert_eq!(
                    unauth_resp.status(),
                    StatusCode::UNAUTHORIZED,
                    "unauth {method_name} {concrete}"
                );
                let auth_token = &human_token;
                let req = Request::builder()
                    .method(method)
                    .uri(&concrete)
                    .header("authorization", format!("Bearer {auth_token}"))
                    .body(Body::empty())
                    .unwrap();
                let resp = router.clone().oneshot(req).await.unwrap();
                assert_eq!(
                    resp.status(),
                    StatusCode::NOT_IMPLEMENTED,
                    "{method_name} {concrete}"
                );
                let bytes = resp.into_body().collect().await.unwrap().to_bytes();
                let err: ErrorResponse = serde_json::from_slice(&bytes).expect("error json");
                assert_eq!(err.error, "not_implemented");
                assert_eq!(err.message, "not implemented in this stage");
                tested += 1;
            }
        }
        assert_eq!(tested, 3);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn ticket_update_request_and_response_allow_empty_text() {
        let doc: serde_json::Value = serde_json::from_str(&openapi_json()).expect("valid json");
        for schema in ["TicketUpdate", "PostTicketUpdateRequest"] {
            let text = &doc["components"]["schemas"][schema]["properties"]["text"];
            assert!(
                text.get("minLength").is_none(),
                "{schema}.text must not declare minLength: {text}"
            );
            assert_eq!(text["maxLength"], 8000);
        }
    }
}
