/** The pilot's `flightplan` tool: wires pilot ops to the server-owned plan rules, awaits checks without a timeout, and formats reports and status. */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { type Act, current, type ItemAnswer, type NewStep, type Plan, parseStep, type Step, stepName } from "../../core/store/plans.ts";
import { PlanEndInterruptedError } from "../shared/store.ts";
import type { AsyncPlans } from "./index.ts";
import { formatEndResult, formatHeldRequest, formatItemDetail, renderStatus } from "./plan-report.ts";
import { fail, planBase, textOut, type ToolOut } from "./util.ts";

export interface ToolDeps {
	flightId: string;
	plans: () => AsyncPlans;
	now: () => number;
	/** Sends the pilot a step's instructions as a user message. */
	send: (text: string) => void;
}

const OPS = ["file", "start", "answer", "end", "item", "status", "add", "move", "drop", "criteria", "objective"] as const;
const DISPOSITIONS = ["fixed", "declined", "actioned", "ignored", "duplicate"] as const;

/** What each op cannot run without; the others are optional. */
const NEEDS: Record<(typeof OPS)[number], string[]> = {
	file: ["objectives", "steps"],
	start: ["id"],
	answer: ["id", "answers"],
	end: ["id", "result"],
	item: ["item"],
	status: [],
	add: ["step", "goal", "reason"],
	move: ["id", "reason"],
	drop: ["id", "reason"],
	criteria: ["id", "criteria", "reason"],
	objective: ["objectives", "reason"],
};

const stepLabel = (step: Step): string => stepName(step.kind, step.id);

function resolveItemStep(plan: Plan, itemId: string, explicitStepId?: string): { stepId: string } | { why: string } {
	if (explicitStepId !== undefined) return { stepId: explicitStepId };
	const working = current(plan);
	if (working?.items?.some(item => item.id === itemId)) return { stepId: working.id };
	const matches = plan.steps.filter(step => step.items?.some(item => item.id === itemId));
	if (matches.length === 0) return { why: `item ${itemId} not found in plan` };
	if (matches.length > 1) return { why: `item ${itemId} appears in multiple steps (${matches.map(step => step.id).join(", ")}): pass id` };
	return { stepId: matches[0].id };
}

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
		objectives: strings.optional().describe("file, objective: the work you were given, one or more lines; objective replaces the plan's"),
		tickets: z.array(z.number().int()).optional().describe("file: the tickets the plan is for; none when omitted"),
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
			.describe("file: the steps in order, each `step` a `kind` or `kind:id`, with its goal, criteria, and optional line estimate"),
		base: z.string().optional().describe("file: the branch the work is measured from; origin's default branch when omitted"),
		id: z.string().optional().describe("start, answer, end, item, move, drop, criteria: the step's id (the kind's name when the step has no id of its own)"),
		item: z.string().optional().describe("item: the item id whose evidence and history to read (e.g. S1, B1)"),
		spec: z.string().optional().describe("start: the spec sheet a build is held to"),
		result: z.string().optional().describe("end: the step's result in your own words; the step's instructions say what to cover"),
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
			.describe("answer: one or more answers for open items (fixed/actioned with places; declined/ignored with reason; duplicate with duplicate_of)"),
		step: z.string().optional().describe("add: the new step, a `kind` or `kind:id`"),
		goal: z.string().optional().describe("add: the new step's goal"),
		criteria: strings.optional().describe("add: the new step's criteria; criteria: the step's new criteria in full"),
		after: z.string().optional().describe("add, move: the id of the step it goes after; right after the open step when omitted"),
		reason: z.string().optional().describe("add, move, drop, criteria, objective: why the plan changes"),
	});
	type Params = (typeof parameters)["_output"];

	pi.registerTool({
		name: "flightplan",
		label: "Flight plan",
		description:
			"File the flight plan for the work you were given and fly it step by step: the server supplies each step's instructions and runs every check when you end a step. Read skill://flightplan before the first call. Ops: file, start, answer, end, item, status, add, move, drop, criteria, objective.",
		loadMode: "essential",
		parameters,
		execute: async (_toolCallId, rawParams, signal, _onUpdate, ctx) => {
			if (ctx.agent.kind === "sub") return fail("flightplan ops run in the main session");
			const params = rawParams as Params;
			const missing = NEEDS[params.op].find(field => params[field as keyof Params] === undefined);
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
							textOut(`plan ${plan.id} filed.\n${renderStatus(plan, deps.now())}`),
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

					case "item": {
						const plan = await plans.current(deps.flightId);
						if (!plan) return fail("no open flight plan; file one");
						const target = resolveItemStep(plan, params.item!, params.id);
						if ("why" in target) return fail(target.why);
						const found = await plans.item(deps.flightId, target.stepId, params.item!);
						if ("why" in found) return fail(found.why);
						return textOut(formatItemDetail(found.item));
					}

					case "status": {
						const plan = await plans.current(deps.flightId);
						return textOut(plan === undefined ? "no flight plan; file one" : renderStatus(plan, deps.now()));
					}

					case "add": {
						const parsed = parseStep(params.step!);
						if (typeof parsed === "string") return fail(parsed);
						return replyFrom(await act({ do: "add", step: { ...parsed, goal: params.goal!, criteria: params.criteria ?? [] }, after: params.after, reason }), plan => {
							const before = plan.steps[plan.steps.findIndex(step => step.id === parsed.id) - 1];
							return textOut(`added ${stepName(parsed.kind, parsed.id)} ${before === undefined ? "at the front" : `after ${stepLabel(before)}`}`);
						});
					}

					case "move":
						return replyFrom(await act({ do: "move", id, after: params.after, reason }), plan => {
							const before = plan.steps[plan.steps.findIndex(step => step.id === id) - 1];
							return textOut(`moved ${stepLabel(stepIn(plan, id))} ${before === undefined ? "at the front" : `after ${stepLabel(before)}`}`);
						});

					case "drop":
						return replyFrom(await act({ do: "drop", id, reason }), plan => (plan.state === "held" ? asked(plan) : textOut(`dropped ${stepLabel(stepIn(plan, id))}`)));

					case "criteria":
						return replyFrom(await act({ do: "criteria", id, criteria: params.criteria!, reason }), plan => (plan.state === "held" ? asked(plan) : textOut(`criteria of ${stepLabel(stepIn(plan, id))} changed`)));

					case "objective":
						return replyFrom(await act({ do: "objective", objectives: params.objectives!, reason }), asked);
				}
			} catch (error) {
				return fail(`the plan store could not be used: ${error instanceof Error ? error.message : String(error)}`);
			}
		},
	});
}
