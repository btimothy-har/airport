import { AirportError, ClientError } from "./errors.ts";
import { encodeSegment, type HttpClient, parseErrorResponse } from "./http.ts";
import type { components } from "./schema.d.ts";

export type Tower = components["schemas"]["Tower"];
export type TowerListResponse = components["schemas"]["TowerListResponse"];
export type CreateTowerRequest = components["schemas"]["CreateTowerRequest"];
export type UpdateTowerRequest = components["schemas"]["UpdateTowerRequest"];
export type PlaceRef = components["schemas"]["PlaceRef"];
export type WorkingCopyKind = components["schemas"]["WorkingCopyKind"];
export type WorkingCopyRecord = components["schemas"]["WorkingCopyRecord"];
export type FlightEffort = components["schemas"]["FlightEffort"];
export type FlightCondition = components["schemas"]["FlightCondition"];
export type FlightRecord = components["schemas"]["FlightRecord"];
export type FlightListResponse = components["schemas"]["FlightListResponse"];
export type ControllerRecord = components["schemas"]["ControllerRecord"];
export type ControllerState = components["schemas"]["ControllerState"];
export type ConditionEntry = components["schemas"]["ConditionEntry"];
export type UpdateControllerStateRequest = components["schemas"]["UpdateControllerStateRequest"];
export type ControllerNewsResponse = components["schemas"]["ControllerNewsResponse"];
export type MarkControllerReadRequest = components["schemas"]["MarkControllerReadRequest"];
export type InboxCondition = components["schemas"]["InboxCondition"];
export type InboxConditionEntry = components["schemas"]["InboxConditionEntry"];
export type InboxUnreadCounts = components["schemas"]["InboxUnreadCounts"];
export type InboxUnreadEventData = components["schemas"]["InboxUnreadEventData"];
export type ControllerInboxResponse = components["schemas"]["ControllerInboxResponse"];
export type MarkInboxReadRequest = components["schemas"]["MarkInboxReadRequest"];
export type TowerStatusResponse = components["schemas"]["TowerStatusResponse"];
export type TowerStatusFlight = components["schemas"]["TowerStatusFlight"];
export type TowerStatusQueue = components["schemas"]["TowerStatusQueue"];
export type TowerStatusTicketRef = components["schemas"]["TowerStatusTicketRef"];
export type TowerStatusPlanSummary = components["schemas"]["TowerStatusPlanSummary"];
export type TakeUpControllerRequest = components["schemas"]["TakeUpControllerRequest"];
export type ScrubContextResponse = components["schemas"]["ScrubContextResponse"];
export type SessionRecord = components["schemas"]["SessionRecord"];
export type SessionListResponse = components["schemas"]["SessionListResponse"];
export type SessionView = components["schemas"]["SessionView"];
export type SessionViewListResponse = components["schemas"]["SessionViewListResponse"];
export type SessionPresence = components["schemas"]["SessionPresence"];
export type SessionEndedReason = components["schemas"]["SessionEndedReason"];
export type RegisterSessionRequest = components["schemas"]["RegisterSessionRequest"];
export type UpdateSessionRequest = components["schemas"]["UpdateSessionRequest"];
export type EndSessionRequest = components["schemas"]["EndSessionRequest"];
export type SessionActivity = components["schemas"]["SessionActivity"];
export type ReportSessionActivityRequest = components["schemas"]["ReportSessionActivityRequest"];
export type FolderClaim = components["schemas"]["FolderClaim"];
export type FolderClaimHolder = components["schemas"]["FolderClaimHolder"];
export type FolderClaimListResponse = components["schemas"]["FolderClaimListResponse"];
export type FolderClaimConflictResponse = components["schemas"]["FolderClaimConflictResponse"];

export class FolderClaimConflictError extends AirportError {
	constructor(
		message: string,
		readonly claim: FolderClaimHolder,
	) {
		super(message, 409, "folder_claimed");
	}
}

export interface AgentsClient {
	listTowers(): Promise<Tower[]>;
	createTower(req: CreateTowerRequest): Promise<Tower>;
	getTower(towerId: string): Promise<Tower>;
	updateTower(towerId: string, req: UpdateTowerRequest): Promise<Tower>;

	listFlights(towerId: string): Promise<FlightRecord[]>;
	upsertFlight(
		towerId: string,
		flightId: string,
		record: FlightRecord,
		opts?: { expectedTerminal?: string },
	): Promise<FlightRecord>;
	deleteFlight(towerId: string, flightId: string, opts?: { expectedTerminal?: string }): Promise<void>;

