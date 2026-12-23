/** The report a `plan_check` delivery carries: a check's result that arrived with no `end` waiting for it. */
import type { Delivery, EndPlanStepResponse } from "../../client/index.ts";
import { toEndStepResult } from "../../core/store/plan-map.ts";
import { formatEndResult } from "./plan-report.ts";

export function planCheckReport(delivery: Delivery): { ok: true; text: string } | { ok: false; reason: string } {
	if (delivery.sender !== "airport") return { ok: false, reason: "with a sender it does not know" };
	const payload = delivery.payload as (EndPlanStepResponse & { step_id?: unknown }) | null;
	if (typeof payload?.step_id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(payload.step_id) || !payload.plan) {
		return { ok: false, reason: "with a payload it does not understand" };
	}
	try {
		const result = toEndStepResult(payload);
		const step = result.plan.steps.find(candidate => candidate.id === payload.step_id);
		if (!step) return { ok: false, reason: "with a step it does not know" };
		const report = formatEndResult(step, result);
		return report.ok ? report : { ok: false, reason: "with a check outcome it does not know" };
	} catch (error) {
		if (!(error instanceof TypeError)) throw error;
		return { ok: false, reason: "with a payload it does not understand" };
	}
}
