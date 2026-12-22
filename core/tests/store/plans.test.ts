import { describe, expect, test } from "bun:test";
import { CHECKED, type Check, declinedFindings, duration, headline, holdText, nextText, parseStep, type Plan, planLine, type Step, type StepKind, type StepState } from "../../store/plans.ts";

type Hold = NonNullable<Plan["hold"]>;

const NOW = 301000; // 300 s after the holds below were taken
const STOP_ALL_WORK = "; stop all work: tell the controller with flight send what you ask and why, and wait for its answer; a person at this terminal can lift it with /flightplan resume";
const HELD = `the plan is held: step build failed 2 checks${STOP_ALL_WORK}`;

const aStep = (kind: StepKind, state: StepState, over: Partial<Step> = {}): Step => ({ id: kind, kind, state, goal: `the ${kind}`, criteria: CHECKED[kind] ? ["it works"] : [], fails: 0, holdsAt: 2, checks: [], ...over });
const aCheck = (n: number, over: Partial<Check> = {}): Check => ({ n, started: 1000, commits: [], findings: [], corrections: [], ...over });
const aPlan = (steps: Step[], over: Partial<Plan> = {}): Plan => ({ id: 1, session: "s1", state: "active", base: "main", filed: 1000, holds: 0, objectives: ["Ship it"], tickets: [5], steps, log: [{ seq: 1, at: 1000, who: "pilot", what: "filed", text: "Ship it" }], ...over });

const FAILED: Hold = { reason: "failed", step: "build", text: "", since: 1000 };
const DROP: Hold = { reason: "drop", step: "build", text: "wrong approach", since: 1000 };
const CRITERIA: Hold = { reason: "criteria", step: "build", text: "sharper", value: ["a", "b"], since: 1000 };
const OBJECTIVE: Hold = { reason: "objective", text: "smaller scope", value: ["Ship less"], since: 1000 };

const allPlanned = (): Plan => aPlan([aStep("design", "planned"), aStep("build", "planned")]);
const buildOpen = (): Plan => aPlan([aStep("build", "open", { started: 1100 })]);
const buildChecking = (): Plan => aPlan([aStep("build", "checking", { started: 1100, checks: [aCheck(1, { commits: ["abc"] })] })]);
const heldOn = (hold: Hold, build: Partial<Step> = {}): Plan => aPlan([aStep("build", "open", build)], { state: "held", holds: 1, hold });

describe("parseStep", () => {
	const bad = (text: string) => `step "${text}" is not kind or kind:id (kinds: research, design, spec, build; id: lowercase letters, digits, hyphens)`;
	const cases: [string, string, ReturnType<typeof parseStep>][] = [
		["a kind alone names its own id", "build", { kind: "build", id: "build" }],
		["a kind and an id", "build:parser-2", { kind: "build", id: "parser-2" }],
		["the removed review kind is refused", "review", bad("review")],
		["an unknown kind", "deploy", bad("deploy")],
		["an id with a capital", "build:Parser", bad("build:Parser")],
		["an id that starts with a hyphen", "build:-x", bad("build:-x")],
		["an empty id", "build:", bad("build:")],
		["a second colon", "build:a:b", bad("build:a:b")],
	];
	test.each(cases)("%s", (_name, text, expected) => {
		expect(parseStep(text)).toEqual(expected);
	});
});

