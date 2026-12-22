/** Server implementation of the `plans` domain. */
import { type AirportClient, ClientError } from "../../../client/index.ts";
import { scrub } from "../../../core/format/text.ts";
import { PlanError } from "../../../core/store/plans.ts";
import { actOnServerPlan, toPlan } from "../../../core/store/server-map.ts";
import type { SessionStore } from "../store.ts";
import { fixedServerErrorMessage } from "./index.ts";

type PlansDomain = Pick<SessionStore, "planCurrent" | "planByFlight" | "planFile" | "planAct">;

function throwPlanError(error: unknown): never {
	if (error instanceof ClientError) throw new PlanError(fixedServerErrorMessage(error));
	throw error;
}

export function serverPlans(client: AirportClient): PlansDomain {
	return {
		async planCurrent(_space, ompSessionId) {
			try {
				const plan = await client.plans.getBySession(ompSessionId);
				return plan ? toPlan(plan) : undefined;
			} catch (error) {
				throwPlanError(error);
			}
		},
		async planByFlight(_space, flightId) {
			try {
				const plan = await client.plans.getByFlight(flightId);
				return plan ? toPlan(plan) : undefined;
			} catch (error) {
				throwPlanError(error);
			}
		},
		async planFile(_space, ompSessionId, input) {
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
				if (error instanceof ClientError && (error.status === 400 || error.status === 409)) {
					return { why: scrub(error.message) };
				}
				throwPlanError(error);
			}
		},
		planAct(_space, ompSessionId, act, who) {
			return actOnServerPlan(client, ompSessionId, who, act, { onError: throwPlanError });
		},
	};
}
