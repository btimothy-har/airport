/** Shared flight plan types and text for the tower, pilot and controller. */

export const STEP_KINDS = ["research", "design", "spec", "build"] as const;
export type StepKind = (typeof STEP_KINDS)[number] | "review";
export const CHECKED: Record<StepKind, boolean> = { research: false, design: true, spec: true, build: true, review: false };
export type StepState = "planned" | "open" | "checking" | "held" | "completed" | "dropped";
export type PlanState = "active" | "held" | "complete" | "ended";
export type HoldReason = "failed" | "declined" | "blocking_standing" | "checker_failed" | "drop" | "criteria" | "objective";
export type Who = "pilot" | "checker" | "controller" | "person";
export const PRIORITIES = ["P0", "P1", "P2", "P3"] as const;
export type Priority = (typeof PRIORITIES)[number];
export type FindingDisposition = "fixed" | "declined";
export interface FindingAnswer { disposition: FindingDisposition; reason?: string }
export interface Finding { priority: Priority; title: string; evidence: string; answer?: FindingAnswer }
export type ItemKind = "blocking" | "suggestion";
export type ItemState = "open" | "fixed" | "declined" | "accepted" | "resolved" | "still_standing" | "actioned" | "ignored" | "duplicate";
export type ItemEvent = "raised" | "fixed" | "declined" | "accepted" | "reopened" | "resolved" | "still_standing" | "actioned" | "ignored" | "duplicate";
export type ItemDisposition = "fixed" | "declined" | "actioned" | "ignored" | "duplicate";
export interface ItemHistoryEntry { at: number; by: Who; event: ItemEvent; text?: string; look?: number }
export interface Item { id: string; kind: ItemKind; title: string; evidence: string; state: ItemState; history: ItemHistoryEntry[]; duplicateOf?: string }
export interface ItemAnswer { id: string; disposition: ItemDisposition; reason?: string; duplicateOf?: string }
export interface StepCheckState { look: number; terminal?: string; resultFile?: string; attempt: number; patchId?: string; wholeChange: boolean; startedAt: number }
export interface StepPatch { patchId: string; added: number; deleted: number; file: string }
export type EndOutcome = "completed" | "await_pilot_answers" | "held_for_pilot" | "held_for_controller";
export interface BlockingItemView { id: string; title: string; evidence: string }
export interface SuggestionItemView { id: string; title: string }
export interface EndStepResult { plan: Plan; outcome: EndOutcome; summary?: string; blocking: BlockingItemView[]; suggestions: SuggestionItemView[]; sizeNotice?: string }
export interface StartStepResult { plan: Plan; prompt: string }
export interface Check { n: number; started: number; commits: string[]; verdict?: "pass" | "fail"; at?: number; explanation?: string; findings: Finding[]; corrections: string[]; checker?: string }
export interface Step { id: string; kind: StepKind; state: StepState; goal: string; criteria: string[]; spec?: string; result?: string; dropped?: string; fails: number; holdsAt: number; started?: number; finished?: number; checks: Check[]; items?: Item[]; checkState?: StepCheckState; patch?: StepPatch; estimateLines?: number; looks?: number }
export type LogWhat = "filed" | "started" | "checking" | "passed" | "failed" | "held" | "continued" | "asked" | "approved" | "refused" | "added" | "moved" | "dropped" | "changed" | "completed" | "stopped";
export interface Entry { seq: number; at: number; who: Who; what: LogWhat; step?: string; text: string }
/** `hold.value` is the new list of a criteria or objective ask. */
export interface Plan { id: number; session: string; flightId?: string; state: PlanState; base: string; filed: number; closed?: number; ended?: { by: Who; reason: string }; hold?: { reason: HoldReason; step?: string; text: string; value?: string[]; since: number }; holds: number; objectives: string[]; tickets: number[]; steps: Step[]; log: Entry[] }
export interface NewStep { id: string; kind: StepKind; goal: string; criteria: string[]; estimateLines?: number }
export interface FileInput { objectives: string[]; tickets: number[]; steps: NewStep[]; base: string }
export type Act =
	| { do: "file" }
	| { do: "start"; id: string; spec?: string }
	| { do: "end"; id: string; result: string; commits: string[]; answers?: FindingAnswer[] }
	| { do: "add"; step: NewStep; after?: string; reason: string }
	| { do: "move"; id: string; after?: string; reason: string }
	| { do: "drop"; id: string; reason: string }
	| { do: "criteria"; id: string; criteria: string[]; reason: string }
	| { do: "objective"; objectives: string[]; reason: string }
	| { do: "verdict"; id: string; n: number; verdict: "pass" | "fail"; explanation: string; findings: Finding[]; corrections: string[]; checker: string }
	| { do: "answer"; action: "continue" | "approve" | "refuse"; words: string; holds: number }
	| { do: "stop"; reason: string };

