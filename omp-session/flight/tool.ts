/** The pilot's `flightplan` tool: wires pilot ops to the server-owned plan rules, awaits checks without a timeout, and formats reports and status. */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	type Act,
	current,
	declinedSection,
	duration,
	type EndStepResult,
	holdText,
	type Item,
	type ItemAnswer,
	nextText,
	type NewStep,
	type Plan,
	parseStep,
	type Step,
	stepName,
} from "../../core/store/plans.ts";
import type { AsyncPlans } from "./index.ts";
import { fail, oneLine, planBase, textOut, type ToolOut } from "./util.ts";

export interface ToolDeps {
	flightId: string;
	plans: () => AsyncPlans;
	now: () => number;
	/** Sends the pilot a step's instructions as a user message. */
	send: (text: string) => void;
}

const OPS = ["file", "start", "end", "item", "status", "add", "move", "drop", "criteria", "objective"] as const;
const DISPOSITIONS = ["fixed", "declined", "actioned", "ignored", "duplicate"] as const;

/** What each op cannot run without; the others are optional. */
const NEEDS: Record<(typeof OPS)[number], string[]> = {
	file: ["objectives", "steps"],
	start: ["id"],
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

const formatBlockingLines = (blocking: EndStepResult["blocking"]): string[] =>
	blocking.flatMap(item => [`- ${item.id} ${item.title}`, ...item.evidence.split("\n").map(line => `  ${line}`)]);

const formatSuggestionLines = (suggestions: EndStepResult["suggestions"]): string[] =>
	suggestions.map(item => `- ${item.id} ${oneLine(item.title, 200)}`);

function formatEndResult(step: Step, ended: EndStepResult): string {
	const label = stepLabel(step);
	const lines: string[] = [];
	switch (ended.outcome) {
		case "completed":
			lines.push(
				ended.plan.state === "complete"
					? `${label} completed. The flight plan is complete: report it as your assignment says.${declinedSection(ended.plan)}`
					: `${label} completed. Next: ${nextText(ended.plan)}`,
			);
			break;
		case "await_pilot_answers":
			lines.push(`${label} has open suggestions (no blocking items):`);
			if (ended.summary) lines.push(ended.summary);
			lines.push(...formatSuggestionLines(ended.suggestions));
			lines.push("Use flightplan item to read an item's evidence. Call flightplan end again with one answer per open suggestion (actioned, ignored, or duplicate).");
			break;
		case "held_for_pilot":
			lines.push(`${label} has blocking items to address:`);
			if (ended.summary) lines.push(ended.summary);
			lines.push(...formatBlockingLines(ended.blocking));
			if (ended.suggestions.length > 0) {
				lines.push("Suggestions:", ...formatSuggestionLines(ended.suggestions));
			}
			lines.push("Call flightplan end again with one answer per open item (fixed, declined with reason, actioned, ignored, or duplicate).");
			break;
		case "held_for_controller":
			lines.push(`${label} is held for the controller: ${ended.plan.hold ? holdText(ended.plan) : "awaiting controller decision"}.`);
			if (ended.summary) lines.push(ended.summary);
			if (ended.blocking.length > 0) lines.push(...formatBlockingLines(ended.blocking));
			lines.push("Wait for the controller's answer.");
			break;
	}
	if (ended.sizeNotice) lines.push(ended.sizeNotice);
	return lines.join("\n");
}

function formatItemDetail(item: Item): string {
	const lines = [`${item.id} [${item.kind}, ${item.state}] ${item.title}`];
	if (item.duplicateOf) lines.push(`duplicate of: ${item.duplicateOf}`);
	lines.push("evidence:", item.evidence);
	if (item.history.length > 0) {
		lines.push(
			"history:",
			...item.history.map(entry => {
				const look = entry.look !== undefined ? ` (look ${entry.look})` : "";
				const text = entry.text ? `: ${entry.text}` : "";
				return `- ${entry.event} by ${entry.by}${look}${text}`;
			}),
		);
	}
	return lines.join("\n");
}

function resolveItemStep(plan: Plan, itemId: string, explicitStepId?: string): { stepId: string } | { why: string } {
	if (explicitStepId !== undefined) return { stepId: explicitStepId };
	const working = current(plan);
	if (working?.items?.some(item => item.id === itemId)) return { stepId: working.id };
	const matches = plan.steps.filter(step => step.items?.some(item => item.id === itemId));
	if (matches.length === 0) return { why: `item ${itemId} not found in plan` };
	if (matches.length > 1) return { why: `item ${itemId} appears in multiple steps (${matches.map(step => step.id).join(", ")}): pass id` };
	return { stepId: matches[0].id };
}

/** The plan as the pilot reads it: where it stands, every step with its items, and what to do next. */
export function renderStatus(plan: Plan, now: number): string {
	const working = current(plan);
	const lines = [`Flight plan ${plan.id} (${plan.state})`, "objectives:", ...plan.objectives.map(objective => `- ${objective}`)];
	lines.push(plan.tickets.length === 0 ? "no tickets" : `tickets: ${plan.tickets.join(", ")}`, `base: ${plan.base}`);
	for (const step of plan.steps) {
		lines.push(`- ${stepLabel(step)} ${step.state}: ${step.goal}${step.dropped === undefined ? "" : ` — dropped: ${step.dropped}`}`);
		if (step === working && step.criteria.length > 0) {
			lines.push("  criteria:", ...step.criteria.map(criterion => `  - ${criterion}`));
		}
		const items = step.items ?? [];
		if (items.length > 0) {
			lines.push(
				"  items:",
				...items.map(item => {
					const dup = item.duplicateOf ? ` -> ${item.duplicateOf}` : "";
					return `  - ${item.id} [${item.kind}, ${item.state}] ${oneLine(item.title, 200)}${dup}`;
				}),
			);
		}
	}
	if (plan.hold !== undefined) lines.push(`Held: ${holdText(plan)} (held for ${duration(now - plan.hold.since)})`);
	if (plan.ended !== undefined) lines.push(`Ended by ${plan.ended.by}: ${plan.ended.reason}`);
	lines.push(`next: ${nextText(plan)}`);
	return lines.join("\n");
}

/** What the pilot is told when its edit became a request: the controller decides. */
const asked = (plan: Plan): ToolOut =>
	textOut(`the plan is held until the controller decides: ${plan.hold!.text}. Tell the controller with flight send what you ask and why, and wait.`);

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
		id: z.string().optional().describe("start, end, item, move, drop, criteria: the step's id (the kind's name when the step has no id of its own)"),
		item: z.string().optional().describe("item: the item id whose evidence and history to read (e.g. S1, B1)"),
		spec: z.string().optional().describe("start: the spec sheet a build is held to"),
		result: z.string().optional().describe("end: the step's result in your own words; the step's instructions say what to cover"),
		answers: z
			.array(
				z.object({
					id: z.string(),
					disposition: z.enum(DISPOSITIONS),
					reason: z.string().optional(),
					duplicate_of: z.string().optional(),
				}),
			)
			.optional()
			.describe("end: one answer per open item by id (fixed; declined with reason; actioned; ignored; duplicate with duplicate_of)"),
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
			"File the flight plan for the work you were given and fly it step by step: the server supplies each step's instructions and runs every check when you end a step. Read skill://flightplan before the first call. Ops: file, start, end, item, status, add, move, drop, criteria, objective.",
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

					case "end": {
						const answers: ItemAnswer[] | undefined = params.answers?.map(answer => ({
							id: answer.id,
							disposition: answer.disposition,
							...(answer.reason !== undefined ? { reason: answer.reason } : {}),
							...(answer.duplicate_of !== undefined ? { duplicateOf: answer.duplicate_of } : {}),
						}));
						try {
							const ended = await plans.end(deps.flightId, id, params.result!, answers, signal);
							if ("why" in ended) return fail(ended.why);
							return textOut(formatEndResult(stepIn(ended.plan, id), ended));
						} catch (error) {
							if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
								return textOut(`The check for ${id} is still running on the server; its report will arrive as a message when it finishes.`);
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