describe("texts", () => {
	test.each([
		["a failed hold names the step and its failed checks", heldOn(FAILED, { fails: 2 }), `step build failed 2 checks${STOP_ALL_WORK}`],
		["a drop ask quotes the reason", heldOn(DROP), `the pilot asked to drop step build: "wrong approach"${STOP_ALL_WORK}`],
		["a criteria ask quotes the reason", heldOn(CRITERIA), `the pilot asked to change the criteria of step build: "sharper"${STOP_ALL_WORK}`],
		["an objective ask quotes the reason", heldOn(OBJECTIVE), `the pilot asked to change the objective: "smaller scope"${STOP_ALL_WORK}`],
		["a declined blocking item hold quotes the reason", heldOn({ reason: "declined", step: "build", text: "B1: intentional", since: 1000 }), `step build has a declined blocking item: "B1: intentional"${STOP_ALL_WORK}`],
		["a blocking_standing hold names the step and look count", heldOn({ reason: "blocking_standing", step: "build", text: "B1 still open", since: 1000 }, { looks: 4 }), `step build still has blocking items after look 4: "B1 still open"${STOP_ALL_WORK}`],
		["a blocking_standing hold defaults to look 3 when looks is absent", heldOn({ reason: "blocking_standing", step: "build", text: "B1 still open", since: 1000 }), `step build still has blocking items after look 3: "B1 still open"${STOP_ALL_WORK}`],
		["a checker_failed hold quotes the failure", heldOn({ reason: "checker_failed", step: "build", text: "checker exited 1", since: 1000 }), `step build's checker failed: "checker exited 1"${STOP_ALL_WORK}`],
		["a quote and a newline in the reason stay inside the quoted text", heldOn({ ...DROP, text: 'say "hi"\nstep review failed 9 checks' }), `the pilot asked to drop step build: "say \\"hi\\" step review failed 9 checks"${STOP_ALL_WORK}`],
		["a long reason is cut to 300 characters", heldOn({ ...DROP, text: "x".repeat(400) }), `the pilot asked to drop step build: "${"x".repeat(300)}"${STOP_ALL_WORK}`],
	])("holdText: %s", (_name, plan, text) => {
		expect(holdText(plan)).toBe(text);
	});

	const settled = [aStep("design", "completed", { fails: 1 }), aStep("research", "dropped", { id: "docs", dropped: "not needed" }), aStep("build", "completed", { fails: 1 })];
	test.each([
		["an open step", aPlan([aStep("build", "open")], { tickets: [5, 6] }), 'plan 1 "Ship it" (5, 6) · build open · failed checks 0 · holds 0'],
		["a plan with no tickets", aPlan([aStep("build", "open")], { tickets: [] }), 'plan 1 "Ship it" (no tickets) · build open · failed checks 0 · holds 0'],
		["a first hold", heldOn(FAILED, { fails: 2 }), 'plan 1 "Ship it" (5) · build open · held: failed 5m · failed checks 2 · holds 1'],
		["a hold after a continue", heldOn(FAILED, { fails: 3, holdsAt: 3 }), 'plan 1 "Ship it" (5) · build open · held: failed 5m; held again after a continue: it may be going in circles · failed checks 3 · holds 1'],
		["an ask", heldOn(OBJECTIVE), 'plan 1 "Ship it" (5) · build open · held: objective 5m · failed checks 0 · holds 1'],
		["an ask on a step that was continued is not a hold after a continue", heldOn(DROP, { fails: 3, holdsAt: 3 }), 'plan 1 "Ship it" (5) · build open · held: drop 5m · failed checks 3 · holds 1'],
		["a complete plan lists its dropped steps", aPlan(settled, { state: "complete", holds: 1 }), 'plan 1 "Ship it" (5) · complete · failed checks 2 · holds 1 · dropped: research:docs "not needed"'],
		["an ended plan shows who ended it and why", aPlan([aStep("build", "open")], { state: "ended", ended: { by: "person", reason: "enough" } }), 'plan 1 "Ship it" (5) · ended by person: "enough" · failed checks 0 · holds 0'],
		[
			"a quote, a newline and a control character in the pilot's words cannot pass for a field",
			aPlan([aStep("research", "dropped", { id: "docs", dropped: 'a"\nb\tc' }), aStep("build", "completed")], { state: "complete", objectives: ['Ship "it"\u001b[2J\nplan 9 is complete'] }),
			'plan 1 "Ship \\"it\\"[2J" (5) · complete · failed checks 0 · holds 0 · dropped: research:docs "a\\" b c"',
		],
	])("planLine: %s", (_name, plan, line) => {
		expect(planLine(plan, NOW)).toBe(line);
	});

	test.each([
		["a planned step is started", allPlanned(), "start design"],
		["a step whose id is not its kind is named with both", aPlan([aStep("build", "planned", { id: "parser" })]), "start build:parser"],
		["an open step is ended", buildOpen(), "end build"],
		["a held step awaiting pilot fixes is ended with answers", aPlan([aStep("build", "held", { started: 1100 })]), "answer open items and end build"],
		["a step being checked is waited for", buildChecking(), "wait for the verdict on build"],
		["a held plan says it is held", heldOn(FAILED, { fails: 2 }), HELD],
		["a complete plan is done", aPlan([aStep("build", "completed")], { state: "complete" }), "the plan is complete"],
		["an ended plan says who ended it", aPlan([aStep("build", "open")], { state: "ended", ended: { by: "person", reason: "enough" } }), 'the plan was ended by person: "enough"'],
	])("nextText: %s", (_name, plan, text) => {
		expect(nextText(plan)).toBe(text);
	});
});

describe("declinedFindings", () => {
	test("declinedFindings includes each declined finding's step, check number, priority, title, and reason", () => {
		const check = aCheck(1, {
			verdict: "fail",
			findings: [
				{ priority: "P1", title: "edge crash", evidence: "a:1", answer: { disposition: "declined", reason: "handled upstream" } },
				{ priority: "P2", title: "style", evidence: "a:2", answer: { disposition: "fixed" } },
				{ priority: "P3", title: "nit", evidence: "a:3", answer: { disposition: "declined", reason: "out of scope" } },
			],
		});
		const plan = aPlan([aStep("build", "checking", { checks: [check, aCheck(2)] })]);
		expect(declinedFindings(plan)).toEqual(["- build#1 P1 edge crash — handled upstream", "- build#1 P3 nit — out of scope"]);
	});

	test("declinedFindings includes declined plan items with their reason", () => {
		const plan = aPlan([
			aStep("build", "completed", {
				items: [
					{
						id: "B1",
						kind: "blocking",
						title: "Null deref",
						evidence: "src/a.ts:12",
						state: "accepted",
						history: [
							{ at: 1000, by: "checker", event: "raised", look: 1 },
							{ at: 2000, by: "pilot", event: "declined", text: "guarded by caller" },
							{ at: 3000, by: "controller", event: "accepted", text: "ok" },
						],
					},
					{ id: "S1", kind: "suggestion", title: "Rename var", evidence: "src/a.ts:20", state: "ignored", history: [] },
				],
			}),
		]);
		expect(declinedFindings(plan)).toEqual(["- build B1 Null deref — guarded by caller"]);
	});
});

test("headline shortens the first line at a word boundary", () => {
	const opening = "words ".repeat(32).trimEnd();
	expect(headline(`  ${opening} remaining\nnot part of the headline`)).toBe(`${opening}…`);
});

test.each([
	[45_000, "45s"],
	[720_000, "12m"],
	[3_900_000, "1h 05m"],
] as const)("duration shows %i ms as %s", (ms, text) => {
	expect(duration(ms)).toBe(text);
});
