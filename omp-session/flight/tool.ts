/** The pilot's `flightplan` tool: each op checks the pilot's input, asks the outside world what it must, makes one change through the store and words the reply from the plan it returns. */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { type Act, current, duration, holdText, nextText, type NewStep, type Plan, parseStep, type Step, stepName } from "../../core/store/plans.ts";
import { CHECKER, dispatchCall, listsAgent } from "./checker.ts";
import { planBase, resolveCommits } from "./commits.ts";
import type { AsyncPlans } from "./index.ts";
import { type KindDef, kindDef, type KindName, renderPrompt } from "./kinds.ts";
import { fail, textOut, type ToolOut } from "./util.ts";

export interface ToolDeps {
	plans: () => AsyncPlans;
	kinds: ReadonlyMap<KindName, KindDef>;
	now: () => number;
	/** Sends the pilot a step's instructions as a user message. */
	send: (text: string) => void;
}

const OPS = ["file", "start", "end", "status", "add", "move", "drop", "criteria", "objective"] as const;
/** What each op cannot run without; the others are optional. */
const NEEDS: Record<(typeof OPS)[number], string[]> = {
	file: ["objectives", "steps"],
	start: ["id"],
	end: ["id", "result"],
	status: [],
	add: ["step", "goal", "reason"],
	move: ["id", "reason"],
	drop: ["id", "reason"],
	criteria: ["id", "criteria", "reason"],
	objective: ["objectives", "reason"],
};

const stepLabel = (step: Step): string => stepName(step.kind, step.id);

