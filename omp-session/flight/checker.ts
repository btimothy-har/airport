/**
 * The checker path of the flight plan engine: a `flight-validator` task the pilot dispatches is rewritten into the brief
 * the program writes from the plan, and the checker's own `yield` is the verdict the plan takes.
 *
 * omp runs this factory again for every subagent session; the main session's closure publishes its verdict recorder
 * on `globalThis`, and a checker's closure forwards its `yield` there, so the plan is read and written in one place.
 */
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import { scrub } from "../../core/format/text.ts";
import { type Check, declinedSection, type Finding, holdText, isOpen, type LogWhat, nextText, type Plan, PRIORITIES, type Priority, type Step, stepName } from "../../core/store/plans.ts";
import { changedLines, commitLines, missingCommits } from "./commits.ts";
import type { AsyncPlans } from "./index.ts";
import { type KindDef, kindDef, type KindName, renderBrief, renderPrompt } from "./kinds.ts";
import { isRecord, oneLine } from "./util.ts";

/** What the checker path needs of the flight it runs in; the engine supplies it. */
export interface CheckerDeps {
	/** The plan store; each hook asks once, so a caller may open it per call. */
	plans: () => AsyncPlans;
	/** The kind texts, as `loadKinds` read them. */
	kinds: ReadonlyMap<KindName, KindDef>;
	/** The clock, in milliseconds. */
	now: () => number;
	/** Sends the pilot a message: delivered at its next step boundary, and it starts a turn when the pilot is idle. */
	prompt: (text: string) => void;
}

/** The agent that checks a step, the airport's own: a project agent of the same name would win over it, so the name is one a repository will not use. */
export const CHECKER = "flight-validator";
/** The log rows that are an answer to a hold. */
const ANSWERS: readonly LogWhat[] = ["continued", "approved", "refused"];
/** How a checker's task names the check it is for: `<id>#<n>`. */
const LABEL = /([a-z0-9][a-z0-9-]*)#(\d+)/;
/** The shared context of a batch `task` call that dispatches checkers: the program's, so nothing of the pilot's reaches a checker but through the brief. */
const CHECK_CONTEXT = "One check of one step of a flight plan. Each task is the brief the program wrote: judge on it alone.";
const CHECK_SOLUTION_SPACE = "one check of one step, judged on this brief alone";
/** The check text of a check whose kind file has none: a review left checking by an airport that still checked reviews. */
const OPENED_BEFORE = "This check was opened before this kind of step stopped being checked. Judge the step against its criteria and the files its result names. Run no full suite: a criterion that names it is not this check's.";

/** Whether omp's `task` description lists the agent `name`: it lists each as "- `<name>` …: <description>". */
export const listsAgent = (taskDescription: string, name: string): boolean => taskDescription.split("\n").some(line => line.startsWith(`- \`${name}\``));

type RecordYield = (event: ToolResultEvent, ctx: ExtensionContext) => Promise<void>;
const ROUTE_KEY = Symbol.for("airport.flightplan.root");
const routeSlot = globalThis as unknown as Record<symbol, RecordYield | undefined>;

