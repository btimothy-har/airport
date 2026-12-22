/** Server implementation of the `plans` domain. */
import { type AirportClient, ClientError, type Plan as ServerPlan } from "../../../client/index.ts";
import { scrub } from "../../../core/format/text.ts";
import { PlanError } from "../../../core/store/plans.ts";
import { actOnFlightPlan, fromItemAnswer, toEndStepResult, toPlan, toPlanItem } from "../../../core/store/plan-map.ts";
import { PlanEndInterruptedError, type PlanEndOptions, type SessionStore } from "../store.ts";
import { fixedServerErrorMessage } from "./index.ts";

type PlansDomain = Pick<
	SessionStore,
	"planCurrent" | "planByFlight" | "planFileFlight" | "planStartStep" | "planEndStep" | "planItem" | "planActFlight"
>;
function throwPlanError(error: unknown): never {
	if (error instanceof ClientError) throw new PlanError(fixedServerErrorMessage(error));
	throw error;
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}

function isSignal(opts: AbortSignal | PlanEndOptions | undefined): opts is AbortSignal {
	return opts !== undefined && (opts instanceof AbortSignal || "aborted" in opts);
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
			if (opts?.signal?.aborted) throw opts.signal.reason;
			const existing = await client.plans.getByFlight(flightId, opts?.signal ? { signal: opts.signal } : undefined);
			if (opts?.signal?.aborted) throw opts.signal.reason;
			if (!existing) return { why: "no open flight plan; file one" } as const;
			return run(existing);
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
			return withFlightPlan(flightId, async plan => {
				const started = await client.plans.startStep(plan.id, stepId, spec !== undefined ? { spec } : {});
				return { plan: toPlan(started.plan), prompt: started.prompt };
			});
		},
		planEndStep(_space, flightId, stepId, result, answers, opts) {
			const signal = isSignal(opts) ? opts : opts?.signal;
			const onSent = isSignal(opts) ? undefined : opts?.onSent;
			return withFlightPlan(
				flightId,
				async plan => {
					const step = plan.steps.find(candidate => candidate.id === stepId);
					const checked = step !== undefined && (step.kind === "design" || step.kind === "spec" || step.kind === "build");
					let sent = false;
					try {
						const ended = await client.plans.endStep(
							plan.id,
							stepId,
							{
								result,
								...(answers !== undefined && answers.length > 0 ? { item_answers: answers.map(fromItemAnswer) } : {}),
							},
							{
								signal,
								onSent: () => {
									sent = true;
									onSent?.({ checked });
								},
							},
						);
						return toEndStepResult(ended);
					} catch (error) {
						if (error instanceof ClientError && (error.status === 400 || error.status === 409)) throw error;
						if (checked && sent) {
							if (isAbort(error, signal)) throw new PlanEndInterruptedError(stepId, "aborted", { cause: error });
							if (error instanceof ClientError && error.code === "network_error") {
								throw new PlanEndInterruptedError(stepId, "lost_connection", { cause: error });
							}
							if (error instanceof ClientError && error.status >= 500 && error.status !== 501) {
								throw new PlanEndInterruptedError(stepId, "server_error", { cause: error });
							}
						}
						throw error;
					}
				},
				{ signal },
			);
		},
		planItem(_space, flightId, stepId, itemId) {
			return withFlightPlan(
				flightId,
				async plan => {
					const item = await client.plans.getItem(plan.id, stepId, itemId);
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
