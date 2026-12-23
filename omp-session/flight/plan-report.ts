/** Marked, bounded, and scrubbed formatting for pilot flight-plan reports, status, item details, and hold notices. */
import { promptLine, promptLines } from "../../core/format/text.ts";
import {
	type BlockingItemView,
	current,
	duration,
	type EndStepResult,
	type Item,
	type LogWhat,
	nextText,
	type Plan,
	type Step,
	stepName,
	type SuggestionItemView,
} from "../../core/store/plans.ts";
import { linesOf } from "../../core/store/tickets/entries.ts";
import { AGENT_TEXT_MARK } from "../../core/store/tickets/types.ts";

/** Bounds titles so a long item name cannot crowd out the report. */
export const TITLE_MAX = 80;

/** Maximum code points kept for single-line hold/ended/decline reasons, matching `core/store/plans.ts`. */
export const REASON_MAX = 300;

interface DeclinedEntry {
	step: string;
	id: string;
	title: string;
	reason: string;
}

type FormatReportResult = { ok: true; text: string } | { ok: false; why: string };

/** Collapses every Unicode line break and run of whitespace to a single space, scrubs controls/bidi/tags, and optionally caps code points. */
function cleanOneLine(text: string, max?: number): string {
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

function holdHeader(plan: Plan): string {
	const hold = plan.hold!;
	const step = hold.step === undefined ? "" : cleanOneLine(hold.step, TITLE_MAX);
	switch (hold.reason) {
		case "declined":
			return `step ${step} has a declined blocking item`;
		case "blocking_standing": {
			const looks = plan.steps.find(candidate => candidate.id === hold.step)?.looks ?? 3;
			return `step ${step} still has blocking items after look ${looks}`;
		}
		case "checker_failed":
			return `step ${step}'s checker failed`;
		case "drop":
			return `the pilot asked to drop step ${step}`;
		case "criteria":
			return `the pilot asked to change the criteria of step ${step}`;
		case "objective":
			return "the pilot asked to change the objective";
	}
}

function holdBodyLines(plan: Plan): string[] {
	const { hold } = plan;
	if (hold === undefined) return ["awaiting controller decision"];
	const lines = [holdHeader(plan)];
	if (hold.text.trim() !== "") {
		lines.push(...quoteAgentBlock(hold.text, "  "));
	}
	if (hold.value !== undefined && hold.value.length > 0) {
		lines.push("  proposed:", ...hold.value.map(value => `  - ${quoteAgentLine(value)}`));
	}
	return lines;
}

function formatNextLine(plan: Plan): string {
	if (plan.ended !== undefined) {
		return `the plan was ended by ${plan.ended.by}: ${quoteAgentLine(plan.ended.reason, REASON_MAX)}`;
	}
	if (plan.state === "held" && plan.hold !== undefined) {
		const guidance =
			plan.hold.reason === "drop" || plan.hold.reason === "criteria" || plan.hold.reason === "objective"
				? ": tell the controller with flight send what you ask and why, and wait for its answer"
				: " and wait for the controller's answer";
		return `the plan is held; stop all work${guidance}; a person at this terminal can lift it with /flightplan resume`;
	}
	return cleanOneLine(nextText(plan));
}

function declinedEntriesOf(plan: Plan): DeclinedEntry[] {
	return plan.steps.flatMap(step =>
		(step.items ?? [])
			.filter(
				item =>
					item.state === "declined" ||
					(item.state === "accepted" && item.history.some(entry => entry.event === "declined")),
			)
			.map(item => ({
				step: step.id,
				id: item.id,
				title: item.title,
				reason: item.history.findLast(entry => entry.event === "declined")?.text ?? "",
			})),
	);
}

function formatDeclinedSection(entries: readonly DeclinedEntry[]): string[] {
	if (entries.length === 0) return [];
	return [
		"Declined items (include in your done report):",
		...entries.map(
			entry =>
				`- ${cleanOneLine(entry.step, TITLE_MAX)} ${cleanOneLine(entry.id, TITLE_MAX)} ${quoteAgentLine(entry.title, TITLE_MAX)} — ${quoteAgentLine(entry.reason, REASON_MAX)}`,
		),
	];
}

function formatBlockingLines(blocking: readonly BlockingItemView[]): string[] {
	return blocking.flatMap(item => [
		`- ${cleanOneLine(item.id, TITLE_MAX)} ${quoteAgentLine(item.title, TITLE_MAX)}`,
		...quoteAgentBlock(item.evidence, "  "),
	]);
}

function formatSuggestionLines(suggestions: readonly SuggestionItemView[]): string[] {
	// Suggestions omit evidence on purpose; pilots inspect evidence via `flightplan item`.
	return suggestions.map(item => `- ${cleanOneLine(item.id, TITLE_MAX)} ${quoteAgentLine(item.title, TITLE_MAX)}`);
}

/** Shared by the synchronous tool result and the check delivery. */
export function formatEndResult(step: Step | string, ended: EndStepResult): FormatReportResult {
	const label = cleanOneLine(typeof step === "string" ? step : stepName(step.kind, step.id), TITLE_MAX);
	const { blocking, suggestions, summary, plan, sizeNotice, outcome } = ended;
	const lines: string[] = [];
	switch (outcome) {
		case "completed": {
			if (plan.state === "complete") lines.push(`${label} completed. The flight plan is complete: report it as your assignment says.`);
			else lines.push(`${label} completed.`);
			lines.push(AGENT_TEXT_MARK);
			if (plan.state !== "complete") lines.push(`Next: ${formatNextLine(plan)}`);
			if (summary?.trim()) lines.push("summary:", ...quoteAgentBlock(summary));
			if (plan.state === "complete") lines.push(...formatDeclinedSection(declinedEntriesOf(plan)));
			break;
		}
		case "await_pilot_answers": {
			lines.push(
				`${label} has open suggestions (no blocking items). Use flightplan item to read an item's evidence. Record an answer for each open suggestion with flightplan answer (actioned with places, ignored with reason, or duplicate with duplicate_of), then call flightplan end.`,
				AGENT_TEXT_MARK,
			);
			if (summary?.trim()) lines.push("summary:", ...quoteAgentBlock(summary));
			lines.push(...formatSuggestionLines(suggestions));
			break;
		}
		case "held_for_pilot": {
			lines.push(
				`${label} has blocking items to address. Record an answer for each open item with flightplan answer (fixed or actioned with places, declined or ignored with reason, or duplicate with duplicate_of), then call flightplan end.`,
				AGENT_TEXT_MARK,
			);
			if (summary?.trim()) lines.push("summary:", ...quoteAgentBlock(summary));
			lines.push(...formatBlockingLines(blocking));
			if (suggestions.length > 0) {
				lines.push("Suggestions:", ...formatSuggestionLines(suggestions));
			}
			break;
		}
		case "held_for_controller": {
			const [holdHead, ...holdRest] = holdBodyLines(plan);
			lines.push(`${label} is held for the controller. Wait for the controller's answer.`, AGENT_TEXT_MARK, `hold: ${holdHead}`, ...holdRest);
			if (summary?.trim()) lines.push("summary:", ...quoteAgentBlock(summary));
			if (blocking.length > 0) lines.push(...formatBlockingLines(blocking));
			if (suggestions.length > 0) {
				lines.push("Suggestions:", ...formatSuggestionLines(suggestions));
			}
			break;
		}
		default:
			return { ok: false, why: `unknown step end outcome: ${quoteAgentLine(String(outcome), TITLE_MAX)}` };
	}

	if (sizeNotice?.trim()) lines.push(cleanOneLine(sizeNotice));
	return { ok: true, text: lines.join("\n") };
}
/** Detailed view of one plan item returned by `flightplan item`. */
export function formatItemDetail(item: Item): string {
	const id = cleanOneLine(item.id, TITLE_MAX);
	const lines = [
		`${id} [${item.kind}, ${item.state}]`,
		AGENT_TEXT_MARK,
		`title: ${quoteAgentLine(item.title, TITLE_MAX)}`,
	];
	if (item.duplicateOf) lines.push(`duplicate of: ${quoteAgentLine(item.duplicateOf, TITLE_MAX)}`);
	lines.push("evidence:", ...quoteAgentBlock(item.evidence));
	if (item.history.length > 0) {
		lines.push(
			"history:",
			...item.history.flatMap(entry => {
				const look = entry.look !== undefined ? ` (look ${entry.look})` : "";
				const places = entry.places !== undefined && entry.places.length > 0 ? ` (places: ${entry.places.map(place => quoteAgentLine(place)).join(", ")})` : "";
				const head = `- ${entry.event} by ${entry.by}${look}${places}`;
				if (!entry.text) return [head];
				return linesOf(entry.text).length === 1
					? [`${head}: ${quoteAgentLine(entry.text)}`]
					: [`${head}:`, ...quoteAgentBlock(entry.text, "  ")];
			}),
		);
	}
	return lines.join("\n");
}

/** What the pilot is told when its plan edit became a controller request. */
export function formatHeldRequest(plan: Plan): string {
	const lines = [
		"The plan is held until the controller decides. Tell the controller with flight send what you ask and why, and wait.",
		AGENT_TEXT_MARK,
	];
	if (plan.hold !== undefined) lines.push(`request: ${quoteAgentLine(plan.hold.text, REASON_MAX)}`);
	return lines.join("\n");
}

const LOOK_OUTCOMES: Partial<Record<LogWhat, string>> = { passed: "passed", failed: "found blocking items", held: "held for the controller" };

/**
 * The last look's result, as its report gave it: a pilot whose waiting `end` broke as the result came
 * has it from here alone. Nothing while a check runs, whose result is still to come. A checker that
 * failed gave no result: the plan's hold tells of it.
 */
function lastCheckLines(plan: Plan): string[] {
	if (current(plan)?.state === "checking") return [];
	const entry = plan.log.findLast(({ look }) => look !== undefined);
	const step = plan.steps.find(({ id }) => id === entry?.step);
	if (entry === undefined || step === undefined) return [];
	const found = (kind: Item["kind"]) =>
		(step.items ?? []).filter(
			item =>
				item.kind === kind &&
				item.history.some(({ by, event, look }) => by === "checker" && look === entry.look && (event === "raised" || event === "still_standing")),
		);
	const suggestions = found("suggestion");
	return [
		`last check: ${cleanOneLine(stepName(step.kind, step.id), TITLE_MAX)} look ${entry.look}: ${LOOK_OUTCOMES[entry.what]}`,
		"summary:",
		...quoteAgentBlock(entry.text),
		...formatBlockingLines(found("blocking")),
		...(suggestions.length > 0 ? ["Suggestions:", ...formatSuggestionLines(suggestions)] : []),
	];
}

/** The plan as the pilot reads it: every step with bounded item titles, the last check's result and the next action. */
export function renderStatus(plan: Plan, now: number): string {
	const working = current(plan);
	const lines = [
		`Flight plan ${plan.id} (${plan.state})`,
		AGENT_TEXT_MARK,
		"objectives:",
		...plan.objectives.map(objective => `- ${quoteAgentLine(objective)}`),
		plan.tickets.length === 0 ? "no tickets" : `tickets: ${plan.tickets.join(", ")}`,
		`base: ${quoteAgentLine(plan.base)}`,
	];
	for (const step of plan.steps) {
		const dropped = step.dropped === undefined ? "" : ` — dropped: ${quoteAgentLine(step.dropped, REASON_MAX)}`;
		lines.push(`- ${cleanOneLine(stepName(step.kind, step.id), TITLE_MAX)} ${step.state}: ${quoteAgentLine(step.goal)}${dropped}`);
		if (step === working && step.criteria.length > 0) {
			lines.push("  criteria:", ...step.criteria.map(criterion => `  - ${quoteAgentLine(criterion)}`));
		}
		const items = step.items ?? [];
		if (items.length > 0) {
			lines.push(
				"  items:",
				...items.map(item => {
					const dup = item.duplicateOf ? ` -> ${quoteAgentLine(item.duplicateOf, TITLE_MAX)}` : "";
					return `  - ${cleanOneLine(item.id, TITLE_MAX)} [${item.kind}, ${item.state}] ${quoteAgentLine(item.title, TITLE_MAX)}${dup}`;
				}),
			);
		}
	}
	lines.push(...lastCheckLines(plan));
	if (plan.hold !== undefined) {
		const [holdHead, ...holdRest] = holdBodyLines(plan);
		lines.push(`Held (${duration(now - plan.hold.since)}): ${holdHead}`, ...holdRest);
	}
	if (plan.ended !== undefined) lines.push(`Ended by ${plan.ended.by}: ${quoteAgentLine(plan.ended.reason, REASON_MAX)}`);
	lines.push(`next: ${formatNextLine(plan)}`);
	return lines.join("\n");
}