	listSessions(towerId: string, prefix?: string): Promise<SessionView[]>;
	registerSession(towerId: string, req: RegisterSessionRequest): Promise<SessionView>;
	updateSession(towerId: string, sessionKey: string, req: UpdateSessionRequest): Promise<SessionView>;
	goodbyeSession(towerId: string, sessionKey: string, req?: EndSessionRequest): Promise<SessionView>;
	reportSessionActivity(towerId: string, sessionKey: string, req: ReportSessionActivityRequest): Promise<SessionView>;
	forgetSessions(towerId: string, prefix: string): Promise<void>;

	getControllerState(towerId: string): Promise<ControllerState>;
	updateControllerState(towerId: string, req: UpdateControllerStateRequest): Promise<ControllerState>;
	getControllerNews(towerId: string, place?: string): Promise<ControllerNewsResponse>;
	markControllerRead(towerId: string, req: MarkControllerReadRequest): Promise<void>;
	getControllerInbox(towerId: string, opts?: { includeStatus?: boolean }): Promise<ControllerInboxResponse>;
	markInboxRead(towerId: string, req: MarkInboxReadRequest): Promise<InboxUnreadCounts>;
	takeUpController(towerId: string, fromTowerId: string): Promise<void>;

	getScrubContext(towerId: string): Promise<ScrubContextResponse>;
	listFolderClaims(placeKey?: string): Promise<FolderClaim[]>;
	claimFolder(towerId: string): Promise<FolderClaim>;
	releaseFolderClaim(towerId: string, opts?: { expectedTokenId?: string }): Promise<void>;
}

