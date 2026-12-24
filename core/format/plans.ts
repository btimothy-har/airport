/** Shared, marked, scrubbed formatters for flight plan status and step views. */
import { promptLine, promptLines, scrub } from "./text.ts";
import {
	current,
	duration,
	type Item,
	type ItemKind,
	type ItemState,
	type LogWhat,
	nextText,
	type Plan,
	type Step,
	stepName,
} from "../store/plans.ts";
import { linesOf } from "../store/tickets/entries.ts";
import { AGENT_TEXT_MARK } from "../store/tickets/types.ts";

/** Bounds titles so a long item name cannot crowd out the report. */
export const TITLE_MAX = 80;

/** Maximum code points kept for single-line hold, ended, and decline reasons. */
export const REASON_MAX = 300;

const ITEM_KINDS: readonly ItemKind[] = ["blocking", "suggestion"];
const ITEM_STATES: readonly ItemState[] = ["open", "still_standing", "declined", "fixed", "actioned", "resolved", "accepted", "ignored", "duplicate"];
const LOOK_OUTCOMES: Partial<Record<LogWhat, string>> = { passed: "passed", failed: "found blocking items", held: "held for the controller" };

/** Collapses every Unicode line break and run of whitespace to a single space, scrubs controls/bidi/tags, and optionally caps code points. */
export function cleanOneLine(text: string, max?: number): string {
	const collapsed = linesOf(text).join(" ").replace(/\s+/g, " ").trim();
	const scrubbed = promptLine(collapsed);
	return max === undefined ? scrubbed : [...scrubbed].slice(0, max).join("");
}

/** One agent-authored value, scrubbed onto a single line, optionally bounded, and JSON-quoted. */
export function quoteAgentLine(text: string, max?: number): string {
	return JSON.stringify(cleanOneLine(text, max));
}

/** Multi-line agent-authored text split at every Unicode line break, scrubbed via `promptLine`, and prefixed with `${indent}| `. */
export function quoteAgentBlock(text: string, indent = ""): string[] {
	return promptLines(text).map(line => (indent === "" ? line : `${indent}${line}`));
}

function itemCountsLine(items: readonly Item[]): string {
	const groups: string[] = [];
	for (const kind of ITEM_KINDS) {
		const ofKind = items.filter(item => item.kind === kind);
		if (ofKind.length === 0) continue;
		const counts = ITEM_STATES
			.map(state => {
				const n = ofKind.filter(item => item.state === state).length;
				return n > 0 ? `${n} ${state}` : undefined;
			})
			.filter((part): part is string => part !== undefined);
		groups.push(`${kind}: ${counts.join(", ")}`);
	}
	return `  items: ${groups.join("; ")}`;
}

function formatItemFull(item: Item, indent = ""): string[] {
	const lines = [`${indent}- ${cleanOneLine(item.id, TITLE_MAX)} [${item.kind}, ${item.state}] ${quoteAgentLine(item.title, TITLE_MAX)}`];
	if (item.duplicateOf) lines.push(`${indent}  duplicate of: ${quoteAgentLine(item.duplicateOf, TITLE_MAX)}`);
	lines.push(`${indent}  evidence:`, ...quoteAgentBlock(item.evidence, `${indent}  `));
	if (item.history.length > 0) {
		lines.push(
			`${indent}  history:`,
			...item.history.flatMap(entry => {
				const look = entry.look !== undefined ? ` (look ${entry.look})` : "";
				const places = entry.places !== undefined && entry.places.length > 0 ? ` (places: ${entry.places.map(place => quoteAgentLine(place)).join(", ")})` : "";
				const head = `${indent}  - ${entry.event} by ${entry.by}${look}${places}`;
				if (!entry.text) return [head];
				return linesOf(entry.text).length === 1
					? [`${head}: ${quoteAgentLine(entry.text)}`]
					: [`${head}:`, ...quoteAgentBlock(entry.text, `${indent}    `)];
			}),
		);
	}
	return lines;
}