/** The check a step waits on: the plan has at most one step being checked, and its last check has no verdict yet. */
interface OpenCheck {
	plan: Plan;
	step: Step;
	check: Check;
	/** `<id>#<n>`, as a checker's task and report name the check. */
	label: string;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const openCheck = (plan: Plan | undefined): OpenCheck | undefined => {
	const step = plan?.steps.find(found => found.state === "checking");
	if (plan === undefined || step === undefined) return undefined;
	const check = step.checks[step.checks.length - 1];
	return { plan, step, check, label: `${step.id}#${check.n}` };
};

/** The session's plan while it is open: a complete or ended one takes no verdict. */
const openPlan = async (plans: AsyncPlans, session: string): Promise<Plan | undefined> => {
	const plan = await plans.current(session);
	return isOpen(plan) ? plan : undefined;
};

/** The call a pilot makes to dispatch a checker, in the words of a refusal: the whole task text is the check's label. */
export const dispatchCall = (label: string): string => `call \`task\` with one \`${CHECKER}\` whose task text is exactly "Check ${label}", in a call of its own`;

/** A task item that spawns the checker: omp trims the agent's name before it looks the agent up. */
const isChecker = (item: unknown): item is Record<string, unknown> => isRecord(item) && typeof item.agent === "string" && item.agent.trim() === CHECKER;

export function checkerHooks(pi: ExtensionAPI, deps: CheckerDeps): void {
	let lastMainCtx: ExtensionContext | undefined;
	/** The checks the program wrote a brief for, as `<plan>/<id>#<n>`: a report for any other was not judged on the program's brief. */
	const briefsWritten = new Set<string>();

	const notify = (level: "info" | "warning" | "error", text: string): void => {
		if (lastMainCtx?.hasUI) lastMainCtx.ui.notify(scrub(text), level);
	};

	/** Remembers the main session's context (for its plan's key and for notices) and publishes this closure's recorder. */
	const ensure = (ctx: ExtensionContext): void => {
		if (ctx.agent.kind === "sub") return;
		lastMainCtx = ctx;
		routeSlot[ROUTE_KEY] = recordYield;
	};

	const guarded =
		<E>(handler: (event: E, ctx: ExtensionContext) => Promise<void>) =>
		async (event: E, ctx: ExtensionContext): Promise<void> => {
			ensure(ctx);
			try {
				await handler(event, ctx);
			} catch (error) {
				notify("error", `flightplan: ${message(error)}`);
			}
		};

	/** The check's brief, written whole by the program. Only the pilot's result comes from the pilot, marked as its claim. */
	const brief = ({ plan, step, check, label }: OpenCheck, cwd: string): string => {
		const def = kindDef(deps.kinds, step.kind, step.spec)!;
		return renderBrief({
			label,
			plan: plan.id,
			check: def.check === undefined ? OPENED_BEFORE : renderPrompt(def.check, { id: step.id }),
			objectives: plan.objectives,
			goal: step.goal,
			criteria: step.criteria,
			spec: step.spec,
			base: plan.base,
			commits: commitLines(cwd, check.commits),
			changed: step.kind === "build" || step.kind === "review" ? changedLines(cwd, check.commits) : undefined,
			earlier: plan.steps.flatMap(other => other.checks.filter(found => found.verdict === "pass").map(found => `${stepName(other.kind, other.id)}#${found.n} passed: ${oneLine(found.explanation ?? "", 300)}`)),
			laterReview: step.checks.some(found => found.verdict !== undefined),
			previous: step.checks.filter(found => found.verdict === "fail" && found.findings.length > 0).map(found => ({ n: found.n, findings: found.findings })),
			answers: plan.log.filter(row => ANSWERS.includes(row.what)),
			following:
				step.kind === "design"
					? plan.steps
							.slice(plan.steps.indexOf(step) + 1)
							.filter(other => other.state !== "dropped")
							.map(other => ({ name: stepName(other.kind, other.id), goal: other.goal, criteria: other.criteria }))
					: undefined,
			result: step.result,
		});
	};

	/** The step and verdict a checker's report gives, or why it is not the open check's verdict and, when the pilot waits on that check and must hear of it, the check. */
	const verdictFor = (plan: Plan, label: string, details: Record<string, unknown>, yielded: Record<string, unknown>): { id: string; n: number; verdict: "pass" | "fail" } | { why: string; tell?: OpenCheck } => {
		const open = openCheck(plan);
		const labelled = /^([^#]*)#(\d+)$/.exec(label);
		if (labelled === null) return { why: `the report names no check as id#n: "${oneLine(label, 80)}"`, tell: open };
		const id = labelled[1];
		const reported = Number(labelled[2]);
		if (open?.step.id !== id) return { why: `step "${id}" is not being checked` };
		// A report for an earlier check of the step: the open check's own checker still reports.
		if (reported < open.check.n) return { why: `the report for ${id} check ${reported} is stale (the current check is ${open.check.n})` };
		if (reported > open.check.n) return { why: `the report names ${id}#${reported}, a check not yet opened`, tell: open };
		if (details.schemaOverridden === true) return { why: "the report did not keep to the checker's schema", tell: open };
		if (!briefsWritten.has(`${plan.id}/${open.label}`)) return { why: `the program wrote no brief for ${open.label}`, tell: open };
		if (yielded.verdict !== "pass" && yielded.verdict !== "fail") return { why: `verdict "${String(yielded.verdict)}" is not pass or fail`, tell: open };
		return { id, n: reported, verdict: yielded.verdict };
	};

	// A checker's terminal structured `yield` is its verdict; the payload rides details.data.
	const recordYield: RecordYield = guarded(async (event: ToolResultEvent, ctx) => {
		if (ctx.agent.kind !== "sub" || ctx.agent.name !== CHECKER || event.toolName !== "yield") return;
		// Only a checker the pilot dispatched itself: one a subagent dispatched answers to that subagent.
		if (ctx.agent.depth !== 1) return;
		const details: unknown = event.details;
		// A rejected yield also reaches tool_result, without a success status; the checker is told and yields again.
		if (!isRecord(details) || details.status !== "success" || !isRecord(details.data)) return;
		// A workpool item's yield carries the whole report; an incremental section yield carries one schema field, never a verdict.
		if (Array.isArray(details.type) && details.type.length > 0 && (details.type.length !== 1 || typeof details.data.verdict !== "string")) return;
		const yielded = details.data;
		const mainCtx = lastMainCtx;
		if (mainCtx === undefined) return;
		const session = mainCtx.sessionManager.getSessionId();
		const plans = deps.plans();
		const label = typeof yielded.step === "string" ? yielded.step.trim() : "";
		const drop = (why: string, waiting?: OpenCheck): void => {
			notify("warning", `flightplan: verdict from ${ctx.agent.id} dropped: ${why}`);
			// The pilot waits on the check the report was meant for: it is told to dispatch the checker again.
			if (waiting !== undefined) deps.prompt(`The checker's report for ${waiting.label} was not taken: ${why}. Dispatch the checker again with the task "Check ${waiting.label}".`);
		};
		let plan: Plan | undefined;
		try {
			plan = await openPlan(plans, session);
		} catch (error) {
			const why = scrub(message(error));
			notify("error", `flightplan: ${why}`);
			deps.prompt(label ? `The checker's report for ${label} could not be recorded (${why}). Dispatch the checker again with the task "Check ${label}".` : `The checker's report could not be recorded (${why}). Dispatch the checker again.`);
			return;
		}
		if (plan === undefined) return drop("no open flight plan");
		const report = verdictFor(plan, label, details, yielded);
		if ("why" in report) return drop(report.why, report.tell);
		const findings: Finding[] = Array.isArray(yielded.findings)
			? yielded.findings
					.filter((f): f is Finding => isRecord(f) && typeof f.title === "string" && typeof f.evidence === "string" && PRIORITIES.includes(f.priority as Priority))
					.map(f => ({ title: oneLine(f.title, 80), evidence: oneLine(f.evidence, 500), priority: f.priority }))
			: [];
		const corrections = Array.isArray(yielded.corrections) ? yielded.corrections.filter((c): c is string => typeof c === "string" && c.trim() !== "").map(c => oneLine(c, 500)) : [];
		const { id, n, verdict } = report;
		const explanation = typeof yielded.explanation === "string" ? yielded.explanation : "";
		let stored: Awaited<ReturnType<AsyncPlans["act"]>>;
		try {
			stored = await plans.act(session, { do: "verdict", id, n, verdict, explanation, findings, corrections, checker: ctx.agent.id }, "checker", deps.now());
		} catch (error) {
			const why = scrub(message(error));
			notify("error", `flightplan: ${why}`);
			deps.prompt(`The checker's report for ${id}#${n} could not be recorded (${why}). Dispatch the checker again with the task "Check ${id}#${n}".`);
			return;
		}
		if ("why" in stored) {
			// A refusal after the guards passed is a race with another writer: the pilot hears of it only when the check is still the one it waits on.
			const waiting = openCheck(await openPlan(plans, session));
			return drop(stored.why, waiting?.label === `${id}#${n}` ? waiting : undefined);
		}
		const after = stored.plan;
		const step = after.steps.find(found => found.id === id)!;
		const name = stepName(step.kind, id);
		if (step.state === "completed") {
			const passed = `The checker passed ${name}.${corrections.length === 0 ? "" : ` Its corrections are recorded with the step: ${corrections.join("; ")}.`}`;
			const nonBlocking =
				verdict === "fail" && findings.length > 0
					? `\nNon-blocking findings recorded (not blocking a later review):\n${findings.map((f, i) => `F${i + 1} ${f.priority} ${f.title} — ${f.evidence}`).join("\n")}\n`
					: " ";
			if (after.state === "complete") {
				return deps.prompt(`${passed}${nonBlocking}Flight plan ${after.id} is complete. Report it as your assignment says.${declinedSection(after)}`);
			}
			return deps.prompt(`${passed}${nonBlocking}Next: ${nextText(after)}.`);
		}
		const failures = findings.map((f, i) => `F${i + 1} ${f.priority} ${f.title} — ${f.evidence}`).join("\n");
		const countLabel = step.fails > 0 ? `failed check ${step.fails}` : `check ${n}; does not count toward hold`;
		const verdictLine = `The checker failed ${name} (${countLabel}):\n${failures}`;
		if (after.state === "held") {
			notify("warning", `flightplan: plan ${after.id} held on ${name} after ${step.fails} failed checks`);
			return deps.prompt(`${verdictLine}\nThe plan is held: ${holdText(after)}.`);
		}
		// The next blocking failed check holds the plan.
		const warning = step.fails + 1 === step.holdsAt ? " One try is left before the plan holds. Checks that keep failing are a sign of a change that is too complicated: look for a simpler path rather than patching findings." : "";
		const nextStep =
			findings.length > 0
				? `To go on: fix only what these name, answer each finding in order on flightplan end (fixed, or declined with a reason), then end ${id} again.`
				: `To go on: fix what failed, then end ${id} again.`;
		deps.prompt(`${verdictLine}\n${nextStep}${warning}`);
	});
	pi.on("tool_result", (event, ctx) => ((ctx.agent.kind === "sub" ? routeSlot[ROUTE_KEY] : undefined) ?? recordYield)(event, ctx));

	/** Builds each checker item of the pilot's `task` call from the program's fields alone, the brief as its task: omp hands an item's schema, tools and isolation to the spawn, and a pilot's schema could fix the verdict. Blocks the call when it cannot. */
	const briefCheckers = async (items: readonly unknown[], ctx: ExtensionContext): Promise<{ block: true; reason: string } | { task: Record<string, unknown> }> => {
		const open = openCheck(await openPlan(deps.plans(), ctx.sessionManager.getSessionId()));
		// The call's shared context, which the program replaces, would reach every other task in it.
		const [item] = items;
		if (items.length !== 1 || !isChecker(item)) return { block: true, reason: open === undefined ? `You dispatch ${CHECKER} in a task call of its own, with no other task beside it, once flightplan end answers that a step is being checked.` : `You dispatch ${CHECKER} in a task call of its own, with no other task beside it: ${dispatchCall(open.label)}.` };
		const named = typeof item.task === "string" ? LABEL.exec(item.task) : null;
		if (open === undefined || named === null || named[1] !== open.step.id || Number(named[2]) !== open.check.n)
			return {
				block: true,
				reason: open === undefined ? `${CHECKER} checks a step of the flight plan, and no step is waiting for its check: dispatch it once flightplan end answers that a step is being checked.` : `${CHECKER} checks one step of the flight plan, and you dispatch it yourself: ${dispatchCall(open.label)}.`,
			};
		// A base that cannot be read leaves no commit provable, so all of the check's commits are the ones to name again.
		const gone = missingCommits(ctx.cwd, open.plan.base, open.check.commits);
		if (gone.length > 0) return { block: true, reason: `The branch changed: ${gone.map(hash => hash.slice(0, 12)).join(" ")} of the commits named for ${open.label} are no longer on it beyond its base. End ${open.step.id} again, naming its commits as they are now.` };
		const task = brief(open, ctx.cwd);
		// Recorded only when the whole call goes through: a blocked call ran no checker on its brief.
		briefsWritten.add(`${open.plan.id}/${open.label}`);
		return { task: { agent: CHECKER, task, solutionSpace: CHECK_SOLUTION_SPACE } };
	};

	pi.on("tool_call", async (event, ctx) => {
		ensure(ctx);
		const input: unknown = event.input;
		if (ctx.agent.kind === "sub" || event.toolName !== "task" || !isRecord(input)) return undefined;
		// omp's `task.batch` (on unless a person turns it off) makes a call `{context, tasks[]}`; off, a call is one task, `{agent, task, …}`.
		const batch = Array.isArray(input.tasks) ? input.tasks : undefined;
		const items: unknown[] = batch ?? [input];
		if (!items.some(isChecker)) return undefined;
		try {
			const out = await briefCheckers(items, ctx);
			if ("block" in out) return out;
			if (batch !== undefined) return { input: { context: CHECK_CONTEXT, tasks: [out.task] } };
			// A flat call is its one item, a checker's, now built anew: a `context` it carried is gone with the rest.
			return { input: out.task };
		} catch (error) {
			// A checker must never run on the pilot's own text: a brief that cannot be written blocks the call.
			return { block: true, reason: `flightplan: the checker's brief could not be written: ${message(error)}` };
		}
	});
}
