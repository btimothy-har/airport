/** Server implementation of the `plans` domain. */
import { type AirportClient, ClientError, type RequestDelivery, type Plan as ServerPlan } from "../../../client/index.ts";
import { scrub } from "../../../core/format/text.ts";
import { PlanError } from "../../../core/store/plans.ts";
import { actOnFlightPlan, fromItemAnswer, toEndStepResult, toPlan, toPlanStep } from "../../../core/store/plan-map.ts";
import { PlanEndInterruptedError, type SessionStore } from "../store.ts";
import { fixedServerErrorMessage } from "./index.ts";

type PlansDomain = Pick<
	SessionStore,
	"planByFlight" | "planById" | "planFileFlight" | "planStartStep" | "planAnswerItems" | "planEndStep" | "planStep" | "planStepById" | "planActFlight"
>;
function throwPlanError(error: unknown): never {
	if (error instanceof ClientError) throw new PlanError(fixedServerErrorMessage(error));
	throw error;
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}

async function mapPlanRefusal<T>(run: () => Promise<T>, opts?: { allowNotFound?: boolean; signal?: AbortSignal }): Promise<T | { why: string }> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof PlanEndInterruptedError) throw error;
		const isRefusal =
			error instanceof ClientError &&
			(error.status === 400 || error.status === 409 || (opts?.allowNotFound === true && error.status === 404));
		if (isRefusal) return { why: scrub(error.message) };
		if (isAbort(error, opts?.signal)) throw error;
		throwPlanError(error);
	}
}

export function serverPlans(client: AirportClient): PlansDomain {
	const withFlightPlan = <T>(flightId: string, run: (plan: ServerPlan) => Promise<T>, opts?: { allowNotFound?: boolean; signal?: AbortSignal }) =>
		mapPlanRefusal(async () => {
			const existing = await client.plans.getByFlight(flightId, opts?.signal ? { signal: opts.signal } : undefined);
			if (!existing) return { why: "no open flight plan; file one" } as const;
			return run(existing);
		}, opts);

	return {
		async planByFlight(_space, flightId) {
			try {
				const plan = await client.plans.getByFlight(flightId);
				return plan ? toPlan(plan) : undefined;
			} catch (error) {
				throwPlanError(error);
			}
		},
		async planById(_space, planId) {
			try {
				const plan = await client.plans.getById(planId);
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
			return withFlightPlan(flightId, async plan => {
				const started = await client.plans.startStep(plan.id, stepId, spec !== undefined ? { spec } : {});
				return { plan: toPlan(started.plan), prompt: started.prompt };
			});
		},
		planAnswerItems(_space, flightId, stepId, answers) {
			return withFlightPlan(
				flightId,
				async plan => {
					const updated = await client.plans.answerItems(plan.id, stepId, { answers: answers.map(fromItemAnswer) });
					return { plan: toPlan(updated) };
				},
				{ allowNotFound: true },
			);
		},
		planEndStep(_space, flightId, stepId, result, signal) {
			return withFlightPlan(
				flightId,
				async plan => {
					const step = plan.steps.find(candidate => candidate.id === stepId);
					const checked = step !== undefined && (step.kind === "design" || step.kind === "spec" || step.kind === "build");
					let delivery: RequestDelivery | undefined;
					try {
						const ended = await client.plans.endStep(
							plan.id,
							stepId,
							{ result },
							{
								signal,
								onDelivery: state => {
									delivery = state;
								},
							},
						);
						return toEndStepResult(ended);
					} catch (error) {
						if (error instanceof ClientError && (error.status === 400 || error.status === 409)) throw error;
						if (checked && delivery !== undefined) {
							if (isAbort(error, signal)) throw new PlanEndInterruptedError(stepId, "aborted", delivery, { cause: error });
							if (error instanceof ClientError && error.code === "network_error") {
								throw new PlanEndInterruptedError(stepId, "lost_connection", delivery, { cause: error });
							}
							if (error instanceof ClientError && error.status >= 500 && error.status !== 501) {
								throw new PlanEndInterruptedError(stepId, "server_error", delivery, { cause: error });
							}
						}
						throw error;
					}
				},
				{ signal },
			);
		},
		planStep(_space, flightId, stepId) {
			return withFlightPlan(
				flightId,
				async plan => {
					const step = await client.plans.getStep(plan.id, stepId);
					return { planId: plan.id, step: toPlanStep(step) };
				},
				{ allowNotFound: true },
			);
		},
		planStepById(_space, planId, stepId) {
			return mapPlanRefusal(
				async () => {
					const step = await client.plans.getStep(planId, stepId);
					return { step: toPlanStep(step) };
				},
				{ allowNotFound: true },
			);
		},
		planActFlight(_space, flightId, act, who) {
			return actOnFlightPlan(client, flightId, who, act, { onError: throwPlanError });
		},
	};
}
