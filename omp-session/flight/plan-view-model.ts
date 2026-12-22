/** What the flight plan view shows, as data: the tree's rows, the timeline of the plan or of one step, and the header line. Pure: the clock is an argument. */
import { linesOf } from "../../core/store/tickets/entries.ts";
import { current, done, duration, headline, PRIORITIES, stepName, type Check, type HoldReason, type LogWhat, type Plan, type StepState } from "../../core/store/plans.ts";

export type Tone = "ok" | "bad" | "warn" | "plain";

export interface TreeRow {
	/** `plan`, or the step's id. */
	key: string;
	mark: string;
	label: string;
	current: boolean;
	meta: string;
	extra: string[];
}

export interface TimelineEvent {
	key: string;
	at: number;
	mark: string;
	tone: Tone;
	title: string;
	body: string[];
	/** The check a verdict row belongs to. */
	check?: Check;
}

const STEP_MARKS: Record<StepState, string> = { planned: "○", open: "▶", checking: "◐", held: "⊘", completed: "✓", dropped: "–" };
const EVENT_MARKS: Record<LogWhat, [mark: string, tone: Tone]> = {
	filed: ["◆", "plain"],
	started: ["▶", "plain"],
	checking: ["◐", "plain"],
	passed: ["✓", "ok"],
	failed: ["✗", "bad"],
	held: ["⊘", "warn"],
	continued: ["↑", "ok"],
	asked: ["?", "warn"],
	approved: ["✓", "ok"],
	refused: ["✗", "bad"],
	added: ["+", "plain"],
	moved: ["↕", "plain"],
	dropped: ["–", "plain"],
	changed: ["✎", "plain"],
	completed: ["✓", "ok"],
	stopped: ["■", "bad"],
};
const HOLDS: Record<HoldReason, string> = {
	failed: "the step failed its checks",
	declined: "the pilot declined a blocking item",
	blocking_standing: "blocking items remain after 3 or more looks",
	checker_failed: "the checker failed twice",
	drop: "the pilot asks to drop the step",
	criteria: "the pilot asks to change the criteria",
	objective: "the pilot asks to change the objective",
};

const nonBlank = (text: string): string[] => (text.trim() === "" ? [] : linesOf(text));

/** The tree: the Plan row, then one row per step. */
export function treeRows(plan: Plan, now: number): TreeRow[] {
	const open = plan.closed === undefined ? current(plan) : undefined;
	const rows: TreeRow[] = [{ key: "plan", mark: "◆", label: "Plan", current: false, meta: "", extra: [] }];
	for (const step of plan.steps) {
		const held = plan.hold?.step === step.id;
		const checks = `${step.checks.length} ${step.checks.length === 1 ? "check" : "checks"}`;
		rows.push({
			key: step.id,
			mark: held ? "⊘" : STEP_MARKS[step.state],
			label: stepName(step.kind, step.id),
			current: open === step,
			meta:
				step.state === "dropped" ? `dropped: ${headline(step.dropped ?? "")}` : step.started === undefined ? "not started" : `${duration((step.finished ?? plan.closed ?? now) - step.started)} · ${checks}`,
			extra: held && plan.hold?.reason === "failed" ? (step.checks.at(-1)?.findings.slice(0, 2).map(finding => headline(finding.title)) ?? []) : [],
		});
	}
	return rows;
}

/** The events of one step, or of the plan itself when `id` is undefined: the log's entries for it, a check's verdict beside the entry that reports it. */
export function timeline(plan: Plan, id?: string): TimelineEvent[] {
	const step = plan.steps.find(candidate => candidate.id === id);
	const checks = step?.checks ?? [];
	const judged = checks.filter(check => check.verdict !== undefined);
	let ended = 0;
	let reported = 0;
	return plan.log
		.filter(entry => entry.step === id)
		.map(entry => {
			const [mark, tone] = EVENT_MARKS[entry.what];
			const event: TimelineEvent = { key: `log:${entry.seq}`, at: entry.at, mark, tone, title: entry.who === "pilot" ? entry.what : `${entry.what} by ${entry.who}`, body: nonBlank(entry.text) };
			if (entry.what === "checking") {
				const check = checks[ended++];
				Object.assign(event, { title: `ended: check ${check.n}`, mark: check.verdict === undefined ? "◐" : "·" });
				if (check.commits.length > 0) event.body.push(`commits: ${check.commits.join(", ")}`);
			} else if (entry.what === "passed" || entry.what === "failed" || entry.what === "held") {
				const check = judged[reported++];
				const counts = PRIORITIES.flatMap(priority => {
					const n = check.findings.filter(finding => finding.priority === priority).length;
					return n > 0 ? [`${priority} ×${n}`] : [];
				});
				event.check = check;
				event.title = `check ${check.n} ${check.verdict === "pass" ? "passed" : "failed"}${entry.what === "held" ? ": the plan is held" : ""}`;
				if (event.body.length === 0) event.body = check.findings.map(finding => `- ${finding.title}`);
				if (counts.length > 0) event.body.push(counts.join(", "));
			}
			return event;
		});
}

/** Why the plan is held and for how long, as lines; none while it is not held. */
export function holdLines(plan: Plan, now: number): string[] {
	const { hold } = plan;
	if (hold === undefined) return [];
	return [`${HOLDS[hold.reason]}${hold.step === undefined ? "" : `: ${hold.step}`} · waiting ${duration(now - hold.since)}`, ...nonBlank(hold.text), ...(hold.value === undefined ? [] : ["proposed:", ...hold.value.flatMap(value => nonBlank(value).map((line, i) => `${i === 0 ? "- " : "  "}${line}`))])];
}

/** The header's counter segments: steps done, checks and the failed ones, holds. */
export function counters(plan: Plan): string[] {
	const checks = plan.steps.flatMap(step => step.checks);
	return [`steps ${plan.steps.filter(done).length}/${plan.steps.length}`, `checks ${checks.length} (${checks.filter(check => check.verdict === "fail").length} failed)`, `holds ${plan.holds}`];
}

/** The header's one line: the plan, its state and age, the current step, and the counts. */
export function headerText(plan: Plan, now: number): string {
	const state = plan.ended !== undefined ? `ended by ${plan.ended.by}` : plan.state === "held" ? "HELD" : plan.state;
	const working = plan.closed === undefined ? current(plan) : undefined;
	const segments = [`flight plan ${plan.id}`, state, duration((plan.closed ?? now) - plan.filed)];
	if (working !== undefined) segments.push(`current ${stepName(working.kind, working.id)}`);
	return [...segments, ...counters(plan)].join(" · ");
}
