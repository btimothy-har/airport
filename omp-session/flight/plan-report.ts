/** Marked, bounded, and scrubbed formatting for pilot flight-plan reports, status, item details, and hold notices. */
import { promptLine, promptLines } from "../../core/format/text.ts";
import {
	type BlockingItemView,
	current,
	duration,
	type EndStepResult,
	holdText,
	type Item,
	nextText,
	type Plan,
	type Step,
	stepName,
	type SuggestionItemView,
} from "../../core/store/plans.ts";
import { linesOf } from "../../core/store/tickets/entries.ts";
import { AGENT_TEXT_MARK } from "../../core/store/tickets/types.ts";

export { AGENT_TEXT_MARK };

/** Maximum code points kept for an item or finding title, matching the former checker bound. */
export const TITLE_MAX = 80;

/** Maximum code points kept for single-line hold/ended/decline reasons, matching `core/store/plans.ts`. */
export const REASON_MAX = 300;

export interface DeclinedEntry {
	step: string;
	id: string;
	title: string;
	reason: string;
}

export type FormatReportResult = { ok: true; text: string } | { ok: false; why: string };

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

/** Scrubbed single-line `holdText(plan)`. */
export function formatHoldText(plan: Plan): string {
	return cleanOneLine(holdText(plan));
}

function declinedEntriesOf(plan: Plan): DeclinedEntry[] {
	return plan.steps.flatMap(step => [
		...step.checks.flatMap(check =>
			check.findings
				.filter(f => f.answer?.disposition === "declined")
				.map(f => ({
					step: `${step.id}#${check.n}`,
					id: f.priority,
					title: f.title,
					reason: f.answer!.reason ?? "",
				})),
		),
		...(step.items ?? [])
			.filter(item => item.state === "declined" || item.history.some(entry => entry.event === "declined"))
			.map(item => ({
				step: step.id,
				id: item.id,
				title: item.title,
				reason: item.history.findLast(entry => entry.event === "declined")?.text ?? "",
			})),
	]);
}

function formatDeclinedSection(entries: readonly DeclinedEntry[]): string[] {
	if (entries.length === 0) return [];
	return [
		"Declined findings (include in your done report):",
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
			if (plan.state !== "complete") lines.push(`Next: ${cleanOneLine(nextText(plan))}`);
			if (summary?.trim()) lines.push("summary:", ...quoteAgentBlock(summary));
			if (plan.state === "complete") lines.push(...formatDeclinedSection(declinedEntriesOf(plan)));
			break;
		}
		case "await_pilot_answers": {
			lines.push(
				`${label} has open suggestions (no blocking items). Use flightplan item to read an item's evidence. Call flightplan end again with one answer per open suggestion (actioned, ignored, or duplicate).`,
				AGENT_TEXT_MARK,
			);
			if (summary?.trim()) lines.push("summary:", ...quoteAgentBlock(summary));
			lines.push(...formatSuggestionLines(suggestions));
			break;
		}
		case "held_for_pilot": {
			lines.push(
				`${label} has blocking items to address. Call flightplan end again with one answer per open item (fixed, declined with reason, actioned, ignored, or duplicate).`,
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
			const hold = plan.hold ? formatHoldText(plan) : "awaiting controller decision";
			lines.push(`${label} is held for the controller. Wait for the controller's answer.`, AGENT_TEXT_MARK, `hold: ${hold}`);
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
				const head = `- ${entry.event} by ${entry.by}${look}`;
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

/** The plan as the pilot reads it: every step with bounded item titles (no evidence) and next action. */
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
	if (plan.hold !== undefined) lines.push(`Held: ${formatHoldText(plan)} (held for ${duration(now - plan.hold.since)})`);
	if (plan.ended !== undefined) lines.push(`Ended by ${plan.ended.by}: ${quoteAgentLine(plan.ended.reason, REASON_MAX)}`);
	lines.push(`next: ${cleanOneLine(nextText(plan))}`);
	return lines.join("\n");
}