function lastCheckLines(plan: Plan, working: Step | undefined): string[] {
	if (working?.state === "checking") return [];
	const entry = plan.log.findLast(({ look }) => look !== undefined);
	const step = plan.steps.find(({ id }) => id === entry?.step);
	if (entry === undefined || step === undefined) return [];
	return [
		`last check: ${cleanOneLine(stepName(step.kind, step.id), TITLE_MAX)} look ${entry.look}: ${LOOK_OUTCOMES[entry.what] ?? entry.what}`,
		"summary:",
		...quoteAgentBlock(entry.text),
	];
}

export type PlanStatusRole = "pilot" | "controller";

const PILOT_WAIT_SERVER_HOLD = "Stop all work and wait for the controller's answer; a person at this terminal can lift it with /flightplan resume.";
const PILOT_WAIT_REQUEST_HOLD = "Stop all work: tell the controller with flight send what you ask and why, and wait for its answer; a person at this terminal can lift it with /flightplan resume.";

function holdLines(plan: Plan, now: number, role: PlanStatusRole): string[] {
	const { hold } = plan;
	if (hold === undefined) return [];
	const step = hold.step === undefined ? "" : cleanOneLine(hold.step, TITLE_MAX);
	const holdStep = plan.steps.find(candidate => candidate.id === hold.step);
	const quoted = quoteAgentLine(hold.text);
	const headPrefix = `hold ${plan.holds} (${duration(now - hold.since)}):`;
	if (hold.reason === "declined") {
		const stepItems = holdStep?.items ?? [];
		const declinedIds = new Set(stepItems.filter(item => item.state === "declined").map(item => item.id));
		const declined = stepItems.filter(
			item => item.state === "declined" || (item.state === "duplicate" && item.duplicateOf !== undefined && declinedIds.has(item.duplicateOf)),
		);
		return [
			`${headPrefix} step ${step} has a declined blocking item: ${quoted}`,
			role === "controller"
				? "approve: the decline stands and the item is closed; refuse (with words): the pilot must fix it."
				: PILOT_WAIT_SERVER_HOLD,
			...declined.flatMap(item => formatItemFull(item, "  ")),
		];
	}
	if (hold.reason === "blocking_standing") {
		const standing = (holdStep?.items ?? []).filter(item => item.kind === "blocking" && (item.state === "open" || item.state === "still_standing"));
		return [
			`${headPrefix} step ${step} still has blocking items after look ${holdStep?.looks ?? 3}: ${quoted}`,
			role === "controller"
				? 'continue (with a direction that changes what the pilot does, never "try again"): the pilot fixes and another look follows; approve (with words): the step ends as it is and your words are recorded on the items you accepted.'
				: PILOT_WAIT_SERVER_HOLD,
			...standing.flatMap(item => formatItemFull(item, "  ")),
		];
	}
	if (hold.reason === "checker_failed") {
		return [
			`${headPrefix} step ${step}'s checker failed: ${quoted}`,
			role === "controller"
				? "continue (with words): the step reopens and the pilot ends it again, which starts a new check; bring it to the user when the checker cannot run."
				: PILOT_WAIT_SERVER_HOLD,
		];
	}
	const ask = hold.reason === "drop" ? `to drop step ${step}` : hold.reason === "criteria" ? `to change the criteria of step ${step}` : "to change the objective";
	const proposed = hold.value !== undefined && hold.value.length > 0 ? `; proposed: ${hold.value.map(value => quoteAgentLine(value)).join(" | ")}` : "";
	return [
		`${headPrefix} the pilot asked ${ask}: ${quoted}${proposed}`,
		role === "controller"
			? "approve: applies the request as asked; refuse (with words): leaves the plan as it was."
			: PILOT_WAIT_REQUEST_HOLD,
	];
}

