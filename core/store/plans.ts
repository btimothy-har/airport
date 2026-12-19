/**
 * The flight plan's rules, pure: its types, `apply` (the one place a refusal is decided and the one place a transition is
 * made) and the texts the tower, the pilot and the controller read. It imports nothing from the repository.
 */

export const TRIES = 2; // failed checks that hold a step the first time
export const MAX_TEXT = 4000; // characters in any text a plan stores
export const STEP_KINDS = ["research", "design", "spec", "build", "review"] as const;
export type StepKind = (typeof STEP_KINDS)[number];
export const CHECKED: Record<StepKind, boolean> = { research: false, design: true, spec: true, build: true, review: false };
export type StepState = "planned" | "open" | "checking" | "completed" | "dropped";
export type PlanState = "active" | "held" | "complete" | "ended";
export type HoldReason = "failed" | "drop" | "criteria" | "objective"; // the last three are asks
export type Who = "pilot" | "checker" | "controller" | "person";
export const PRIORITIES = ["P0", "P1", "P2", "P3"] as const;
export type Priority = (typeof PRIORITIES)[number];
export type FindingDisposition = "fixed" | "declined";
export interface FindingAnswer { disposition: FindingDisposition; reason?: string }
export interface Finding { priority: Priority; title: string; evidence: string; answer?: FindingAnswer }
export interface Check { n: number; started: number; commits: string[]; verdict?: "pass" | "fail"; at?: number; explanation?: string; findings: Finding[]; corrections: string[]; checker?: string }
export interface Step { id: string; kind: StepKind; state: StepState; goal: string; criteria: string[]; spec?: string; result?: string; dropped?: string; fails: number; holdsAt: number; started?: number; finished?: number; checks: Check[] }
export type LogWhat = "filed" | "started" | "checking" | "passed" | "failed" | "held" | "continued" | "asked" | "approved" | "refused" | "added" | "moved" | "dropped" | "changed" | "completed" | "stopped";
export interface Entry { seq: number; at: number; who: Who; what: LogWhat; step?: string; text: string }
/** `hold.value` is the new list of a criteria or objective ask. */
export interface Plan { id: number; session: string; state: PlanState; base: string; filed: number; closed?: number; ended?: { by: Who; reason: string }; hold?: { reason: HoldReason; step?: string; text: string; value?: string[]; since: number }; holds: number; objectives: string[]; tickets: number[]; steps: Step[]; log: Entry[] }
export interface NewStep { id: string; kind: StepKind; goal: string; criteria: string[] }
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

const ID = /^[a-z0-9][a-z0-9-]*$/;
const STOP_ALL_WORK = "; stop all work: tell the controller with flight send what you ask and why, and wait for its answer; a person at this terminal can lift it with /flightplan resume";
const BLOCKING_HOLD_TEXT = "failed checks included a failing command, a P0/P1 finding, or no findings";
const isP2P3Only = (findings: readonly Finding[]): boolean => findings.length > 0 && !findings.some(f => f.priority === "P0" || f.priority === "P1");
const ANSWERED = { continue: "continued", approve: "approved", refuse: "refused" } as const;
/** Per edit: what its reason must tell, and what the refusal while a step is being checked adds. */
const EDITS = {
	add: { needs: "why the plan gets this step", then: "" },
	move: { needs: "why the step moves", then: "" },
	drop: { needs: "why the step goes", then: ", then ask to drop it" },
	criteria: { needs: "why the criteria change", then: ", then ask to change its criteria" },
	objective: { needs: "why the objective changes", then: ", then ask to change the objective" },
};

export const done = (step: Step): boolean => step.state === "completed" || step.state === "dropped";
/** Whether the plan still takes ops: active or held; a complete or ended one takes none. */
export const isOpen = (plan: Plan | undefined): plan is Plan => plan?.state === "active" || plan?.state === "held";
const stepOf = (plan: Plan, id: string | undefined): Step | undefined => plan.steps.find(step => step.id === id);
/** Pilot and checker words as one JSON string of at most 300 characters on one line, so a quote or newline cannot pass for a field. */
const quote = (text: string): string => JSON.stringify([...text.replace(/\s+/g, " ").replace(/\p{Cc}/gu, "").trim()].slice(0, 300).join(""));
const filled = (lines: string[]): string[] => lines.filter(line => line.trim() !== "");
const needsObjectives = (op: string): string => `${op} needs objectives: the work you were given, one or more`;
const repeats = (id: string): string => `step id "${id}" repeats; give each step its own id`;
const planned = (step: NewStep): Step => ({ id: step.id, kind: step.kind, state: "planned", goal: step.goal, criteria: filled(step.criteria), fails: 0, holdsAt: TRIES, checks: [] });