/** The plan as the pilot reads it: where it stands, what each step is, and what to do next. */
export function renderStatus(plan: Plan, now: number): string {
	const working = current(plan);
	const lines = [`Flight plan ${plan.id} (${plan.state})`, "objectives:", ...plan.objectives.map(objective => `- ${objective}`)];
	lines.push(plan.tickets.length === 0 ? "no tickets" : `tickets: ${plan.tickets.join(", ")}`, `base: ${plan.base}`);
	for (const step of plan.steps) {
		lines.push(`- ${stepLabel(step)} ${step.state}: ${step.goal}${step.dropped === undefined ? "" : ` — dropped: ${step.dropped}`}`);
		if (step !== working) continue;
		lines.push("  criteria:", ...step.criteria.map(criterion => `  - ${criterion}`));
		for (const check of step.checks) {
			lines.push(
				`  check ${check.n}: ${check.verdict ?? "running"}`,
				...check.findings.map(finding => {
					const ans = finding.answer;
					const tag = ans === undefined ? "" : ans.reason === undefined ? ` [${ans.disposition}]` : ` [${ans.disposition}: ${ans.reason}]`;
					return `    ${finding.priority} ${finding.title}${tag}`;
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
			.array(z.object({ step: z.string(), goal: z.string(), criteria: strings.optional() }))
			.optional()
			.describe("file: the steps in order, each `step` a `kind` or `kind:id`, with its goal and the criteria it is judged on"),
		base: z.string().optional().describe("file: the branch the work is measured from; origin's default branch when omitted"),
		id: z.string().optional().describe("start, end, move, drop, criteria: the step's id (the kind's name when the step has no id of its own)"),
		spec: z.string().optional().describe("start: the spec sheet a build is held to"),
		result: z.string().optional().describe("end: the step's result in your own words; the step's instructions say what to cover"),
		commits: strings.optional().describe("end: the commits you made for the step, by name; a build names them, a review may"),
		answers: z
			.array(z.object({ disposition: z.enum(["fixed", "declined"]), reason: z.string().optional() }))
			.optional()
			.describe("end: after a failed check with findings, one answer per finding in order (F1, F2, …): fixed, or declined with a reason"),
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
			"File the flight plan for the work you were given and fly it step by step: the program sends each step's instructions, and you dispatch a fresh checker for each checked step. Read skill://flightplan before the first call. Ops: file, start, end, status, add, move, drop, criteria, objective.",
		loadMode: "essential",
		parameters,
		execute: async (_toolCallId, rawParams, _signal, _onUpdate, ctx) => {
			if (ctx.agent.kind === "sub") return fail("flightplan ops run in the main session");
			// The tool's `parameters` schema already validated the value; the cast names its type at the boundary.
			const params = rawParams as Params;
			const missing = NEEDS[params.op].find(field => params[field as keyof Params] === undefined);
			if (missing !== undefined) return fail(`${params.op} needs ${missing}`);

			const session = ctx.sessionManager.getSessionId();

			try {
				const plans = deps.plans();
				const act = (change: Act) => plans.act(session, change, "pilot", deps.now());
				// An op's `why` is the rules' refusal; `act` and `file` return it, and the reply is worded from the plan otherwise.
				const replyFrom = (result: { plan: Plan } | { why: string }, reply: (plan: Plan) => ToolOut): ToolOut => ("why" in result ? fail(result.why) : reply(result.plan));
				const stepIn = (plan: Plan, id: string): Step => plan.steps.find(step => step.id === id)!;
				const id = params.id!;
				const reason = params.reason!;
				switch (params.op) {
					case "file": {
						const steps: NewStep[] = [];
						for (const { step, goal, criteria } of params.steps!) {
							const parsed = parseStep(step);
							if (typeof parsed === "string") return fail(parsed);
							steps.push({ ...parsed, goal, criteria: criteria ?? [] });
						}
						const tickets = params.tickets ?? [];
						const base = planBase(ctx.cwd, params.base);
						if ("why" in base) return fail(base.why);
						const described = pi.getAllTools().find(tool => tool.name === "task")?.description ?? "";
						if (!listsAgent(described, CHECKER)) return fail(`this plan needs what this session lacks: the agent ${CHECKER}. Say so on your ticket: the person installs them.`);
						return replyFrom(await plans.file(session, { objectives: params.objectives!, tickets, steps, base: base.base }, deps.now()), plan => textOut(`plan ${plan.id} filed.\n${renderStatus(plan, deps.now())}`));
					}

					case "start": {
						const wasOpen = (await plans.current(session))?.steps.find(step => step.id === id)?.state === "open";
						return replyFrom(await act({ do: "start", id, spec: params.spec }), plan => {
							const step = stepIn(plan, id);
							const def = kindDef(deps.kinds, step.kind, step.spec)!;
							const text = renderPrompt(def.start, { id, objectives: plan.objectives, goal: step.goal, criteria: step.criteria, spec: step.spec });
							deps.send(
								`${text.trimEnd()}\nWhen this work is done, call flightplan end {id: "${id}", result: "<…>"}. On a checked step, the answer of end gives the call with which you dispatch its checker yourself. Result: ${def.result.trim()}`,
							);
							return textOut(wasOpen ? `${stepLabel(step)} is open: its instructions are sent again, as it was started` : `${stepLabel(step)} open`);
						});
					}

					case "end": {
						const checkingReply = (step: Step): ToolOut => {
							const check = step.checks[step.checks.length - 1];
							return textOut(
								`${stepLabel(step)} is being checked (${id}#${check.n}; failed check ${step.holdsAt} holds the plan). No check runs until you dispatch the checker yourself: ${dispatchCall(`${id}#${check.n}`)} with no other task beside it. The program then writes its brief and the call's context in place of yours, and its yield is the verdict. When a checker ends without a verdict, you dispatch it again with the same task.`,
							);
						};
						// The rules refuse a non-active plan before they look at commits, so only an active plan has its commit names resolved.
						const open = await plans.current(session);
						const resolved = open?.state === "active" ? resolveCommits(ctx.cwd, open.base, params.commits ?? []) : { hashes: [] };
						if ("why" in resolved) return fail(resolved.why);
						const ended = await act({ do: "end", id, result: params.result!, commits: resolved.hashes, ...(params.answers === undefined ? {} : { answers: params.answers }) });
						if ("why" in ended && ended.why.includes("being checked")) {
							const latest = await plans.current(session);
							const step = latest?.steps.find(found => found.id === id);
							if (step?.state === "checking" && step.checks.length > 0) return checkingReply(step);
						}
						return replyFrom(ended, plan => {
							const step = stepIn(plan, id);
							if (step.state === "checking") return checkingReply(step);
							if (plan.state === "complete") {
								const declined = plan.steps.flatMap(s =>
									s.checks.flatMap(c =>
										c.findings
											.filter(f => f.answer?.disposition === "declined")
											.map(f => `- ${s.id}#${c.n} ${f.title} — ${f.answer!.reason ?? ""}`),
									),
								);
								const declinedSection = declined.length === 0 ? "" : `\nDeclined findings (include in your done report):\n${declined.join("\n")}`;
								return textOut(`${stepLabel(step)} completed. The flight plan is complete: report it as your assignment says.${declinedSection}`);
							}
							return textOut(`${stepLabel(step)} completed. Next: ${nextText(plan)}`);
						});
					}

					case "status": {
						const plan = await plans.current(session);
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