export class PlanError extends Error {}

/** The resulting plan, or the refusal, in the words the rules give. */
export type Result = { plan: Plan } | { why: string };

const ID = /^[a-z0-9][a-z0-9-]*$/;
const STOP_ALL_WORK = "; stop all work: tell the controller with flight send what you ask and why, and wait for its answer; a person at this terminal can lift it with /flightplan resume";

export const done = (step: Step): boolean => step.state === "completed" || step.state === "dropped";
/** Whether the plan still takes ops: active or held; a complete or ended one takes none. */
export const isOpen = (plan: Plan | undefined): plan is Plan => plan?.state === "active" || plan?.state === "held";
const stepOf = (plan: Plan, id: string | undefined): Step | undefined => plan.steps.find(step => step.id === id);
/** Pilot and checker words as one JSON string of at most 300 characters on one line, so a quote or newline cannot pass for a field. */
const quote = (text: string): string => JSON.stringify([...text.replace(/\s+/g, " ").replace(/\p{Cc}/gu, "").trim()].slice(0, 300).join(""));

/** The first step neither completed nor dropped. */
export const current = (plan: Plan): Step | undefined => plan.steps.find(step => !done(step));

/** `build:parser`, or just `review` when the id is the kind's own name. */
export const stepName = (kind: string, id: string): string => (id === kind ? id : `${kind}:${id}`);

export function parseStep(text: string): { kind: StepKind; id: string } | string {
	const colon = text.indexOf(":");
	const kind = colon < 0 ? text : text.slice(0, colon);
	const id = colon < 0 ? kind : text.slice(colon + 1);
	if (!(STEP_KINDS as readonly string[]).includes(kind) || !ID.test(id)) return `step ${quote(text)} is not kind or kind:id (kinds: ${STEP_KINDS.join(", ")}; id: lowercase letters, digits, hyphens)`;
	return { kind: kind as StepKind, id };
}

/** Why a plan is not active. */
const stateWhy = (plan: Plan): string | undefined =>
	plan.ended !== undefined
		? `the plan was ended by ${plan.ended.by}: ${quote(plan.ended.reason)}`
		: plan.state === "complete"
			? "the plan is complete"
			: plan.state === "held"
				? `the plan is held: ${holdText(plan)}`
				: undefined;

/** One line on why the plan is held, for the pilot's terminal and the controller; the quoted words are the pilot's. */
export function holdText(plan: Plan): string {
	const hold = plan.hold!;
	const words: Record<HoldReason, string> = {
		failed: `step ${hold.step} failed ${stepOf(plan, hold.step)?.fails} checks`,
		declined: `the pilot declined a blocking item on step ${hold.step}: ${quote(hold.text)}`,
		blocking_standing: `step ${hold.step} still has blocking items after 3 or more looks`,
		checker_failed: `the checker for step ${hold.step} failed twice: ${quote(hold.text)}`,
		drop: `the pilot asked to drop step ${hold.step}: ${quote(hold.text)}`,
		criteria: `the pilot asked to change the criteria of step ${hold.step}: ${quote(hold.text)}`,
		objective: `the pilot asked to change the objective: ${quote(hold.text)}`,
	};
	return words[hold.reason] + STOP_ALL_WORK;
}

