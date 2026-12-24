import { TicketError } from "./errors.ts";
import { encodeSegment, type HttpClient } from "./http.ts";
import type { components, operations } from "./schema.d.ts";

export type HolderKind = components["schemas"]["HolderKind"];
export type Ticket = components["schemas"]["Ticket"];
export type TicketState = components["schemas"]["TicketState"];
export type TicketUpdateKind = components["schemas"]["TicketUpdateKind"];
export type CloseReason = components["schemas"]["CloseReason"];
export type LabelColour = components["schemas"]["LabelColour"];
export type TicketLabel = components["schemas"]["TicketLabel"];
export type LabelInUse = components["schemas"]["LabelInUse"];
export type LabelListResponse = components["schemas"]["LabelListResponse"];
export type UpdateLabelColourRequest = components["schemas"]["UpdateLabelColourRequest"];
export type TicketRef = components["schemas"]["TicketRef"];
export type TicketWaitRef = components["schemas"]["TicketWaitRef"];
export type TicketUnderCount = components["schemas"]["TicketUnderCount"];
export type TicketLinkKind = components["schemas"]["TicketLinkKind"];
export type TicketLink = components["schemas"]["TicketLink"];
export type TicketUpdate = components["schemas"]["TicketUpdate"];
export type ListedTicket = components["schemas"]["ListedTicket"];
export type TicketListResponse = components["schemas"]["TicketListResponse"];
export type TicketView = components["schemas"]["TicketView"];
export type TicketPlace = components["schemas"]["TicketPlace"];
export type TicketPlaceListResponse = components["schemas"]["TicketPlaceListResponse"];
export type CreateTicketRequest = components["schemas"]["CreateTicketRequest"];
export type PostTicketUpdateRequest = components["schemas"]["PostTicketUpdateRequest"];
export type PostTicketUpdateResponse = components["schemas"]["PostTicketUpdateResponse"];
export type TicketMetadataUpdateRequest = components["schemas"]["TicketMetadataUpdateRequest"];
export type AssignTicketRequest = components["schemas"]["AssignTicketRequest"];
export type AssignTicketResponse = components["schemas"]["AssignTicketResponse"];
export type ReleaseAllTicketsRequest = components["schemas"]["ReleaseAllTicketsRequest"];
export type ReleaseAllTicketsResponse = components["schemas"]["ReleaseAllTicketsResponse"];

export type TicketListQuery = NonNullable<operations["list_tickets"]["parameters"]["query"]>;

export interface TicketsClient {
	list(query?: TicketListQuery): Promise<ListedTicket[]>;
	create(req: CreateTicketRequest): Promise<Ticket>;
	get(ticketId: number): Promise<TicketView>;
	postUpdate(ticketId: number, req: PostTicketUpdateRequest): Promise<PostTicketUpdateResponse>;
	updateMetadata(ticketId: number, req: TicketMetadataUpdateRequest): Promise<TicketView>;
	assign(ticketId: number, req: AssignTicketRequest, opts?: { wait?: boolean; signal?: AbortSignal }): Promise<AssignTicketResponse>;
	withdrawAssignment(ticketId: number): Promise<Ticket>;
	releaseAll(req: ReleaseAllTicketsRequest): Promise<Ticket[]>;
	listPlaces(filedBy?: string): Promise<TicketPlace[]>;
	listLabels(place?: string): Promise<LabelInUse[]>;
	updateLabelColour(name: string, colour: LabelColour): Promise<TicketLabel>;
}

export function createTicketsClient(http: HttpClient): TicketsClient {
	return {
		async list(query) {
			const res = await http.request<TicketListResponse>({
				method: "GET",
				path: "/api/v1/tickets",
				query,
				errorClass: TicketError,
			});
			return res.tickets;
		},

		create(req) {
			return http.request<Ticket>({
				method: "POST",
				path: "/api/v1/tickets",
				body: req,
				errorClass: TicketError,
			});
		},

		get(ticketId) {
			return http.request<TicketView>({
				method: "GET",
				path: `/api/v1/tickets/${encodeSegment(ticketId)}`,
				errorClass: TicketError,
			});
		},

		postUpdate(ticketId, req) {
			return http.request<PostTicketUpdateResponse>({
				method: "POST",
				path: `/api/v1/tickets/${encodeSegment(ticketId)}/updates`,
				body: req,
				errorClass: TicketError,
			});
		},

		updateMetadata(ticketId, req) {
			return http.request<TicketView>({
				method: "PATCH",
				path: `/api/v1/tickets/${encodeSegment(ticketId)}/metadata`,
				body: req,
				errorClass: TicketError,
			});
		},

		assign(ticketId, req, opts) {
			return http.request<AssignTicketResponse>({
				method: "PUT",
				path: `/api/v1/tickets/${encodeSegment(ticketId)}/assignment`,
				query: { wait: opts?.wait },
				body: req,
				signal: opts?.signal,
				errorClass: TicketError,
			});
		},

		withdrawAssignment(ticketId) {
			return http.request<Ticket>({
				method: "DELETE",
				path: `/api/v1/tickets/${encodeSegment(ticketId)}/assignment`,
				errorClass: TicketError,
			});
		},

		async releaseAll(req) {
			const res = await http.request<ReleaseAllTicketsResponse>({
				method: "POST",
				path: "/api/v1/tickets/release-all",
				body: req,
				errorClass: TicketError,
			});
			return res.tickets;
		},

		async listPlaces(filedBy) {
			const res = await http.request<TicketPlaceListResponse>({
				method: "GET",
				path: "/api/v1/tickets/places",
				query: { filed_by: filedBy },
				errorClass: TicketError,
			});
			return res.places;
		},

		async listLabels(place) {
			const res = await http.request<LabelListResponse>({
				method: "GET",
				path: "/api/v1/labels",
				query: { place },
				errorClass: TicketError,
			});
			return res.labels;
		},

		updateLabelColour(name, colour) {
			const body: UpdateLabelColourRequest = { colour };
			return http.request<TicketLabel>({
				method: "PATCH",
				path: `/api/v1/labels/${encodeSegment(name)}`,
				body,
				errorClass: TicketError,
			});
		},
	};
}
