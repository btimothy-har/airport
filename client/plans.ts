import { PlanError } from "./errors.ts";
import { encodeSegment, type HttpClient } from "./http.ts";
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
export type PlanCheck = components["schemas"]["PlanCheck"];
export type PlanCommandResult = components["schemas"]["PlanCommandResult"];
export type PlanEnded = components["schemas"]["PlanEnded"];
export type PlanFinding = components["schemas"]["PlanFinding"];
export type PlanFindingAnswer = components["schemas"]["PlanFindingAnswer"];
export type PlanFindingDisposition = components["schemas"]["PlanFindingDisposition"];
export type PlanHold = components["schemas"]["PlanHold"];
export type PlanHoldReason = components["schemas"]["PlanHoldReason"];
export type PlanLogEntry = components["schemas"]["PlanLogEntry"];
export type PlanPriority = components["schemas"]["PlanPriority"];
export type PlanVerdict = components["schemas"]["PlanVerdict"];
export type CreatePlanRequest = components["schemas"]["CreatePlanRequest"];
export type PlanItem = components["schemas"]["PlanItem"];
export type PlanItemKind = components["schemas"]["PlanItemKind"];
export type PlanItemState = components["schemas"]["PlanItemState"];
export type PlanItemEvent = components["schemas"]["PlanItemEvent"];
export type PlanItemHistoryEntry = components["schemas"]["PlanItemHistoryEntry"];

export interface PlansClient {
	create(req: CreatePlanRequest): Promise<Plan>;
	get(planId: number): Promise<Plan>;
	getBySession(ompSessionId: string): Promise<Plan | undefined>;
	getByFlight(flightId: string): Promise<Plan | undefined>;
	act(planId: number, req: PlanActRequest): Promise<Plan>;
}

export function createPlansClient(http: HttpClient): PlansClient {
	return {
		create(req) {
			return http.request<Plan>({
				method: "POST",
				path: "/api/v1/plans",
				body: req,
				errorClass: PlanError,
			});
		},

		get(planId) {
			return http.request<Plan>({
				method: "GET",
				path: `/api/v1/plans/${encodeSegment(planId)}`,
				errorClass: PlanError,
			});
		},

		async getBySession(ompSessionId) {
			try {
				return await http.request<Plan>({
					method: "GET",
					path: `/api/v1/plans/by-session/${encodeSegment(ompSessionId)}`,
					errorClass: PlanError,
				});
			} catch (error) {
				if (error instanceof PlanError && error.status === 404 && error.code === "not_found") return undefined;
				throw error;
			}
		},
		async getByFlight(flightId) {
			try {
				return await http.request<Plan>({
					method: "GET",
					path: `/api/v1/plans/by-flight/${encodeSegment(flightId)}`,
					errorClass: PlanError,
				});
			} catch (error) {
				if (error instanceof PlanError && error.status === 404 && error.code === "not_found") return undefined;
				throw error;
			}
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
