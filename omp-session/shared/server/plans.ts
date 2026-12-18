/** Server implementation of the `plans` domain. */
import { type AirportClient, ClientError } from "../../../client/index.ts";
import { scrub } from "../../../core/format/text.ts";
import { PlanError } from "../../../core/store/plan-store.ts";
import { fromPlanAct, toPlan } from "../../../core/store/server-map.ts";
import type { SessionStore } from "../store.ts";
import { fixedServerErrorMessage } from "./index.ts";

type PlansDomain = Pick<SessionStore, "planCurrent" | "planFile" | "planAct">;

function planFailure(error: unknown): { why: string } {
	if (error instanceof ClientError) {
		// Exception to fixed-word mapping (Part 2): a plan's 400/409 refusal (`why`) is the server's own rule text, passed through scrubbed.
		if (error.status === 400 || error.status === 409) return { why: scrub(error.message) };
		throw new PlanError(fixedServerErrorMessage(error));
	}
	throw error;
}

export function serverPlans(client: AirportClient): PlansDomain {
	return {
		async planCurrent(_space, ompSessionId) {
			try {
				const plan = await client.plans.getBySession(ompSessionId);
				return plan ? toPlan(plan) : undefined;
			} catch (error) {
				if (error instanceof ClientError) throw new PlanError(fixedServerErrorMessage(error));
				throw error;
			}
		},
		async planFile(_space, ompSessionId, input, _now) {
			try {
				const created = await client.plans.create({
					omp_session_id: ompSessionId,
					objectives: input.objectives,
					tickets: input.tickets,
					base: input.base,
					steps: input.steps,
				});
				return { plan: toPlan(created) };
			} catch (error) {
				return planFailure(error);
			}
		},
		async planAct(_space, ompSessionId, act, who, _now) {
			try {
				const existing = await client.plans.getBySession(ompSessionId);
				if (!existing) return { why: "no open flight plan; file one" };
				const updated = await client.plans.act(existing.id, {
					by: who,
					act: fromPlanAct(act),
				});
				return { plan: toPlan(updated) };
			} catch (error) {
				return planFailure(error);
			}
		},
	};
}