export function createAgentsClient(http: HttpClient): AgentsClient {
	return {
		async listTowers() {
			const res = await http.request<TowerListResponse>({
				method: "GET",
				path: "/api/v1/towers",
				errorClass: AirportError,
			});
			return res.towers;
		},

		createTower(req) {
			return http.request<Tower>({
				method: "POST",
				path: "/api/v1/towers",
				body: req,
				errorClass: AirportError,
			});
		},

		getTower(towerId) {
			return http.request<Tower>({
				method: "GET",
				path: `/api/v1/towers/${encodeSegment(towerId)}`,
				errorClass: AirportError,
			});
		},

		updateTower(towerId, req) {
			return http.request<Tower>({
				method: "PATCH",
				path: `/api/v1/towers/${encodeSegment(towerId)}`,
				body: req,
				errorClass: AirportError,
			});
		},

		async listFlights(towerId) {
			const res = await http.request<FlightListResponse>({
				method: "GET",
				path: `/api/v1/towers/${encodeSegment(towerId)}/flights`,
				errorClass: AirportError,
			});
			return res.flights;
		},

		upsertFlight(towerId, flightId, record, opts) {
			return http.request<FlightRecord>({
				method: "PUT",
				path: `/api/v1/towers/${encodeSegment(towerId)}/flights/${encodeSegment(flightId)}`,
				query: { expected_terminal: opts?.expectedTerminal },
				body: record,
				errorClass: AirportError,
			});
		},

		deleteFlight(towerId, flightId, opts) {
			return http.request<void>({
				method: "DELETE",
				path: `/api/v1/towers/${encodeSegment(towerId)}/flights/${encodeSegment(flightId)}`,
				query: { expected_terminal: opts?.expectedTerminal },
				errorClass: AirportError,
			});
		},

		async listSessions(towerId, prefix) {
			const res = await http.request<SessionViewListResponse>({
				method: "GET",
				path: `/api/v1/towers/${encodeSegment(towerId)}/sessions`,
				query: { prefix },
				errorClass: AirportError,
			});
			return res.sessions;
		},

		registerSession(towerId, req) {
			return http.request<SessionView>({
				method: "POST",
				path: `/api/v1/towers/${encodeSegment(towerId)}/sessions`,
				body: req,
				errorClass: AirportError,
			});
		},

		updateSession(towerId, sessionKey, req) {
			return http.request<SessionView>({
				method: "PATCH",
				path: `/api/v1/towers/${encodeSegment(towerId)}/sessions/${encodeSegment(sessionKey)}`,
				body: req,
				errorClass: AirportError,
			});
		},

		goodbyeSession(towerId, sessionKey, req) {
			return http.request<SessionView>({
				method: "POST",
				path: `/api/v1/towers/${encodeSegment(towerId)}/sessions/${encodeSegment(sessionKey)}/goodbye`,
				body: req ?? {},
				errorClass: AirportError,
			});
		},

		reportSessionActivity(towerId, sessionKey, req) {
			return http.request<SessionView>({
				method: "POST",
				path: `/api/v1/towers/${encodeSegment(towerId)}/sessions/${encodeSegment(sessionKey)}/activity`,
				body: req,
				errorClass: AirportError,
			});
		},

		forgetSessions(towerId, prefix) {
			return http.request<void>({
				method: "DELETE",
				path: `/api/v1/towers/${encodeSegment(towerId)}/sessions`,
				query: { prefix },
				errorClass: AirportError,
			});
		},

		getControllerState(towerId) {
			return http.request<ControllerState>({
				method: "GET",
				path: `/api/v1/towers/${encodeSegment(towerId)}/controller`,
				errorClass: AirportError,
			});
		},

		updateControllerState(towerId, req) {
			return http.request<ControllerState>({
				method: "PATCH",
				path: `/api/v1/towers/${encodeSegment(towerId)}/controller`,
				body: req,
				errorClass: AirportError,
			});
		},

		getControllerNews(towerId, place) {
			return http.request<ControllerNewsResponse>({
				method: "GET",
				path: `/api/v1/towers/${encodeSegment(towerId)}/controller/news`,
				query: { place },
				errorClass: AirportError,
			});
		},

		markControllerRead(towerId, req) {
			return http.request<void>({
				method: "POST",
				path: `/api/v1/towers/${encodeSegment(towerId)}/controller/read`,
				body: req,
				errorClass: AirportError,
			});
		},

		getControllerInbox(towerId, opts) {
			return http.request<ControllerInboxResponse>({
				method: "GET",
				path: `/api/v1/towers/${encodeSegment(towerId)}/inbox`,
				query: { include_status: opts?.includeStatus ? "true" : undefined },
				errorClass: AirportError,
			});
		},

		markInboxRead(towerId, req) {
			return http.request<InboxUnreadCounts>({
				method: "POST",
				path: `/api/v1/towers/${encodeSegment(towerId)}/inbox/read`,
				body: req,
				errorClass: AirportError,
			});
		},

		takeUpController(towerId, fromTowerId) {
			const body: TakeUpControllerRequest = { from_tower_id: fromTowerId };
			return http.request<void>({
				method: "POST",
				path: `/api/v1/towers/${encodeSegment(towerId)}/controller/take-up`,
				body,
				errorClass: AirportError,
			});
		},

		getScrubContext(towerId) {
			return http.request<ScrubContextResponse>({
				method: "GET",
				path: `/api/v1/towers/${encodeSegment(towerId)}/scrub-context`,
				errorClass: AirportError,
			});
		},

		async listFolderClaims(placeKey) {
			const res = await http.request<FolderClaimListResponse>({
				method: "GET",
				path: "/api/v1/folder-claims",
				query: { place_key: placeKey },
				errorClass: AirportError,
			});
			return res.claims;
		},

		async claimFolder(towerId) {
			const path = `/api/v1/towers/${encodeSegment(towerId)}/claim`;
			const res = await http.send({ method: "POST", path, errorClass: AirportError });
			if (res.status === 409) {
				const text = await res.text();
				let parsed: Partial<FolderClaimConflictResponse> | undefined;
				try {
					parsed = JSON.parse(text) as Partial<FolderClaimConflictResponse>;
				} catch {
					parsed = undefined;
				}
				if (parsed?.claim && typeof parsed.message === "string") {
					throw new FolderClaimConflictError(parsed.message, parsed.claim);
				}
				throw new AirportError(text || "folder is already claimed", 409, "folder_claimed");
			}
			if (!res.ok) {
				throw await parseErrorResponse(res, "POST", path, AirportError);
			}
			try {
				return (await res.json()) as FolderClaim;
			} catch (error) {
				throw new ClientError(
					`invalid JSON response from POST ${path}`,
					res.status,
					"invalid_response",
					{ cause: error },
				);
			}
		},

		releaseFolderClaim(towerId, opts) {
			return http.request<void>({
				method: "DELETE",
				path: `/api/v1/towers/${encodeSegment(towerId)}/claim`,
				query: { expected_token_id: opts?.expectedTokenId },
				errorClass: AirportError,
			});
		},
	};
}
