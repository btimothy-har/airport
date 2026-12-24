import { AirportError } from "./errors.ts";
import { encodeSegment, type HttpClient } from "./http.ts";
import type { components } from "./schema.d.ts";

/** Request timeout (ms) for `openTower` (120 s fetch + 600 s setup_command + 60 s margin). */
export const MACHINE_OPEN_TOWER_TIMEOUT_MS = 780_000;
/** Request timeout (ms) for slow machine actions that create/remove working copies or launch/end terminals. */
export const MACHINE_LONG_TIMEOUT_MS = 120_000;
/** Request timeout (ms) for delivery-waiting machine actions (`send`, `assign`, `plans/{plan_id}/answer`), well above the 5 s delivery TTL + 5 s grace window. */
export const MACHINE_DELIVERY_TIMEOUT_MS = 30_000;

export type OpenTowerRequest = components["schemas"]["OpenTowerRequest"];
export type OpenTowerResponse = components["schemas"]["OpenTowerResponse"];
export type NewFlightRequest = components["schemas"]["NewFlightRequest"];
export type NewFlightResponse = components["schemas"]["NewFlightResponse"];
export type StartFlightResponse = components["schemas"]["StartFlightResponse"];
export type CloseFlightResponse = components["schemas"]["CloseFlightResponse"];
export type ParkFlightResponse = components["schemas"]["ParkFlightResponse"];
export type MachineSessionKind = components["schemas"]["MachineSessionKind"];
export type MachineSessionEntry = components["schemas"]["MachineSessionEntry"];
export type MachineSessionsResponse = components["schemas"]["MachineSessionsResponse"];
export type SendMessageRequest = components["schemas"]["SendMessageRequest"];
export type SendMessageResponse = components["schemas"]["SendMessageResponse"];
export type AssignFlightRequest = components["schemas"]["AssignFlightRequest"];
export type AssignFlightResponse = components["schemas"]["AssignFlightResponse"];
export type AnswerPlanRequest = components["schemas"]["AnswerPlanRequest"];
export type AnswerPlanResponse = components["schemas"]["AnswerPlanResponse"];
export type ResetControllerCheckoutResponse = components["schemas"]["ResetControllerCheckoutResponse"];

export interface MachineClient {
	openTower(req: OpenTowerRequest, opts?: { signal?: AbortSignal }): Promise<OpenTowerResponse>;
	/** Deliberately takes no caller `AbortSignal` so caller cancellation cannot cut working-copy or terminal setup/cleanup short. */
	newFlight(towerId: string, req: NewFlightRequest): Promise<NewFlightResponse>;
	/** Deliberately takes no caller `AbortSignal` so caller cancellation cannot cut working-copy or terminal restart short. */
	startFlight(towerId: string, flightId: string): Promise<StartFlightResponse>;
	/** Deliberately takes no caller `AbortSignal` so caller cancellation cannot cut terminal teardown and copy cleanup short. */
	closeFlight(towerId: string, flightId: string): Promise<CloseFlightResponse>;
	parkFlight(towerId: string, flightId: string, opts?: { signal?: AbortSignal }): Promise<ParkFlightResponse>;
	listSessions(
		towerId: string,
		opts?: { flightId?: string; limit?: number; signal?: AbortSignal },
	): Promise<MachineSessionsResponse>;
	sendMessage(towerId: string, req: SendMessageRequest, opts?: { signal?: AbortSignal }): Promise<SendMessageResponse>;
	assignFlight(
		towerId: string,
		flightId: string,
		req: AssignFlightRequest,
		opts?: { signal?: AbortSignal },
	): Promise<AssignFlightResponse>;
	answerPlan(
		towerId: string,
		planId: number,
		req: AnswerPlanRequest,
		opts?: { signal?: AbortSignal },
	): Promise<AnswerPlanResponse>;
	/** Takes no caller `AbortSignal` and no client timeout so the request runs to completion against the server's own step bounds. */
	resetControllerCheckout(towerId: string): Promise<ResetControllerCheckoutResponse>;
}

export function createMachineClient(http: HttpClient): MachineClient {
	return {
		openTower(req, opts) {
			return http.request<OpenTowerResponse>({
				method: "POST",
				path: "/api/v1/machine/towers/open",
				body: req,
				signal: opts?.signal,
				timeoutMs: MACHINE_OPEN_TOWER_TIMEOUT_MS,
				errorClass: AirportError,
			});
		},

		newFlight(towerId, req) {
			return http.request<NewFlightResponse>({
				method: "POST",
				path: `/api/v1/machine/towers/${encodeSegment(towerId)}/flights`,
				body: req,
				timeoutMs: MACHINE_LONG_TIMEOUT_MS,
				errorClass: AirportError,
			});
		},

		startFlight(towerId, flightId) {
			return http.request<StartFlightResponse>({
				method: "POST",
				path: `/api/v1/machine/towers/${encodeSegment(towerId)}/flights/${encodeSegment(flightId)}/start`,
				timeoutMs: MACHINE_LONG_TIMEOUT_MS,
				errorClass: AirportError,
			});
		},

		closeFlight(towerId, flightId) {
			return http.request<CloseFlightResponse>({
				method: "POST",
				path: `/api/v1/machine/towers/${encodeSegment(towerId)}/flights/${encodeSegment(flightId)}/close`,
				timeoutMs: MACHINE_LONG_TIMEOUT_MS,
				errorClass: AirportError,
			});
		},

		parkFlight(towerId, flightId, opts) {
			return http.request<ParkFlightResponse>({
				method: "POST",
				path: `/api/v1/machine/towers/${encodeSegment(towerId)}/flights/${encodeSegment(flightId)}/park`,
				signal: opts?.signal,
				errorClass: AirportError,
			});
		},

		listSessions(towerId, opts) {
			return http.request<MachineSessionsResponse>({
				method: "GET",
				path: `/api/v1/machine/towers/${encodeSegment(towerId)}/sessions`,
				query: { flight_id: opts?.flightId, limit: opts?.limit },
				signal: opts?.signal,
				errorClass: AirportError,
			});
		},

		sendMessage(towerId, req, opts) {
			return http.request<SendMessageResponse>({
				method: "POST",
				path: `/api/v1/machine/towers/${encodeSegment(towerId)}/messages`,
				body: req,
				signal: opts?.signal,
				timeoutMs: MACHINE_DELIVERY_TIMEOUT_MS,
				errorClass: AirportError,
			});
		},

		assignFlight(towerId, flightId, req, opts) {
			return http.request<AssignFlightResponse>({
				method: "POST",
				path: `/api/v1/machine/towers/${encodeSegment(towerId)}/flights/${encodeSegment(flightId)}/assign`,
				body: req,
				signal: opts?.signal,
				timeoutMs: MACHINE_DELIVERY_TIMEOUT_MS,
				errorClass: AirportError,
			});
		},

		answerPlan(towerId, planId, req, opts) {
			return http.request<AnswerPlanResponse>({
				method: "POST",
				path: `/api/v1/machine/towers/${encodeSegment(towerId)}/plans/${encodeSegment(planId)}/answer`,
				body: req,
				signal: opts?.signal,
				timeoutMs: MACHINE_DELIVERY_TIMEOUT_MS,
				errorClass: AirportError,
			});
		},

		resetControllerCheckout(towerId) {
			return http.request<ResetControllerCheckoutResponse>({
				method: "POST",
				path: `/api/v1/machine/towers/${encodeSegment(towerId)}/checkout/reset`,
				timeoutMs: null,
				errorClass: AirportError,
			});
		},
	};
}
