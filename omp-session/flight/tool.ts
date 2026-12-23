/** The pilot's `flightplan` tool: wires pilot ops to the server-owned plan rules, awaits checks without a timeout, and formats reports and status. */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { formatPlanStatus, formatPlanStep } from "../../core/format/plans.ts";
import { type Act, type ItemAnswer, type NewStep, type Plan, parseStep, type Step, stepName } from "../../core/store/plans.ts";
import { PlanEndInterruptedError } from "../shared/store.ts";
import type { AsyncPlans } from "./index.ts";
import { formatEndResult, formatHeldRequest } from "./plan-report.ts";
import { fail, planBase, textOut, type ToolOut } from "./util.ts";

export interface ToolDeps {
	flightId: string;
	plans: () => AsyncPlans;
	now: () => number;
	/** Sends the pilot a step's instructions as a user message. */
	send: (text: string) => void;
}

const OPS = ["file", "start", "answer", "end", "step", "status", "step-add", "step-move", "step-drop", "step-criteria", "plan-objective"] as const;
const DISPOSITIONS = ["fixed", "declined", "actioned", "ignored", "duplicate"] as const;

/** What each op cannot run without; the others are optional. */
const NEEDS: Record<(typeof OPS)[number], string[]> = {
	file: ["objectives", "steps"],
	start: ["id"],
	answer: ["id", "answers"],
	end: ["id", "result"],
	step: ["id"],
	status: [],
	"step-add": ["step", "goal", "reason"],
	"step-move": ["id", "reason"],
	"step-drop": ["id", "reason"],
	"step-criteria": ["id", "criteria", "reason"],
	"plan-objective": ["objectives", "reason"],
};

const stepLabel = (step: Step): string => stepName(step.kind, step.id);


const BROKEN_WAIT_GUIDANCE =
	"Run flightplan status. If the step is being checked, do not call end again: its result arrives as a message. If status shows a check result for this step that you have not read, that is the result: act on it once, also when a message brings it again.";
const NOT_REACHED = "If status shows neither and the step still waits for your end (open, or held for your answers), the end did not reach the server: call end again.";

