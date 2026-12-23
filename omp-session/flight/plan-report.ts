/** Marked, bounded, and scrubbed formatting for pilot flight-plan reports and hold notices. */
import { cleanOneLine, quoteAgentBlock, quoteAgentLine, REASON_MAX, TITLE_MAX } from "../../core/format/plans.ts";
import {
	type BlockingItemView,
	type EndStepResult,
	nextText,
	type Plan,
	type Step,
	stepName,
	type SuggestionItemView,
} from "../../core/store/plans.ts";
import { AGENT_TEXT_MARK } from "../../core/store/tickets/types.ts";

interface DeclinedEntry {
	step: string;
	id: string;
	title: string;
	reason: string;
}

type FormatReportResult = { ok: true; text: string } | { ok: false; why: string };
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
	// Suggestions omit evidence on purpose; pilots inspect evidence via `flightplan step`.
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
				`${label} has open suggestions (no blocking items). Use flightplan step to read an item's evidence. Record an answer for each open suggestion with flightplan answer (actioned with places, ignored with reason, or duplicate with duplicate_of), then call flightplan end.`,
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

/** What the pilot is told when its plan edit became a controller request. */
export function formatHeldRequest(plan: Plan): string {
	const lines = [
		"The plan is held until the controller decides. Tell the controller with flight send what you ask and why, and wait.",
		AGENT_TEXT_MARK,
	];
	if (plan.hold !== undefined) lines.push(`request: ${quoteAgentLine(plan.hold.text, REASON_MAX)}`);
	return lines.join("\n");
}

