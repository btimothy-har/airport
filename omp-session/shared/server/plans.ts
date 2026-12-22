/** Server implementation of the `plans` domain. */
import { type AirportClient, ClientError } from "../../../client/index.ts";
import { scrub } from "../../../core/format/text.ts";
import { PlanError } from "../../../core/store/plans.ts";
import { actOnFlightPlan, actOnServerPlan, fromItemAnswer, toEndStepResult, toPlan, toPlanItem } from "../../../core/store/server-map.ts";
import type { SessionStore } from "../store.ts";
import { fixedServerErrorMessage } from "./index.ts";

type PlansDomain = Pick<
	SessionStore,
	"planCurrent" | "planFile" | "planAct" | "planByFlight" | "planFileFlight" | "planStartStep" | "planEndStep" | "planItem" | "planActFlight"
>;
function throwPlanError(error: unknown): never {
	if (error instanceof ClientError) throw new PlanError(fixedServerErrorMessage(error));
	throw error;
}

async function mapPlanRefusal<T>(run: () => Promise<T>, opts?: { allowNotFound?: boolean; signal?: AbortSignal }): Promise<T | { why: string }> {
	try {
		return await run();
	} catch (error) {
		if (opts?.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
		const isRefusal =
			error instanceof ClientError &&
			(error.status === 400 || error.status === 409 || (opts?.allowNotFound === true && error.status === 404));
		if (isRefusal) return { why: scrub(error.message) };
		throwPlanError(error);
	}
}

export function serverPlans(client: AirportClient): PlansDomain {
	const withFlightPlan = <T>(flightId: string, run: (planId: number) => Promise<T>, opts?: { allowNotFound?: boolean; signal?: AbortSignal }) =>
		mapPlanRefusal(async () => {
			const existing = await client.plans.getByFlight(flightId);
			if (!existing) return { why: "no open flight plan; file one" } as const;
			return run(existing.id);
		}, opts);

	return {
		async planCurrent(_space, ompSessionId) {
			try {
				const plan = await client.plans.getBySession(ompSessionId);
				return plan ? toPlan(plan) : undefined;
			} catch (error) {
				throwPlanError(error);
			}
		},
		planFile(_space, ompSessionId, input) {
			return mapPlanRefusal(async () => {
				const created = await client.plans.create({
					omp_session_id: ompSessionId,
					objectives: input.objectives,
					tickets: input.tickets,
					base: input.base,
					steps: input.steps,
				});
				return { plan: toPlan(created) };
			});
		},
		planAct(_space, ompSessionId, act, who) {
			return actOnServerPlan(client, ompSessionId, who, act, { onError: throwPlanError });
		},
		async planByFlight(_space, flightId) {
			try {
				const plan = await client.plans.getByFlight(flightId);
				return plan ? toPlan(plan) : undefined;
			} catch (error) {
				throwPlanError(error);
			}
		},
		planFileFlight(_space, flightId, input) {
			return mapPlanRefusal(async () => {
				const created = await client.plans.createFlight({
					flight_id: flightId,
					objectives: input.objectives,
					tickets: input.tickets,
					base: input.base,
					steps: input.steps.map(step => ({
						id: step.id,
						kind: step.kind,
						goal: step.goal,
						criteria: step.criteria,
						...(step.estimateLines !== undefined ? { estimate_lines: step.estimateLines } : {}),
					})),
				});
				return { plan: toPlan(created) };
			});
		},
		planStartStep(_space, flightId, stepId, spec) {
			return withFlightPlan(flightId, async planId => {
				const started = await client.plans.startStep(planId, stepId, spec !== undefined ? { spec } : {});
				return { plan: toPlan(started.plan), prompt: started.prompt };
			});
		},
		planEndStep(_space, flightId, stepId, result, answers, signal) {
			return withFlightPlan(
				flightId,
				async planId => {
					const ended = await client.plans.endStep(
						planId,
						stepId,
						{
							result,
							...(answers !== undefined && answers.length > 0 ? { item_answers: answers.map(fromItemAnswer) } : {}),
						},
						{ signal },
					);
					return toEndStepResult(ended);
				},
				{ signal },
			);
		},
		planItem(_space, flightId, stepId, itemId) {
			return withFlightPlan(
				flightId,
				async planId => {
					const item = await client.plans.getItem(planId, stepId, itemId);
					return { item: toPlanItem(item) };
				},
				{ allowNotFound: true },
			);
		},
		planActFlight(_space, flightId, act, who) {
			return actOnFlightPlan(client, flightId, who, act, { onError: throwPlanError });
		},
	};
}
