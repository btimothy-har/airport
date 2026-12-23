import { PlanError } from "./errors.ts";
import { encodeSegment, type HttpClient, type RequestDelivery } from "./http.ts";
import type { components } from "./schema.d.ts";

export type Plan = components["schemas"]["Plan"];
export type PlanState = components["schemas"]["PlanState"];
export type PlanStep = components["schemas"]["PlanStep"];
export type PlanStepKind = components["schemas"]["PlanStepKind"];
export type PlanStepState = components["schemas"]["PlanStepState"];
export type NewPlanStep = components["schemas"]["NewPlanStep"];
export type PlanAct = components["schemas"]["PlanAct"];
export type PlanActRequest = components["schemas"]["PlanActRequest"];
export type PlanActor = components["schemas"]["PlanActor"];
export type PlanAnswerAction = components["schemas"]["PlanAnswerAction"];
export type PlanEnded = components["schemas"]["PlanEnded"];
export type PlanHold = components["schemas"]["PlanHold"];
export type PlanHoldReason = components["schemas"]["PlanHoldReason"];
export type PlanLogEntry = components["schemas"]["PlanLogEntry"];
export type CreateFlightPlanRequest = components["schemas"]["CreateFlightPlanRequest"];
export type NewFlightPlanStep = components["schemas"]["NewFlightPlanStep"];
export type StartPlanStepRequest = components["schemas"]["StartPlanStepRequest"];
export type StartPlanStepResponse = components["schemas"]["StartPlanStepResponse"];
export type AnswerPlanItemsRequest = components["schemas"]["AnswerPlanItemsRequest"];
export type EndPlanStepRequest = components["schemas"]["EndPlanStepRequest"];
export type EndPlanStepResponse = components["schemas"]["EndPlanStepResponse"];
export type EndStepOutcome = components["schemas"]["EndStepOutcome"];
export type PlanItem = components["schemas"]["PlanItem"];
export type PlanItemKind = components["schemas"]["PlanItemKind"];
export type PlanItemState = components["schemas"]["PlanItemState"];
export type PlanItemEvent = components["schemas"]["PlanItemEvent"];
export type PlanItemHistoryEntry = components["schemas"]["PlanItemHistoryEntry"];
export type PlanItemDisposition = components["schemas"]["PlanItemDisposition"];
export type PlanItemAnswer = components["schemas"]["PlanItemAnswer"];
export type PlanBlockingItemView = components["schemas"]["PlanBlockingItemView"];
export type PlanSuggestionItemView = components["schemas"]["PlanSuggestionItemView"];
export type PlanStepCheckState = components["schemas"]["PlanStepCheckState"];
export type PlanStepPatch = components["schemas"]["PlanStepPatch"];

export interface PlansClient {
	createFlight(req: CreateFlightPlanRequest): Promise<Plan>;
	getByFlight(flightId: string, opts?: { signal?: AbortSignal }): Promise<Plan | undefined>;
	getById(planId: number, opts?: { signal?: AbortSignal }): Promise<Plan | undefined>;
	getStep(planId: number, stepId: string): Promise<PlanStep>;
	startStep(planId: number, stepId: string, req?: StartPlanStepRequest): Promise<StartPlanStepResponse>;
	answerItems(planId: number, stepId: string, req: AnswerPlanItemsRequest): Promise<Plan>;
	endStep(planId: number, stepId: string, req: EndPlanStepRequest, opts?: { signal?: AbortSignal; onDelivery?: (state: RequestDelivery) => void }): Promise<EndPlanStepResponse>;
	act(planId: number, req: PlanActRequest): Promise<Plan>;
}
export function createPlansClient(http: HttpClient): PlansClient {
	return {

		createFlight(req) {
			return http.request<Plan>({
				method: "POST",
				path: "/api/v1/plans/flight",
				body: req,
				errorClass: PlanError,
			});
		},
		async getByFlight(flightId, opts) {
			try {
				return await http.request<Plan>({
					method: "GET",
					path: `/api/v1/plans/by-flight/${encodeSegment(flightId)}`,
					errorClass: PlanError,
					signal: opts?.signal,
				});
			} catch (error) {
				if (error instanceof PlanError && error.status === 404 && error.code === "not_found") return undefined;
				throw error;
			}
		},
		async getById(planId, opts) {
			try {
				return await http.request<Plan>({
					method: "GET",
					path: `/api/v1/plans/${encodeSegment(planId)}`,
					errorClass: PlanError,
					signal: opts?.signal,
				});
			} catch (error) {
				if (error instanceof PlanError && error.status === 404 && error.code === "not_found") return undefined;
				throw error;
			}
		},
		getStep(planId, stepId) {
			return http.request<PlanStep>({
				method: "GET",
				path: `/api/v1/plans/${encodeSegment(planId)}/steps/${encodeSegment(stepId)}`,
				errorClass: PlanError,
			});
		},

		startStep(planId, stepId, req = {}) {
			return http.request<StartPlanStepResponse>({
				method: "POST",
				path: `/api/v1/plans/${encodeSegment(planId)}/steps/${encodeSegment(stepId)}/start`,
				body: req,
				errorClass: PlanError,
			});
		},
		answerItems(planId, stepId, req) {
			return http.request<Plan>({
				method: "POST",
				path: `/api/v1/plans/${encodeSegment(planId)}/steps/${encodeSegment(stepId)}/answers`,
				body: req,
				errorClass: PlanError,
			});
		},

		endStep(planId, stepId, req, opts) {
			return http.request<EndPlanStepResponse>({
				method: "POST",
				path: `/api/v1/plans/${encodeSegment(planId)}/steps/${encodeSegment(stepId)}/end`,
				body: req,
				errorClass: PlanError,
				timeoutMs: null,
				signal: opts?.signal,
				onDelivery: opts?.onDelivery,
			});
		},

		act(planId, req) {
			return http.request<Plan>({
				method: "POST",
				path: `/api/v1/plans/${encodeSegment(planId)}/act`,
				body: req,
				errorClass: PlanError,
			});
		},
	};
}