/** Universal plan status overview shared by pilot and controller. */
export function formatPlanStatus(plan: Plan, now: number, role: PlanStatusRole = "pilot"): string {
	const working = current(plan);
	const flightName =
		plan.callsign && plan.flightId && plan.callsign !== plan.flightId
			? `${scrub(plan.callsign)} (${scrub(plan.flightId)})`
			: plan.callsign
				? scrub(plan.callsign)
				: plan.flightId
					? scrub(plan.flightId)
					: undefined;
	const flight = flightName ? ` · flight ${flightName}` : "";
	const lines = [
		`Flight plan ${plan.id} (${plan.state})${flight}`,
		AGENT_TEXT_MARK,
		"objectives:",
		...plan.objectives.map(objective => `- ${quoteAgentLine(objective)}`),
		plan.tickets.length === 0 ? "no tickets" : `tickets: ${plan.tickets.join(", ")}`,
		`base: ${quoteAgentLine(plan.base)}`,
		"steps:",
	];
	for (const step of plan.steps) {
		const looks = step.looks !== undefined && step.looks > 0 ? ` (${step.looks} ${step.looks === 1 ? "look" : "looks"})` : "";
		const dropped = step.dropped === undefined ? "" : ` — dropped: ${quoteAgentLine(step.dropped, REASON_MAX)}`;
		lines.push(`- ${cleanOneLine(stepName(step.kind, step.id), TITLE_MAX)} ${step.state}: ${quoteAgentLine(step.goal)}${looks}${dropped}`);
		if (step === working && step.criteria.length > 0) {
			lines.push("  criteria:", ...step.criteria.map(criterion => `  - ${quoteAgentLine(criterion)}`));
		}
		const items = step.items ?? [];
		if (items.length > 0) {
			lines.push(itemCountsLine(items));
			for (const item of items.filter(item => item.state === "open" || item.state === "still_standing")) {
				lines.push(`  - ${cleanOneLine(item.id, TITLE_MAX)} [${item.kind}, ${item.state}] ${quoteAgentLine(item.title, TITLE_MAX)}`);
			}
		}
	}
	lines.push(...lastCheckLines(plan, working));
	lines.push(...holdLines(plan, now, role));
	const answers = plan.log.filter(entry => entry.what === "continued" || entry.what === "approved" || entry.what === "refused");
	if (answers.length > 0) {
		lines.push(
			"answers:",
			...answers.map(entry => `- ${entry.who} ${entry.what}${entry.step === undefined ? "" : ` ${cleanOneLine(entry.step, TITLE_MAX)}`}: ${quoteAgentLine(entry.text)}`),
		);
	}
	if (plan.ended !== undefined) lines.push(`ended by ${plan.ended.by}: ${quoteAgentLine(plan.ended.reason, REASON_MAX)}`);
	lines.push(`next: ${cleanOneLine(nextText(plan))}`);
	return lines.join("\n");
}

/** Universal single-step detail view shared by pilot and controller. */
export function formatPlanStep(planId: number, step: Step): string {
	const lines = [
		`Flight plan ${planId} · step ${cleanOneLine(stepName(step.kind, step.id), TITLE_MAX)} (${step.state})`,
		AGENT_TEXT_MARK,
		`goal: ${quoteAgentLine(step.goal)}`,
	];
	if (step.criteria.length > 0) lines.push("criteria:", ...step.criteria.map(criterion => `- ${quoteAgentLine(criterion)}`));
	if (step.spec !== undefined) lines.push(`spec: ${quoteAgentLine(step.spec)}`);
	if (step.dropped !== undefined) lines.push(`dropped: ${quoteAgentLine(step.dropped, REASON_MAX)}`);
	if (step.looks !== undefined && step.looks > 0) lines.push(`looks: ${step.looks}`);
	if (step.result !== undefined) lines.push("result:", ...quoteAgentBlock(step.result));
	const items = step.items ?? [];
	if (items.length === 0) {
		lines.push("items: none");
	} else {
		lines.push("items:", ...items.flatMap(item => formatItemFull(item)));
	}
	return lines.join("\n");
}