/** The first step neither completed nor dropped. */
export const current = (plan: Plan): Step | undefined => plan.steps.find(step => !done(step));
/** Whether the last step not dropped is a review: the one rule for how a plan ends, applied when a plan is filed or edited and never when one is read. */
const endsInReview = (steps: readonly Step[]): boolean => steps.findLast(step => step.state !== "dropped")?.kind === "review";
const notEndingInReview = (steps: readonly Step[]): string => {
	const last = steps.findLast(step => step.state !== "dropped")!;
	return `a plan ends with a review: this would leave ${stepName(last.kind, last.id)} as the last step; put the change before the plan's last review, or add a review after ${last.id} first`;
};
/** `build:parser`, or just `review` when the id is the kind's own name. */
export const stepName = (kind: string, id: string): string => (id === kind ? id : `${kind}:${id}`);

export function parseStep(text: string): { kind: StepKind; id: string } | string {
	const colon = text.indexOf(":");
	const kind = colon < 0 ? text : text.slice(0, colon);
	const id = colon < 0 ? kind : text.slice(colon + 1);
	if (!(STEP_KINDS as readonly string[]).includes(kind) || !ID.test(id)) return `step ${quote(text)} is not kind or kind:id (kinds: ${STEP_KINDS.join(", ")}; id: lowercase letters, digits, hyphens)`;
	return { kind: kind as StepKind, id };
}