/** What the pilot does next; a plan that is not active says why it does nothing. */
export function nextText(plan: Plan): string {
	const refused = stateWhy(plan);
	if (refused !== undefined) return refused;
	const step = current(plan)!;
	const name = stepName(step.kind, step.id);
	return step.state === "planned"
		? `start ${name}`
		: step.state === "open"
			? `end ${name}`
			: step.state === "held"
				? `answer open items and end ${name}`
				: `wait for the verdict on ${name}`;
}

const TRIES = 2;

/** The tower's line for a plan: where it stands, held or not, and what it cost. */
export function planLine(plan: Plan, now: number): string {
	const { ended, hold } = plan;
	const working = current(plan);
	const where = ended !== undefined ? `ended by ${ended.by}: ${quote(ended.reason)}` : working === undefined ? "complete" : `${stepName(working.kind, working.id)} ${working.state}`;
	const parts = [`plan ${plan.id} ${quote(headline(plan.objectives[0]))} (${plan.tickets.length === 0 ? "no tickets" : plan.tickets.join(", ")})`, where];
	if (hold !== undefined) {
		// The server raises the initial hold threshold of two after a continue.
		const again = hold.reason === "failed" && (stepOf(plan, hold.step)?.holdsAt ?? TRIES) > TRIES ? "; held again after a continue: it may be going in circles" : "";
		parts.push(`held: ${hold.reason} ${duration(now - hold.since)}${again}`);
	}
	parts.push(`failed checks ${plan.steps.reduce((sum, step) => sum + step.fails, 0)}`, `holds ${plan.holds}`);
	const dropped = plan.steps.filter(step => step.state === "dropped");
	if (plan.state === "complete" && dropped.length > 0) parts.push(`dropped: ${dropped.map(step => `${stepName(step.kind, step.id)} ${quote(step.dropped!)}`).join("; ")}`);
	return parts.join(" · ");
}

/** `45s`, `12m`, `1h 05m`. */
export function duration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** The longest a headline gets, in code points, the `…` of a cut one included. */
const HEADLINE_MAX = 200;

/** The text's first line as one line; one longer than the cap is cut at a word and ends with `…`, and so is a word that is itself longer than the cap, where the cap falls. */
export const headline = (text: string): string => {
	const first = text.trim().split("\n")[0].replace(/\s+/g, " ").trim();
	const chars = [...first];
	if (chars.length <= HEADLINE_MAX) return first;
	const kept = chars.slice(0, HEADLINE_MAX - 1);
	const space = chars[HEADLINE_MAX - 1] === " " ? kept.length : kept.lastIndexOf(" ");
	// The word the cap falls in: backing up to the space before it only helps when the word is shorter than the cap.
	const wordEnd = chars.indexOf(" ", HEADLINE_MAX - 1);
	const longWord = (wordEnd < 0 ? chars.length : wordEnd) - (space + 1) > HEADLINE_MAX;
	return `${kept.slice(0, space > 0 && !longWord ? space : kept.length).join("")}…`;
};

/** Every declined finding or item across the plan. */
export function declinedFindings(plan: Plan): string[] {
	return plan.steps.flatMap(step => [
		...step.checks.flatMap(check =>
			check.findings
				.filter(f => f.answer?.disposition === "declined")
				.map(f => `- ${step.id}#${check.n} ${f.priority} ${f.title} — ${f.answer!.reason ?? ""}`),
		),
		...(step.items ?? [])
			.filter(item => item.state === "declined" || item.history.some(entry => entry.event === "declined"))
			.map(item => {
				const reason = item.history.findLast(entry => entry.event === "declined")?.text ?? "";
				return `- ${step.id} ${item.id} ${item.title} — ${reason}`;
			}),
	]);
}

/** The `\nDeclined findings ...` block appended to completion notices when the plan has declined findings, else `""`. */
export function declinedSection(plan: Plan): string {
	const declined = declinedFindings(plan);
	return declined.length === 0 ? "" : `\nDeclined findings (include in your done report):\n${declined.join("\n")}`;
}