/** What the pilot is told when its edit became a request: the controller decides. */
const asked = (plan: Plan): ToolOut => textOut(formatHeldRequest(plan));
/** Registers the pilot's `flightplan` tool. */
export function flightplanTool(pi: ExtensionAPI, deps: ToolDeps): void {
	const z = pi.zod;
	const strings = z.array(z.string());
	const parameters = z.object({
		op: z.enum(OPS),
		objectives: strings.optional().describe("file, plan-objective: work objectives; plan-objective replaces them"),
		tickets: z.array(z.number().int()).optional().describe("file: ticket ids; none when omitted"),
		steps: z
			.array(
				z.object({
					step: z.string(),
					goal: z.string(),
					criteria: strings.optional(),
					estimate_lines: z.number().int().min(1).optional(),
				}),
			)
			.optional()
			.describe("file: steps in order (`kind` or `kind:id`, goal, criteria, optional line estimate)"),
		base: z.string().optional().describe("file: base branch; origin's default when omitted"),
		id: z.string().optional().describe("start, answer, end, step, step-move, step-drop, step-criteria: step id"),
		spec: z.string().optional().describe("start: spec sheet a build is held to"),
		result: z.string().optional().describe("end: step result summary"),
		answers: z
			.array(
				z.object({
					item: z.string(),
					disposition: z.enum(DISPOSITIONS),
					places: strings.optional(),
					reason: z.string().optional(),
					duplicate_of: z.string().optional(),
				}),
			)
			.optional()
			.describe("answer: answers for open items (fixed/actioned: places; declined/ignored: reason; duplicate: duplicate_of)"),
		step: z.string().optional().describe("step-add: new step (`kind` or `kind:id`)"),
		goal: z.string().optional().describe("step-add: new step's goal"),
		criteria: strings.optional().describe("step-add, step-criteria: step criteria in full"),
		after: z.string().optional().describe("step-add, step-move: step id it goes after"),
		reason: z.string().optional().describe("step-add, step-move, step-drop, step-criteria, plan-objective: why the plan changes"),
	});
	type Params = (typeof parameters)["_output"];

	pi.registerTool({
		name: "flightplan",
		label: "Flight plan",
		description:
			"File and fly your flight plan step by step; read skill://flightplan first. Ops: file, start, answer, end, step, status, step-add, step-move, step-drop, step-criteria, plan-objective.",
		loadMode: "essential",
		parameters,
		execute: async (_toolCallId, rawParams, signal, _onUpdate, ctx) => {
			if (ctx.agent.kind === "sub") return fail("flightplan ops run in the main session");
			const params = rawParams as Params;
			const required = NEEDS[params.op];
			if (required === undefined) return fail(`unknown op: ${String(params.op)}`);
			const missing = required.find(field => params[field as keyof Params] === undefined);
			if (missing !== undefined) return fail(`${params.op} needs ${missing}`);

			try {
				const plans = deps.plans();
				const act = (change: Act) => plans.act(deps.flightId, change, "pilot");
				const replyFrom = (result: { plan: Plan } | { why: string }, reply: (plan: Plan) => ToolOut): ToolOut =>
					"why" in result ? fail(result.why) : reply(result.plan);
				const stepIn = (plan: Plan, stepId: string): Step => plan.steps.find(step => step.id === stepId)!;
				const id = params.id!;
				const reason = params.reason!;
				switch (params.op) {
					case "file": {
						const steps: NewStep[] = [];
						for (const { step, goal, criteria, estimate_lines } of params.steps!) {
							const parsed = parseStep(step);
							if (typeof parsed === "string") return fail(parsed);
							steps.push({
								...parsed,
								goal,
								criteria: criteria ?? [],
								...(estimate_lines !== undefined ? { estimateLines: estimate_lines } : {}),
							});
						}
						const tickets = params.tickets ?? [];
						const base = planBase(ctx.cwd, params.base);
						if ("why" in base) return fail(base.why);
						return replyFrom(await plans.file(deps.flightId, { objectives: params.objectives!, tickets, steps, base: base.base }), plan =>
							textOut(`plan ${plan.id} filed.\n${formatPlanStatus(plan, deps.now())}`),
						);
					}

					case "start": {
						const wasOpen = (await plans.current(deps.flightId))?.steps.find(step => step.id === id)?.state === "open";
						const started = await plans.start(deps.flightId, id, params.spec);
						if ("why" in started) return fail(started.why);
						const step = stepIn(started.plan, id);
						deps.send(started.prompt);
						return textOut(wasOpen ? `${stepLabel(step)} is open: its instructions are sent again, as it was started` : `${stepLabel(step)} open`);
					}

					case "answer": {
						const mapped: ItemAnswer[] = params.answers!.map(answer => ({
							item: answer.item,
							disposition: answer.disposition,
							...(answer.places !== undefined ? { places: answer.places } : {}),
							...(answer.reason !== undefined ? { reason: answer.reason } : {}),
							...(answer.duplicate_of !== undefined ? { duplicateOf: answer.duplicate_of } : {}),
						}));
						return replyFrom(await plans.answer(deps.flightId, id, mapped), plan => {
							const step = stepIn(plan, id);
							const openCount = (step.items ?? []).filter(item => item.state === "open" || item.state === "still_standing").length;
							const remaining = openCount === 0 ? "all items answered; call flightplan end" : `${openCount} open item(s) remaining`;
							return textOut(`recorded ${mapped.length} answer(s) on ${stepLabel(step)}; ${remaining}`);
						});
					}

					case "end": {
						if (params.answers !== undefined) {
							return fail("end does not take answers; record item answers with flightplan answer first");
						}
						try {
							const ended = await plans.end(deps.flightId, id, params.result!, signal);
							if ("why" in ended) return fail(ended.why);
							const formatted = formatEndResult(ended.plan.steps.find(step => step.id === id) ?? id, ended);
							return formatted.ok ? textOut(formatted.text) : fail(formatted.why);
						} catch (error) {
							if (error instanceof PlanEndInterruptedError) {
								if (error.delivery === "accepted") {
									const lead =
										error.kind === "aborted"
											? `Stopped waiting for ${id}; the check may still be running on the server.`
											: `Lost connection while waiting for ${id}; the check may still be running on the server.`;
									return textOut(`${lead} ${BROKEN_WAIT_GUIDANCE}`);
								}
								const lead =
									error.kind === "aborted"
										? "Cannot tell whether end reached the server."
										: error.kind === "lost_connection"
											? `Lost connection while ending ${id}; cannot tell whether end reached the server.`
											: `The server returned an error while ending ${id}; cannot tell whether end reached the server.`;
								return textOut(`${lead} ${BROKEN_WAIT_GUIDANCE} ${NOT_REACHED}`);
							}
							if (signal?.aborted || ((error instanceof Error || error instanceof DOMException) && error.name === "AbortError")) {
								return fail(`ending ${id} was cancelled; run flightplan status to check the plan state`);
							}
							throw error;
						}
					}

					case "step": {
						const found = await plans.step(deps.flightId, id);
						if ("why" in found) return fail(found.why);
						return textOut(formatPlanStep(found.planId, found.step));
					}

					case "status": {
						const plan = await plans.current(deps.flightId);
						return textOut(plan === undefined ? "no flight plan; file one" : formatPlanStatus(plan, deps.now()));
					}

					case "step-add": {
						const parsed = parseStep(params.step!);
						if (typeof parsed === "string") return fail(parsed);
						return replyFrom(await act({ do: "add", step: { ...parsed, goal: params.goal!, criteria: params.criteria ?? [] }, after: params.after, reason }), plan => {
							const before = plan.steps[plan.steps.findIndex(step => step.id === parsed.id) - 1];
							return textOut(`added ${stepName(parsed.kind, parsed.id)} ${before === undefined ? "at the front" : `after ${stepLabel(before)}`}`);
						});
					}

					case "step-move":
						return replyFrom(await act({ do: "move", id, after: params.after, reason }), plan => {
							const before = plan.steps[plan.steps.findIndex(step => step.id === id) - 1];
							return textOut(`moved ${stepLabel(stepIn(plan, id))} ${before === undefined ? "at the front" : `after ${stepLabel(before)}`}`);
						});

					case "step-drop":
						return replyFrom(await act({ do: "drop", id, reason }), plan => (plan.state === "held" ? asked(plan) : textOut(`dropped ${stepLabel(stepIn(plan, id))}`)));

					case "step-criteria":
						return replyFrom(await act({ do: "criteria", id, criteria: params.criteria!, reason }), plan => (plan.state === "held" ? asked(plan) : textOut(`criteria of ${stepLabel(stepIn(plan, id))} changed`)));

					case "plan-objective":
						return replyFrom(await act({ do: "objective", objectives: params.objectives!, reason }), asked);
				}
			} catch (error) {
				return fail(`the plan store could not be used: ${error instanceof Error ? error.message : String(error)}`);
			}
		},
	});
}