/** The refusal for a text longer than MAX_TEXT anywhere in `value`, named by the field that holds it. */
function tooLong(value: unknown, field = ""): string | undefined {
	if (typeof value === "string") {
		const length = [...value].length;
		return length > MAX_TEXT ? `${field} is ${length} characters; keep it to ${MAX_TEXT} or fewer` : undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	for (const [key, item] of Object.entries(value)) {
		const long = tooLong(item, Array.isArray(value) ? field : key);
		if (long !== undefined) return long;
	}
	return undefined;
}

export function newPlan(input: FileInput, session: string, at: number): { plan: Plan } | { why: string } {
	const objectives = filled(input.objectives);
	if (objectives.length === 0) return { why: needsObjectives("file") };
	const steps = input.steps.map(planned);
	if (input.steps.length < 2) return { why: "a plan needs at least two steps; the smallest plan is a build and its review" };
	if (!endsInReview(steps)) return { why: "a plan ends with a review: file a review as the last step, e.g. build, review or design, build, review" };
	const seen = new Set<string>();
	for (const step of input.steps) {
		if (seen.has(step.id)) return { why: repeats(step.id) };
		seen.add(step.id);
		if (step.goal.trim() === "") return { why: `step ${stepName(step.kind, step.id)} needs a goal` };
	}
	const long = tooLong(input);
	if (long !== undefined) return { why: long };
	const log: Entry[] = [{ seq: 1, at, who: "pilot", what: "filed", text: headline(objectives[0]) }];
	return { plan: { id: 0, session, state: "active", base: input.base, filed: at, holds: 0, objectives, tickets: input.tickets, steps, log } };
}

/** Why no act but an answer or a stop goes through now: the plan is held, complete or ended. */
const stateWhy = (plan: Plan): string | undefined =>
	plan.ended !== undefined
		? `the plan was ended by ${plan.ended.by}: ${quote(plan.ended.reason)}`
		: plan.state === "complete"
			? "the plan is complete"
			: plan.state === "held"
				? `the plan is held: ${holdText(plan)}`
				: undefined;

/** Why a step is being checked and so nothing about the plan may change, when one is. */
function waitingFor(plan: Plan, then = ""): string | undefined {
	const step = plan.steps.find(other => other.state === "checking");
	return step && `step ${step.id} is being checked: wait for its verdict${then}`;
}

/** The step `id` names when it can still be acted on, else the words that refuse it. */
function target(plan: Plan, id: string): Step | string {
	const step = stepOf(plan, id);
	if (step === undefined) return `step ${id} is not in the plan`;
	if (step.state === "completed") return `step ${id} is completed and stays in the plan`;
	if (step.state === "dropped") return `step ${id} is dropped already`;
	return step;
}

/** The index a step goes in: right after `after`, else right after the open step, else at the front of the planned steps. */
function placement(steps: Step[], after: string | undefined, subject: string): number | string {
	const open = steps.findIndex(step => step.state === "open");
	if (after === undefined) return open >= 0 ? open + 1 : steps.findIndex(step => !done(step));
	const index = steps.findIndex(step => step.id === after);
	if (index < 0) return `after: step ${after} is not in the plan`;
	// Finished work stays where it is: nothing goes before the open step, or before the last completed one.
	const floor = open >= 0 ? open : steps.findLastIndex(step => step.state === "completed");
	return index < floor ? `${subject} goes after ${steps[floor].id} or later` : index + 1;
}

export function apply(plan: Plan, act: Act, by: Who, at: number): { plan: Plan } | { why: string } {
	const why = stateWhy(plan);
	if (why !== undefined && !(plan.state === "held" && (act.do === "answer" || act.do === "stop"))) return { why };
	const next = structuredClone(plan);
	const refusal = transition(next, act, by, at);
	return refusal === undefined ? { plan: next } : { why: refusal };
}

/** Makes the act's change in `plan`, which is a copy the caller drops on a refusal; returns the refusal's words. */
function transition(plan: Plan, act: Act, by: Who, at: number): string | undefined {
	// A checker's verdict is never refused for length: the pilot would wait on a check that cannot close.
	const long = act.do === "verdict" ? undefined : tooLong(act);
	if (long !== undefined) return long;
	if ("reason" in act && act.do !== "stop") {
		if (act.reason.trim() === "") return `${act.do} needs reason: ${EDITS[act.do].needs}`;
		const waiting = waitingFor(plan, EDITS[act.do].then);
		if (waiting !== undefined) return waiting;
	}

	const note = (what: LogWhat, text: string, step?: string): void => {
		plan.log.push({ seq: plan.log.length + 1, at, who: by, what, step, text });
	};
	const holdPlan = (reason: HoldReason, step: string | undefined, text: string, value?: string[]): void => {
		plan.state = "held";
		plan.hold = { reason, step, text, value, since: at };
		plan.holds += 1;
	};

	switch (act.do) {
		case "file":
			return `flight plan ${plan.id} is open: only a person ends a plan (/flightplan stop <reason>)`;

		case "start": {
			const step = target(plan, act.id);
			if (typeof step === "string") return step;
			if (step.state === "checking") return waitingFor(plan);
			if (step.state === "open") break;
			const before = plan.steps.slice(0, plan.steps.indexOf(step)).find(other => !done(other));
			if (before !== undefined) return `step ${step.id} starts once the steps before it are done: ${before.id} is ${before.state}`;
			if (CHECKED[step.kind] && step.criteria.length === 0) return `step ${step.id} needs a criterion before it starts: set them with criteria {id, criteria, reason}`;
			if (act.spec !== undefined && step.kind !== "build") return `spec names a spec sheet for a build step; ${step.id} is a ${step.kind}`;
			step.state = "open";
			step.started = at;
			step.spec = act.spec;
			note("started", act.spec ?? "", step.id);
			break;
		}

		case "end": {
			const step = target(plan, act.id);
			if (typeof step === "string") return step;
			if (step.state === "planned") return `step ${step.id} is not started`;
			if (act.result.trim() === "") return "end needs result";
			if (step.kind === "build" && act.commits.length === 0) return "end needs commits: name the commits you made for this step";
			if (step.kind !== "build" && step.kind !== "review" && act.commits.length > 0) return "commits are named on build and review steps";
			const wasChecking = step.state === "checking";
			const lastFailed = step.checks.findLast(c => c.verdict === "fail");
			const failed = lastFailed && lastFailed.findings.length > 0 ? lastFailed : undefined;
			const answers = act.answers ?? [];
			if (failed === undefined) {
				if (answers.length > 0) return "answers are only given after a failed check with findings";
			} else {
				const alreadyAnswered = failed.findings.every(f => f.answer !== undefined);
				if (!(wasChecking && alreadyAnswered && answers.length === 0)) {
					if (answers.length !== failed.findings.length) return `end needs ${failed.findings.length} answers for the findings of check ${failed.n} (got ${answers.length}); pass answers: [{disposition: "fixed" | "declined", reason?}] in order (declined needs a reason)`;
					for (let i = 0; i < answers.length; i++) {
						const ans = answers[i];
						const trimmed = ans.reason?.trim() ?? "";
						const reason = trimmed === "" ? undefined : trimmed;
						if (ans.disposition === "declined" && reason === undefined) return `declined finding ${i + 1} needs a reason`;
						failed.findings[i].answer = reason === undefined ? { disposition: ans.disposition } : { disposition: ans.disposition, reason };
					}
				}
			}
			step.result = act.result;
			if (CHECKED[step.kind] || wasChecking) {
				step.state = "checking";
				step.checks.push({ n: step.checks.length + 1, started: at, commits: act.commits, findings: [], corrections: [] });
				note("checking", act.result, step.id);
			} else {
				step.state = "completed";
				step.finished = at;
				note("completed", act.result, step.id);
			}
			break;
		}

		case "verdict": {
			const step = stepOf(plan, act.id);
			if (step?.state !== "checking") return `step ${act.id} is not being checked`;
			const isLaterReview = step.checks.some(c => c.verdict !== undefined);
			const check = step.checks[step.checks.length - 1];
			if (act.n !== check.n) return `check ${act.n} of ${act.id} is not its open check (${check.n})`;
			const findings: Finding[] = act.findings.map(({ priority, title, evidence }) => ({ priority, title, evidence }));
			const p2p3Only = isP2P3Only(findings);
			const effectiveVerdict = act.verdict === "fail" && isLaterReview && p2p3Only ? "pass" : act.verdict;
			Object.assign(check, { verdict: effectiveVerdict, at, explanation: act.explanation, findings, corrections: act.corrections, checker: act.checker });
			if (effectiveVerdict === "pass") {
				step.state = "completed";
				step.finished = at;
				note("passed", act.explanation, step.id);
			} else {
				step.state = "open";
				if (!p2p3Only) {
					step.fails += 1;
					if (step.fails < step.holdsAt) note("failed", act.explanation, step.id);
					else {
						holdPlan("failed", step.id, BLOCKING_HOLD_TEXT);
						note("held", act.explanation, step.id);
					}
				} else {
					note("failed", act.explanation, step.id);
				}
			}
			break;
		}

		case "add": {
			const added = act.step;
			if (plan.steps.some(step => step.id === added.id)) return repeats(added.id);
			if (added.goal.trim() === "") return `step ${stepName(added.kind, added.id)} needs a goal`;
			const place = placement(plan.steps, act.after, "a new step");
			if (typeof place === "string") return place;
			plan.steps.splice(place, 0, planned(added));
			if (!endsInReview(plan.steps)) return notEndingInReview(plan.steps);
			note("added", act.reason, added.id);
			break;
		}

		case "move": {
			const step = target(plan, act.id);
			if (typeof step === "string") return step;
			if (step.state === "open") return `step ${step.id} is open and stays where it is`;
			const place = placement(plan.steps, act.after, `step ${step.id}`);
			if (typeof place === "string") return place;
			const from = plan.steps.indexOf(step);
			plan.steps.splice(from, 1);
			plan.steps.splice(place > from ? place - 1 : place, 0, step);
			if (!endsInReview(plan.steps)) return notEndingInReview(plan.steps);
			note("moved", act.reason, step.id);
			break;
		}

		case "drop": {
			const step = target(plan, act.id);
			if (typeof step === "string") return step;
			if (!plan.steps.some(other => other !== step && other.state !== "dropped")) return "the plan needs a step left: a person stops a plan with /flightplan stop";
			const left = plan.steps.filter(other => other !== step);
			if (!endsInReview(left)) return notEndingInReview(left);
			if (step.state === "planned") {
				step.state = "dropped";
				step.dropped = act.reason;
				step.finished = at;
				note("dropped", act.reason, step.id);
			} else {
				holdPlan("drop", step.id, act.reason);
				note("asked", act.reason, step.id);
			}
			break;
		}

		case "criteria": {
			const step = target(plan, act.id);
			if (typeof step === "string") return step;
			const criteria = filled(act.criteria);
			if (CHECKED[step.kind] && criteria.length === 0) return `step ${step.id} is checked: it keeps at least one criterion`;
			if (step.state === "planned") {
				step.criteria = criteria;
				note("changed", act.reason, step.id);
			} else {
				holdPlan("criteria", step.id, act.reason, criteria);
				note("asked", act.reason, step.id);
			}
			break;
		}

		case "objective": {
			const objectives = filled(act.objectives);
			if (objectives.length === 0) return needsObjectives("objective");
			holdPlan("objective", undefined, act.reason, objectives);
			note("asked", act.reason);
			break;
		}

		case "answer": {
			const asked = plan.hold;
			if (asked === undefined) return "the plan is not held";
			if (act.holds !== plan.holds) return `the hold changed: this answer is for hold ${act.holds}, the plan is now on hold ${plan.holds}; read its status and answer again`;
			const step = stepOf(plan, asked.step);
			if (asked.reason === "failed" && act.action !== "continue") return `the hold on ${asked.step} is answered with continue`;
			if (asked.reason !== "failed" && act.action === "continue") return step === undefined ? "the hold is a request to change the objective: answer approve or refuse" : `the hold on ${step.id} is a request: answer approve or refuse`;
			if (act.action === "approve") {
				if (step === undefined) plan.objectives = asked.value!;
				else if (asked.reason === "drop") {
					step.state = "dropped";
					step.dropped = asked.text;
					step.finished = at;
				} else step.criteria = asked.value!;
			} else if (act.action === "continue" && step !== undefined) step.holdsAt = Math.max(step.holdsAt, step.fails + 1);
			plan.state = "active";
			plan.hold = undefined;
			note(ANSWERED[act.action], act.words, asked.step);
			break;
		}

		case "stop":
			if (act.reason.trim() === "") return "stop needs a reason";
			plan.state = "ended";
			plan.ended = { by, reason: act.reason };
			plan.closed = at;
			plan.hold = undefined;
			note("stopped", act.reason);
			break;
	}

	if (plan.state === "active" && plan.steps.every(done)) {
		plan.state = "complete";
		plan.closed = at;
		note("completed", "");
	}
	return undefined;
}

/** One line on why the plan is held, for the pilot's terminal and the controller; the quoted words are the pilot's. */
export function holdText(plan: Plan): string {
	const hold = plan.hold!;
	const words: Record<HoldReason, string> = {
		failed: `step ${hold.step} failed ${stepOf(plan, hold.step)?.fails} checks`,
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
	return step.state === "planned" ? `start ${name}` : step.state === "open" ? `end ${name}` : `wait for the verdict on ${name}`;
}

/** The tower's line for a plan: where it stands, held or not, and what it cost. */
export function planLine(plan: Plan, now: number): string {
	const { ended, hold } = plan;
	const working = current(plan);
	const where = ended !== undefined ? `ended by ${ended.by}: ${quote(ended.reason)}` : working === undefined ? "complete" : `${stepName(working.kind, working.id)} ${working.state}`;
	const parts = [`plan ${plan.id} ${quote(headline(plan.objectives[0]))} (${plan.tickets.length === 0 ? "no tickets" : plan.tickets.join(", ")})`, where];
	if (hold !== undefined) {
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

/** Every declined finding across the plan, formatted as `- <step>#<n> <priority> <title> — <reason>`. */
export function declinedFindings(plan: Plan): string[] {
	return plan.steps.flatMap(step =>
		step.checks.flatMap(check =>
			check.findings
				.filter(f => f.answer?.disposition === "declined")
				.map(f => `- ${step.id}#${check.n} ${f.priority} ${f.title} — ${f.answer!.reason ?? ""}`),
		),
	);
}

/** The `\nDeclined findings ...` block appended to completion notices when the plan has declined findings, else `""`. */
export function declinedSection(plan: Plan): string {
	const declined = declinedFindings(plan);
	return declined.length === 0 ? "" : `\nDeclined findings (include in your done report):\n${declined.join("\n")}`;
}
