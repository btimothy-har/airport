import { describe, expect, test } from "bun:test";
import { type Act, apply, CHECKED, type Check, declinedFindings, type FileInput, type Finding, holdText, type LogWhat, type NewStep, newPlan, nextText, parseStep, type Plan, planLine, type Step, type StepKind, type StepState, TRIES, type Who } from "../../store/plans.ts";

type Hold = NonNullable<Plan["hold"]>;
type Result = { plan: Plan } | { why: string };

const AT = 5000;
const NOW = 301000; // 300 s after the holds below were taken
const STOP_ALL_WORK = "; stop all work: tell the controller with flight send what you ask and why, and wait for its answer; a person at this terminal can lift it with /flightplan resume";
const HELD = `the plan is held: step build failed 2 checks${STOP_ALL_WORK}`;

const aStep = (kind: StepKind, state: StepState, over: Partial<Step> = {}): Step => ({ id: kind, kind, state, goal: `the ${kind}`, criteria: CHECKED[kind] ? ["it works"] : [], fails: 0, holdsAt: TRIES, checks: [], ...over });
const aCheck = (n: number, over: Partial<Check> = {}): Check => ({ n, started: 1000, commits: [], findings: [], corrections: [], ...over });
const aPlan = (steps: Step[], over: Partial<Plan> = {}): Plan => ({ id: 1, session: "s1", state: "active", base: "main", filed: 1000, holds: 0, objectives: ["Ship it"], tickets: [5], steps, log: [{ seq: 1, at: 1000, who: "pilot", what: "filed", text: "Ship it" }], ...over });
const newStep = (kind: StepKind, id: string = kind, over: Partial<NewStep> = {}): NewStep => ({ id, kind, goal: `the ${kind}`, criteria: ["it works"], ...over });
const input = (over: Partial<FileInput> = {}): FileInput => ({ objectives: ["Ship it"], tickets: [5, 6], base: "main", steps: [newStep("build"), newStep("review")], ...over });
const ok = (result: Result): Plan => {
	if ("why" in result) throw new Error(`refused: ${result.why}`);
	return result.plan;
};

const FAILED: Hold = { reason: "failed", step: "build", text: "", since: 1000 };
const DROP: Hold = { reason: "drop", step: "build", text: "wrong approach", since: 1000 };
const CRITERIA: Hold = { reason: "criteria", step: "build", text: "sharper", value: ["a", "b"], since: 1000 };
const OBJECTIVE: Hold = { reason: "objective", text: "smaller scope", value: ["Ship less"], since: 1000 };

const allPlanned = (): Plan => aPlan([aStep("build", "planned"), aStep("review", "planned")]);
const buildOpen = (): Plan => aPlan([aStep("build", "open", { started: 1100 }), aStep("review", "planned")]);
const buildChecking = (): Plan => aPlan([aStep("build", "checking", { started: 1100, checks: [aCheck(1, { commits: ["abc"] })] }), aStep("review", "planned")]);
const designDone = (): Plan => aPlan([aStep("design", "completed"), aStep("build", "open"), aStep("review", "planned")]);
const designDropped = (): Plan => aPlan([aStep("design", "dropped", { dropped: "not needed" }), aStep("build", "open"), aStep("review", "planned")]);
const heldOn = (hold: Hold, build: Partial<Step> = {}): Plan => aPlan([aStep("build", "open", build), aStep("review", "planned")], { state: "held", holds: 1, hold });

const start = (id: string): Act => ({ do: "start", id });
const end = (id: string, result = "done", commits: string[] = []): Act => ({ do: "end", id, result, commits });
const verdict = (id: string, n: number, result: "pass" | "fail", over: Partial<Extract<Act, { do: "verdict" }>> = {}): Act => ({ do: "verdict", id, n, verdict: result, explanation: "all met", findings: [], corrections: [], checker: "agent-7", ...over });
const answer = (action: "continue" | "approve" | "refuse", words = "ok", holds = 1): Act => ({ do: "answer", action, words, holds });
const add = (id: string, over: Partial<Extract<Act, { do: "add" }>> = {}): Act => ({ do: "add", step: newStep("build", id, { goal: "fix it", criteria: ["fixed"] }), reason: "found a gap", ...over });

const FINDING: Finding = { priority: "P1", title: "missing test", evidence: "no test for the parser" };

type Flow = [name: string, plan: Plan, act: Act, by: Who, next: Record<string, unknown>, log: [LogWhat, string | undefined, string][], hold?: Hold];
const flows: Flow[] = [
	// the step flow
	["start opens the first planned step and keeps its spec sheet", allPlanned(), { do: "start", id: "build", spec: "design.md" }, "pilot", { state: "active", holds: 0, steps: [{ id: "build", state: "open", started: AT, spec: "design.md" }, { id: "review", state: "planned" }] }, [["started", "build", "design.md"]]],
	["start on an open step is accepted and writes nothing", buildOpen(), start("build"), "pilot", { state: "active", steps: [{ id: "build", state: "open", started: 1100 }, { id: "review", state: "planned" }] }, []],
	["end of an unchecked step completes it with its result", aPlan([aStep("research", "open"), aStep("build", "planned"), aStep("review", "planned")]), end("research", "found it"), "pilot", { state: "active", steps: [{ id: "research", state: "completed", finished: AT, result: "found it" }, { id: "build", state: "planned" }, { id: "review", state: "planned" }] }, [["completed", "research", "found it"]]],
	["a plan filed without a review still ends its last step and completes", aPlan([aStep("build", "completed"), aStep("research", "open")]), end("research", "found it"), "pilot", { state: "complete", steps: [{ id: "build", state: "completed" }, { id: "research", state: "completed" }] }, [["completed", "research", "found it"], ["completed", undefined, ""]]],
	["end of a review completes it with no check and the plan with it", aPlan([aStep("build", "completed"), aStep("review", "open")]), end("review", "reviewed: nothing stands"), "pilot", { state: "complete", steps: [{ id: "build", state: "completed" }, { id: "review", state: "completed", finished: AT, result: "reviewed: nothing stands" }] }, [["completed", "review", "reviewed: nothing stands"], ["completed", undefined, ""]]],
	["end again on a review left checking opens its next check, as for any checked step", aPlan([aStep("build", "completed"), aStep("review", "checking", { checks: [aCheck(1)] })]), end("review", "again"), "pilot", { state: "active", steps: [{ id: "build", state: "completed" }, { id: "review", state: "checking", checks: [{ n: 1 }, { n: 2 }] }] }, [["checking", "review", "again"]]],
	["a pass on a review left checking completes it and the plan", aPlan([aStep("build", "completed"), aStep("review", "checking", { checks: [aCheck(1)] })]), verdict("review", 1, "pass"), "checker", { state: "complete", steps: [{ id: "build", state: "completed" }, { id: "review", state: "completed" }] }, [["passed", "review", "all met"], ["completed", undefined, ""]]],
	["end of a checked step opens its first check with the commits named", buildOpen(), end("build", "built", ["abc123"]), "pilot", { state: "active", steps: [{ id: "build", state: "checking", result: "built", checks: [{ n: 1, started: AT, commits: ["abc123"] }] }, { id: "review", state: "planned" }] }, [["checking", "build", "built"]]],
	["end of a spec step goes to its check like a design's", aPlan([aStep("spec", "open"), aStep("build", "planned")]), end("spec", "specified"), "pilot", { state: "active", steps: [{ id: "spec", state: "checking", result: "specified", checks: [{ n: 1, commits: [] }] }, { id: "build", state: "planned" }] }, [["checking", "spec", "specified"]]],
	["end again on a step being checked opens check 2 and counts no failure", buildChecking(), end("build", "again", ["def456"]), "pilot", { state: "active", steps: [{ id: "build", state: "checking", fails: 0, result: "again", checks: [{ n: 1 }, { n: 2, started: AT, commits: ["def456"] }] }, { id: "review", state: "planned" }] }, [["checking", "build", "again"]]],
	["a passing verdict completes the step and keeps the checker's words on its check", buildChecking(), verdict("build", 1, "pass", { corrections: ["fix the doc"] }), "checker", { state: "active", steps: [{ id: "build", state: "completed", finished: AT, checks: [{ n: 1, verdict: "pass", at: AT, explanation: "all met", corrections: ["fix the doc"], checker: "agent-7" }] }, { id: "review", state: "planned" }] }, [["passed", "build", "all met"]]],
	["a passing verdict on the last step completes the plan", aPlan([aStep("build", "completed"), aStep("review", "checking", { checks: [aCheck(1)] })]), verdict("review", 1, "pass"), "checker", { state: "complete", closed: AT, steps: [{ id: "build", state: "completed" }, { id: "review", state: "completed", finished: AT }] }, [["passed", "review", "all met"], ["completed", undefined, ""]]],
	["a failing verdict below the threshold reopens the step and holds nothing", buildChecking(), verdict("build", 1, "fail", { explanation: "gaps", findings: [FINDING] }), "checker", { state: "active", holds: 0, steps: [{ id: "build", state: "open", fails: 1, checks: [{ n: 1, verdict: "fail", findings: [FINDING] }] }, { id: "review", state: "planned" }] }, [["failed", "build", "gaps"]]],
	["a failing verdict at the threshold reopens the step and holds the plan", aPlan([aStep("build", "checking", { fails: 1, checks: [aCheck(1, { verdict: "fail", at: 1500 }), aCheck(2)] }), aStep("review", "planned")]), verdict("build", 2, "fail", { explanation: "gaps again" }), "checker", { state: "held", holds: 1, steps: [{ id: "build", state: "open", fails: 2, checks: [{ n: 1 }, { n: 2, verdict: "fail", at: AT, explanation: "gaps again" }] }, { id: "review", state: "planned" }] }, [["held", "build", "gaps again"]], { reason: "failed", step: "build", text: "failed checks included a failing command, a P0/P1 finding, or no findings", since: AT }],
	["drop of a planned step drops it at once", aPlan([aStep("build", "open"), aStep("research", "planned"), aStep("review", "planned")]), { do: "drop", id: "research", reason: "not needed" }, "pilot", { state: "active", holds: 0, steps: [{ id: "build", state: "open" }, { id: "research", state: "dropped", dropped: "not needed", finished: AT }, { id: "review", state: "planned" }] }, [["dropped", "research", "not needed"]]],
	["drop of the last unfinished step completes the plan", aPlan([aStep("review", "completed"), aStep("research", "planned")]), { do: "drop", id: "research", reason: "not needed" }, "pilot", { state: "complete", closed: AT, steps: [{ id: "review", state: "completed" }, { id: "research", state: "dropped" }] }, [["dropped", "research", "not needed"], ["completed", undefined, ""]]],
	["drop of an open step asks and holds the plan", buildOpen(), { do: "drop", id: "build", reason: "wrong approach" }, "pilot", { state: "held", holds: 1, steps: [{ id: "build", state: "open" }, { id: "review", state: "planned" }] }, [["asked", "build", "wrong approach"]], { reason: "drop", step: "build", text: "wrong approach", since: AT }],
	["move of a planned step goes to the front of the planned steps when none is open", aPlan([aStep("design", "completed"), aStep("research", "planned"), aStep("build", "planned"), aStep("review", "planned")]), { do: "move", id: "build", reason: "build first" }, "pilot", { state: "active", steps: [{ id: "design" }, { id: "build" }, { id: "research" }, { id: "review" }] }, [["moved", "build", "build first"]]],
	["move of a planned step after a later step", aPlan([aStep("build", "open"), aStep("review", "planned"), aStep("research", "planned", { id: "docs" })]), { do: "move", id: "review", after: "docs", reason: "docs first" }, "pilot", { state: "active", steps: [{ id: "build" }, { id: "docs" }, { id: "review" }] }, [["moved", "review", "docs first"]]],
	["add lands right after the open step", buildOpen(), add("fix"), "pilot", { state: "active", steps: [{ id: "build" }, { id: "fix", kind: "build", state: "planned", goal: "fix it", criteria: ["fixed"], fails: 0, holdsAt: TRIES, checks: [] }, { id: "review" }] }, [["added", "fix", "found a gap"]]],
	["add lands at the front of the planned steps when none is open", allPlanned(), add("fix"), "pilot", { state: "active", steps: [{ id: "fix" }, { id: "build" }, { id: "review" }] }, [["added", "fix", "found a gap"]]],
	["add lands after a named later step", buildOpen(), add("fix", { step: newStep("review", "fix"), after: "review" }), "pilot", { state: "active", steps: [{ id: "build" }, { id: "review" }, { id: "fix" }] }, [["added", "fix", "found a gap"]]],
	["criteria of a planned step are replaced at once", allPlanned(), { do: "criteria", id: "build", criteria: ["a", "b"], reason: "sharper" }, "pilot", { state: "active", holds: 0, steps: [{ id: "build", criteria: ["a", "b"] }, { id: "review" }] }, [["changed", "build", "sharper"]]],
	["criteria of an open step ask and hold the plan", buildOpen(), { do: "criteria", id: "build", criteria: ["a", "b"], reason: "sharper" }, "pilot", { state: "held", holds: 1, steps: [{ id: "build", criteria: ["it works"] }, { id: "review" }] }, [["asked", "build", "sharper"]], { reason: "criteria", step: "build", text: "sharper", value: ["a", "b"], since: AT }],
	["objective asks in any state and holds the plan", allPlanned(), { do: "objective", objectives: ["Ship less"], reason: "smaller scope" }, "pilot", { state: "held", holds: 1, objectives: ["Ship it"] }, [["asked", undefined, "smaller scope"]], { reason: "objective", text: "smaller scope", value: ["Ship less"], since: AT }],

	// the plan flow
	["continue lifts a failed hold and raises the step's threshold past its failures", heldOn(FAILED, { fails: 2 }), answer("continue", "try once more"), "controller", { state: "active", holds: 1, steps: [{ id: "build", state: "open", fails: 2, holdsAt: 3 }, { id: "review" }] }, [["continued", "build", "try once more"]]],
	["approve of a drop ask drops the step", heldOn(DROP), answer("approve", "agreed"), "controller", { state: "active", steps: [{ id: "build", state: "dropped", dropped: "wrong approach", finished: AT }, { id: "review", state: "planned" }] }, [["approved", "build", "agreed"]]],
	["approve of a drop ask that leaves every step done completes the plan", aPlan([aStep("design", "completed"), aStep("build", "open")], { state: "held", holds: 1, hold: DROP }), answer("approve", "agreed"), "controller", { state: "complete", closed: AT, steps: [{ id: "design", state: "completed" }, { id: "build", state: "dropped" }] }, [["approved", "build", "agreed"], ["completed", undefined, ""]]],
	["approve of a criteria ask replaces the criteria", heldOn(CRITERIA), answer("approve", "agreed"), "controller", { state: "active", steps: [{ id: "build", criteria: ["a", "b"] }, { id: "review" }] }, [["approved", "build", "agreed"]]],
	["approve of an objective ask replaces the objectives", heldOn(OBJECTIVE), answer("approve", "agreed"), "controller", { state: "active", objectives: ["Ship less"] }, [["approved", undefined, "agreed"]]],
	["refuse of an ask changes nothing", heldOn(DROP), answer("refuse", "no"), "person", { state: "active", holds: 1, objectives: ["Ship it"], steps: [{ id: "build", state: "open", criteria: ["it works"] }, { id: "review", state: "planned" }] }, [["refused", "build", "no"]]],
	["stop ends an active plan", buildOpen(), { do: "stop", reason: "enough" }, "person", { state: "ended", closed: AT, ended: { by: "person", reason: "enough" } }, [["stopped", undefined, "enough"]]],
	["stop ends a held plan", heldOn(DROP), { do: "stop", reason: "enough" }, "person", { state: "ended", closed: AT, ended: { by: "person", reason: "enough" } }, [["stopped", undefined, "enough"]]],
];

type Refusal = [name: string, plan: Plan, act: Act, by: Who, why: string];
const refusals: Refusal[] = [
	// the plan's state first
	["a held plan refuses start", heldOn(FAILED, { fails: 2 }), start("build"), "pilot", HELD],
	["a held plan refuses end", heldOn(FAILED, { fails: 2 }), end("build", "done", ["abc"]), "pilot", HELD],
	["a held plan refuses add", heldOn(FAILED, { fails: 2 }), add("fix"), "pilot", HELD],
	["a held plan refuses move", heldOn(FAILED, { fails: 2 }), { do: "move", id: "review", reason: "r" }, "pilot", HELD],
	["a held plan refuses drop", heldOn(FAILED, { fails: 2 }), { do: "drop", id: "review", reason: "r" }, "pilot", HELD],
	["a held plan refuses criteria", heldOn(FAILED, { fails: 2 }), { do: "criteria", id: "review", criteria: ["a"], reason: "r" }, "pilot", HELD],
	["a held plan refuses objective", heldOn(FAILED, { fails: 2 }), { do: "objective", objectives: ["a"], reason: "r" }, "pilot", HELD],
	["a held plan refuses a verdict", heldOn(FAILED, { fails: 2 }), verdict("build", 1, "pass"), "checker", HELD],
	["a held plan refuses file", heldOn(FAILED, { fails: 2 }), { do: "file" }, "pilot", HELD],
	["a complete plan refuses every act", aPlan([aStep("build", "completed"), aStep("review", "completed")], { state: "complete", closed: 2000 }), start("build"), "pilot", "the plan is complete"],
	["an ended plan refuses every act with who ended it and why", aPlan([aStep("build", "open"), aStep("review", "planned")], { state: "ended", closed: 2000, ended: { by: "person", reason: "no longer needed" } }), { do: "stop", reason: "again" }, "person", 'the plan was ended by person: "no longer needed"'],
	["an active plan has no hold to answer", buildOpen(), answer("continue", "ok", 0), "controller", "the plan is not held"],
	["an answer to an earlier hold is refused", heldOn(FAILED, { fails: 2 }), answer("continue", "ok", 0), "controller", "the hold changed: this answer is for hold 0, the plan is now on hold 1; read its status and answer again"],
	["an open plan refuses a second file", buildOpen(), { do: "file" }, "pilot", "flight plan 1 is open: only a person ends a plan (/flightplan stop <reason>)"],

	// start
	["start of a step behind an unfinished one", buildOpen(), start("review"), "pilot", "step review starts once the steps before it are done: build is open"],
	["start of a checked step with no criterion", aPlan([aStep("build", "planned", { criteria: [] }), aStep("review", "planned")]), start("build"), "pilot", "step build needs a criterion before it starts: set them with criteria {id, criteria, reason}"],
	["start with a spec sheet on a step that is not a build", aPlan([aStep("design", "planned"), aStep("build", "planned"), aStep("review", "planned")]), { do: "start", id: "design", spec: "x.md" }, "pilot", "spec names a spec sheet for a build step; design is a design"],
	["start of a step being checked", buildChecking(), start("build"), "pilot", "step build is being checked: wait for its verdict"],
	["start of a completed step", designDone(), start("design"), "pilot", "step design is completed and stays in the plan"],
	["start of a dropped step", designDropped(), start("design"), "pilot", "step design is dropped already"],
	["start of a step the plan lacks", buildOpen(), start("ghost"), "pilot", "step ghost is not in the plan"],

	// end
	["end of a step not started", allPlanned(), end("build", "done", ["abc"]), "pilot", "step build is not started"],
	["end with no result", buildOpen(), end("build", " ", ["abc"]), "pilot", "end needs result"],
	["end of a build with no commits", buildOpen(), end("build"), "pilot", "end needs commits: name the commits you made for this step"],
	["end of a design with commits", aPlan([aStep("design", "open"), aStep("build", "planned"), aStep("review", "planned")]), end("design", "done", ["abc"]), "pilot", "commits are named on build and review steps"],
	["end with a result over the limit", buildOpen(), end("build", "x".repeat(4001), ["abc"]), "pilot", "result is 4001 characters; keep it to 4000 or fewer"],

	// verdict
	["verdict on a step not being checked", buildOpen(), verdict("build", 1, "pass"), "checker", "step build is not being checked"],
	["verdict for a check that is not the open one", aPlan([aStep("build", "checking", { checks: [aCheck(1), aCheck(2)] }), aStep("review", "planned")]), verdict("build", 1, "pass"), "checker", "check 1 of build is not its open check (2)"],

	// the edit matrix: reorder, add, drop, criteria and objective against a step that is open, being checked, completed or dropped (planned is free)
	["move with no reason", allPlanned(), { do: "move", id: "review", reason: " " }, "pilot", "move needs reason: why the step moves"],
	["move of an open step", buildOpen(), { do: "move", id: "build", reason: "r" }, "pilot", "step build is open and stays where it is"],
	["move while a step is being checked", buildChecking(), { do: "move", id: "review", reason: "r" }, "pilot", "step build is being checked: wait for its verdict"],
	["move of a completed step", designDone(), { do: "move", id: "design", reason: "r" }, "pilot", "step design is completed and stays in the plan"],
	["move of a dropped step", designDropped(), { do: "move", id: "design", reason: "r" }, "pilot", "step design is dropped already"],
	["move to before the open step", designDone(), { do: "move", id: "review", after: "design", reason: "r" }, "pilot", "step review goes after build or later"],
	["add with no reason", buildOpen(), add("fix", { reason: "" }), "pilot", "add needs reason: why the plan gets this step"],
	["add while a step is being checked", buildChecking(), add("fix"), "pilot", "step build is being checked: wait for its verdict"],
	["add with an id the plan uses", buildOpen(), add("review"), "pilot", 'step id "review" repeats; give each step its own id'],
	["add with the id of a dropped step", designDropped(), add("design"), "pilot", 'step id "design" repeats; give each step its own id'],
	["add with no goal", buildOpen(), add("fix", { step: newStep("build", "fix", { goal: " " }) }), "pilot", "step build:fix needs a goal"],
	["add after a step the plan lacks", buildOpen(), add("fix", { after: "ghost" }), "pilot", "after: step ghost is not in the plan"],
	["add after a completed step", designDone(), add("fix", { after: "design" }), "pilot", "a new step goes after build or later"],
	["add after a dropped step", designDropped(), add("fix", { after: "design" }), "pilot", "a new step goes after build or later"],
	["add after the last review", buildOpen(), add("fix", { after: "review" }), "pilot", "a plan ends with a review: this would leave build:fix as the last step; put the change before the plan's last review, or add a review after fix first"],
	["move of a step to after the last review", allPlanned(), { do: "move", id: "build", after: "review", reason: "r" }, "pilot", "a plan ends with a review: this would leave build as the last step; put the change before the plan's last review, or add a review after build first"],
	["drop of the plan's only review", buildOpen(), { do: "drop", id: "review", reason: "r" }, "pilot", "a plan ends with a review: this would leave build as the last step; put the change before the plan's last review, or add a review after build first"],
	["drop of the open last review, which is an ask", aPlan([aStep("build", "completed"), aStep("review", "open")]), { do: "drop", id: "review", reason: "r" }, "pilot", "a plan ends with a review: this would leave build as the last step; put the change before the plan's last review, or add a review after build first"],
	["add after a review that is followed by a dropped one", aPlan([aStep("build", "open"), aStep("review", "planned"), aStep("review", "dropped", { id: "again" })]), add("fix", { after: "review" }), "pilot", "a plan ends with a review: this would leave build:fix as the last step; put the change before the plan's last review, or add a review after fix first"],
	["drop of the last review that a dropped review follows", aPlan([aStep("build", "open"), aStep("review", "planned"), aStep("review", "dropped", { id: "again" })]), { do: "drop", id: "review", reason: "r" }, "pilot", "a plan ends with a review: this would leave build as the last step; put the change before the plan's last review, or add a review after build first"],
	["drop with no reason", allPlanned(), { do: "drop", id: "review", reason: "" }, "pilot", "drop needs reason: why the step goes"],
	["drop of a step being checked", buildChecking(), { do: "drop", id: "build", reason: "r" }, "pilot", "step build is being checked: wait for its verdict, then ask to drop it"],
	["drop of a completed step", designDone(), { do: "drop", id: "design", reason: "r" }, "pilot", "step design is completed and stays in the plan"],
	["drop of a dropped step", designDropped(), { do: "drop", id: "design", reason: "r" }, "pilot", "step design is dropped already"],
	["drop of the last step left, planned", aPlan([aStep("research", "dropped"), aStep("build", "planned")]), { do: "drop", id: "build", reason: "r" }, "pilot", "the plan needs a step left: a person stops a plan with /flightplan stop"],
	["drop of the last step left, open", aPlan([aStep("research", "dropped"), aStep("build", "open")]), { do: "drop", id: "build", reason: "r" }, "pilot", "the plan needs a step left: a person stops a plan with /flightplan stop"],
	["criteria with no reason", allPlanned(), { do: "criteria", id: "build", criteria: ["a"], reason: "" }, "pilot", "criteria needs reason: why the criteria change"],
	["criteria emptied on a planned checked step", allPlanned(), { do: "criteria", id: "build", criteria: [" "], reason: "r" }, "pilot", "step build is checked: it keeps at least one criterion"],
	["criteria emptied on an open checked step", buildOpen(), { do: "criteria", id: "build", criteria: [], reason: "r" }, "pilot", "step build is checked: it keeps at least one criterion"],
	["criteria of a step being checked", buildChecking(), { do: "criteria", id: "build", criteria: ["a"], reason: "r" }, "pilot", "step build is being checked: wait for its verdict, then ask to change its criteria"],
	["criteria of a completed step", designDone(), { do: "criteria", id: "design", criteria: ["a"], reason: "r" }, "pilot", "step design is completed and stays in the plan"],
	["criteria of a dropped step", designDropped(), { do: "criteria", id: "design", criteria: ["a"], reason: "r" }, "pilot", "step design is dropped already"],
	["objective with no reason", buildOpen(), { do: "objective", objectives: ["a"], reason: "" }, "pilot", "objective needs reason: why the objective changes"],
	["objective with no objective", buildOpen(), { do: "objective", objectives: [" "], reason: "r" }, "pilot", "objective needs objectives: the work you were given, one or more"],
	["objective while a step is being checked", buildChecking(), { do: "objective", objectives: ["a"], reason: "r" }, "pilot", "step build is being checked: wait for its verdict, then ask to change the objective"],

	// answer and stop
	["continue on a drop ask", heldOn(DROP), answer("continue"), "controller", "the hold on build is a request: answer approve or refuse"],
	["continue on a criteria ask", heldOn(CRITERIA), answer("continue"), "controller", "the hold on build is a request: answer approve or refuse"],
	["continue on an objective ask", heldOn(OBJECTIVE), answer("continue"), "person", "the hold is a request to change the objective: answer approve or refuse"],
	["approve on a failed hold", heldOn(FAILED, { fails: 2 }), answer("approve"), "controller", "the hold on build is answered with continue"],
	["refuse on a failed hold", heldOn(FAILED, { fails: 2 }), answer("refuse"), "person", "the hold on build is answered with continue"],
	["stop with no reason", buildOpen(), { do: "stop", reason: " " }, "person", "stop needs a reason"],
];

describe("apply", () => {
	test.each(flows)("%s", (...row) => {
		const [, plan, act, by, next, log, hold] = row;
		const after = ok(apply(plan, act, by, AT));
		expect(after).toMatchObject(next);
		expect(after.hold).toEqual(hold);
		expect(after.log.slice(plan.log.length).map(({ what, step, text }) => [what, step, text])).toEqual(log);
	});

	test.each(refusals)("refuses: %s", (_name, plan, act, by, why) => {
		expect(apply(plan, act, by, AT)).toEqual({ why });
	});

	test("a refusal leaves the plan it was given as it was", () => {
		const plan = buildOpen();
		const before = structuredClone(plan);
		expect(apply(plan, end("build"), "pilot", AT)).toHaveProperty("why");
		expect(plan).toEqual(before);
	});

	test("an entry is numbered after the log and carries the time and who acted", () => {
		const { log } = ok(apply(heldOn(FAILED, { fails: 2 }), answer("continue", "again"), "controller", AT));
		expect(log.slice(1)).toEqual([{ seq: 2, at: AT, who: "controller", what: "continued", step: "build", text: "again" }]);
	});

	test("every hold, a failed check's or an ask, raises holds by one and no other act does", () => {
		let plan = ok(newPlan(input(), "s1", AT));
		const script: [Act, Who][] = [
			[start("build"), "pilot"],
			[end("build", "built", ["a1"]), "pilot"],
			[verdict("build", 1, "fail"), "checker"], // the first failed check holds nothing
			[end("build", "again", ["a2"]), "pilot"],
			[verdict("build", 2, "fail"), "checker"], // the second reaches the threshold: hold 1
			[answer("continue"), "controller"], // the threshold moves past the failures
			[end("build", "again", ["a3"]), "pilot"],
			[verdict("build", 3, "fail"), "checker"], // the next failed check holds again: hold 2
			[answer("continue", "ok", 2), "controller"],
			[{ do: "drop", id: "build", reason: "wrong" }, "pilot"], // hold 3
			[answer("refuse", "ok", 3), "person"],
			[{ do: "criteria", id: "build", criteria: ["a"], reason: "r" }, "pilot"], // hold 4
			[answer("approve", "ok", 4), "controller"],
			[{ do: "objective", objectives: ["Ship less"], reason: "r" }, "pilot"], // hold 5
			[answer("approve", "ok", 5), "controller"],
		];
		for (const [act, by] of script) plan = ok(apply(plan, act, by, AT));
		expect(plan.holds).toBe(5);
		expect(plan.log.filter(({ what }) => what === "held" || what === "asked")).toHaveLength(5);
	});
});

describe("newPlan", () => {
	test.each([
		["no objectives", { objectives: [] }, "file needs objectives: the work you were given, one or more"],
		["only a blank objective", { objectives: [" "] }, "file needs objectives: the work you were given, one or more"],
		["one step", { steps: [newStep("build")] }, "a plan needs at least two steps; the smallest plan is a build and its review"],
		["a plan that does not end with a review", { steps: [newStep("design"), newStep("build")] }, "a plan ends with a review: file a review as the last step, e.g. build, review or design, build, review"],
		["a repeated step id", { steps: [newStep("build", "x"), newStep("review", "x")] }, 'step id "x" repeats; give each step its own id'],
		["a step with no goal", { steps: [newStep("build", "build", { goal: " " }), newStep("review")] }, "step build needs a goal"],
		["an objective over the limit", { objectives: ["x".repeat(4001)] }, "objectives is 4001 characters; keep it to 4000 or fewer"],
		["a criterion over the limit", { steps: [newStep("build", "build", { criteria: ["x".repeat(4001)] }), newStep("review")] }, "criteria is 4001 characters; keep it to 4000 or fewer"],
	] as [string, Partial<FileInput>, string][])("refuses %s", (_name, over, why) => {
		expect(newPlan(input(over), "s1", AT)).toEqual({ why });
	});

	test("a filing builds an active plan with every step planned and one filed entry", () => {
		expect(newPlan(input(), "s1", AT)).toEqual({
			plan: {
				id: 0,
				session: "s1",
				state: "active",
				base: "main",
				filed: AT,
				holds: 0,
				objectives: ["Ship it"],
				tickets: [5, 6],
				steps: [
					{ id: "build", kind: "build", state: "planned", goal: "the build", criteria: ["it works"], fails: 0, holdsAt: TRIES, checks: [] },
					{ id: "review", kind: "review", state: "planned", goal: "the review", criteria: ["it works"], fails: 0, holdsAt: TRIES, checks: [] },
				],
				log: [{ seq: 1, at: AT, who: "pilot", what: "filed", text: "Ship it" }],
			},
		});
	});

	test("blank objective and criterion lines are dropped from the plan", () => {
		const plan = ok(newPlan(input({ objectives: ["Ship it", " "], steps: [newStep("build", "build", { criteria: ["works", ""] }), newStep("review")] }), "s1", AT));
		expect(plan.objectives).toEqual(["Ship it"]);
		expect(plan.steps[0].criteria).toEqual(["works"]);
	});
});

describe("parseStep", () => {
	const bad = (text: string) => `step "${text}" is not kind or kind:id (kinds: research, design, spec, build, review; id: lowercase letters, digits, hyphens)`;
	const cases: [string, string, ReturnType<typeof parseStep>][] = [
		["a kind alone names its own id", "build", { kind: "build", id: "build" }],
		["a kind and an id", "build:parser-2", { kind: "build", id: "parser-2" }],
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
		["a quote and a newline in the reason stay inside the quoted text", heldOn({ ...DROP, text: 'say "hi"\nstep review failed 9 checks' }), `the pilot asked to drop step build: "say \\"hi\\" step review failed 9 checks"${STOP_ALL_WORK}`],
		["a long reason is cut to 300 characters", heldOn({ ...DROP, text: "x".repeat(400) }), `the pilot asked to drop step build: "${"x".repeat(300)}"${STOP_ALL_WORK}`],
	])("holdText: %s", (_name, plan, text) => {
		expect(holdText(plan)).toBe(text);
	});

	const settled = [aStep("build", "completed", { fails: 1 }), aStep("research", "dropped", { id: "docs", dropped: "not needed" }), aStep("review", "completed", { fails: 1 })];
	test.each([
		["an open step", aPlan([aStep("build", "open"), aStep("review", "planned")], { tickets: [5, 6] }), 'plan 1 "Ship it" (5, 6) · build open · failed checks 0 · holds 0'],
		["a plan with no tickets", aPlan([aStep("build", "open"), aStep("review", "planned")], { tickets: [] }), 'plan 1 "Ship it" (no tickets) · build open · failed checks 0 · holds 0'],
		["a first hold", heldOn(FAILED, { fails: 2 }), 'plan 1 "Ship it" (5) · build open · held: failed 5m · failed checks 2 · holds 1'],
		["a hold after a continue", heldOn(FAILED, { fails: 3, holdsAt: 3 }), 'plan 1 "Ship it" (5) · build open · held: failed 5m; held again after a continue: it may be going in circles · failed checks 3 · holds 1'],
		["an ask", heldOn(OBJECTIVE), 'plan 1 "Ship it" (5) · build open · held: objective 5m · failed checks 0 · holds 1'],
		["an ask on a step that was continued is not a hold after a continue", heldOn(DROP, { fails: 3, holdsAt: 3 }), 'plan 1 "Ship it" (5) · build open · held: drop 5m · failed checks 3 · holds 1'],
		["a complete plan lists its dropped steps", aPlan(settled, { state: "complete", holds: 1 }), 'plan 1 "Ship it" (5) · complete · failed checks 2 · holds 1 · dropped: research:docs "not needed"'],
		["an ended plan shows who ended it and why", aPlan([aStep("build", "open"), aStep("review", "planned")], { state: "ended", ended: { by: "person", reason: "enough" } }), 'plan 1 "Ship it" (5) · ended by person: "enough" · failed checks 0 · holds 0'],
		[
			"a quote, a newline and a control character in the pilot's words cannot pass for a field",
			aPlan([aStep("research", "dropped", { id: "docs", dropped: 'a"\nb\tc' }), aStep("build", "completed")], { state: "complete", objectives: ['Ship "it"\u001b[2J\nplan 9 is complete'] }),
			'plan 1 "Ship \\"it\\"[2J" (5) · complete · failed checks 0 · holds 0 · dropped: research:docs "a\\" b c"',
		],
	])("planLine: %s", (_name, plan, line) => {
		expect(planLine(plan, NOW)).toBe(line);
	});

	test.each([
		["a planned step is started", allPlanned(), "start build"],
		["a step whose id is not its kind is named with both", aPlan([aStep("build", "planned", { id: "parser" }), aStep("review", "planned")]), "start build:parser"],
		["an open step is ended", buildOpen(), "end build"],
		["a step being checked is waited for", buildChecking(), "wait for the verdict on build"],
		["a held plan says it is held", heldOn(FAILED, { fails: 2 }), HELD],
		["a complete plan is done", aPlan([aStep("build", "completed"), aStep("review", "completed")], { state: "complete" }), "the plan is complete"],
		["an ended plan says who ended it", aPlan([aStep("build", "open"), aStep("review", "planned")], { state: "ended", ended: { by: "person", reason: "enough" } }), 'the plan was ended by person: "enough"'],
	])("nextText: %s", (_name, plan, text) => {
		expect(nextText(plan)).toBe(text);
	});
});

describe("finding answers and later-review rules", () => {
	test("first review P2/P3-only fail reopens without consuming a try, answers attach on end, and later review P2/P3-only fail completes as pass", () => {
		const p1 = ok(apply(buildChecking(), verdict("build", 1, "fail", { explanation: "nits", findings: [{ priority: "P2", title: "tidy", evidence: "a:1", answer: { disposition: "fixed" } }, { priority: "P3", title: "style", evidence: "a:2" }] }), "checker", AT));
		expect(p1.state).toBe("active");
		expect(p1.steps[0].state).toBe("open");
		expect(p1.steps[0].fails).toBe(0);
		expect(p1.steps[0].checks[0].findings[0].answer).toBeUndefined();

		expect(apply(p1, end("build", "r2", ["c2"]), "pilot", AT)).toEqual({ why: 'end needs 2 answers for the findings of check 1 (got 0); pass answers: [{disposition: "fixed" | "declined", reason?}] in order (declined needs a reason)' });
		expect(apply(p1, { do: "end", id: "build", result: "r2", commits: ["c2"], answers: [{ disposition: "declined", reason: "   " }, { disposition: "fixed" }] }, "pilot", AT)).toEqual({ why: "declined finding 1 needs a reason" });
		expect(apply(p1, { do: "end", id: "build", result: "r2", commits: ["c2"], answers: [{ disposition: "fixed" }, { disposition: "declined", reason: "x".repeat(4001) }] }, "pilot", AT)).toEqual({ why: "reason is 4001 characters; keep it to 4000 or fewer" });

		const p2 = ok(apply(p1, { do: "end", id: "build", result: "r2", commits: ["c2"], answers: [{ disposition: "fixed", reason: "  " }, { disposition: "declined", reason: "  out of scope  " }] }, "pilot", AT));
		expect(p2.steps[0].checks[0].findings[0].answer).toEqual({ disposition: "fixed" });
		expect(p2.steps[0].checks[0].findings[1].answer).toEqual({ disposition: "declined", reason: "out of scope" });

		// Re-end while checking preserves existing answers when omitted and replaces when given.
		const p2b = ok(apply(p2, end("build", "r2b", ["c2b"]), "pilot", AT));
		expect(p2b.steps[0].checks[0].findings[1].answer).toEqual({ disposition: "declined", reason: "out of scope" });
		const p2c = ok(apply(p2b, { do: "end", id: "build", result: "r2c", commits: ["c2c"], answers: [{ disposition: "fixed", reason: "renamed" }, { disposition: "declined", reason: "later" }] }, "pilot", AT));
		expect(p2c.steps[0].checks[0].findings[0].answer).toEqual({ disposition: "fixed", reason: "renamed" });
		expect(p2c.steps[0].checks[0].findings[1].answer).toEqual({ disposition: "declined", reason: "later" });

		// Later review with P2/P3-only fail completes as pass.
		const p3 = ok(apply(p2c, verdict("build", 4, "fail", { explanation: "minor nit", findings: [{ priority: "P3", title: "nit", evidence: "a:9" }] }), "checker", AT));
		expect(p3.steps[0].state).toBe("completed");
		expect(p3.steps[0].fails).toBe(0);
		expect(p3.steps[0].checks[3].verdict).toBe("pass");
		expect(p3.log.at(-1)?.what).toBe("passed");
	});

	test("unexpected answers before any failed check with findings are refused, and later review P1 fails then holds", () => {
		expect(apply(buildOpen(), { do: "end", id: "build", result: "r1", commits: ["c1"], answers: [{ disposition: "fixed" }] }, "pilot", AT)).toEqual({
			why: "answers are only given after a failed check with findings",
		});
		const f1 = ok(apply(buildChecking(), verdict("build", 1, "fail", { explanation: "nit", findings: [{ priority: "P2", title: "n", evidence: "e" }] }), "checker", AT));
		const e2 = ok(apply(f1, { do: "end", id: "build", result: "r2", commits: ["c2"], answers: [{ disposition: "fixed" }] }, "pilot", AT));
		const f2 = ok(apply(e2, verdict("build", 2, "fail", { explanation: "bug", findings: [FINDING] }), "checker", AT));
		expect(f2.state).toBe("active");
		expect(f2.steps[0].fails).toBe(1);
		const e3 = ok(apply(f2, { do: "end", id: "build", result: "r3", commits: ["c3"], answers: [{ disposition: "fixed" }] }, "pilot", AT));
		const held = ok(apply(e3, verdict("build", 3, "fail", { explanation: "still broken", findings: [FINDING] }), "checker", AT));
		expect(held.state).toBe("held");
		expect(held.steps[0].fails).toBe(2);
		expect(held.hold).toEqual({ reason: "failed", step: "build", text: "failed checks included a failing command, a P0/P1 finding, or no findings", since: AT });
	});

	test("re-ending a step before its first verdict still treats the first verdicted check as a first review", () => {
		const c2 = ok(apply(buildChecking(), end("build", "again", ["c2"]), "pilot", AT));
		const v2 = ok(apply(c2, verdict("build", 2, "fail", { explanation: "nit", findings: [{ priority: "P2", title: "style", evidence: "a:1" }] }), "checker", AT));
		expect(v2.steps[0].state).toBe("open");
		expect(v2.steps[0].fails).toBe(0);
		expect(v2.steps[0].checks[1].verdict).toBe("fail");
	});

	test("declinedFindings includes each declined finding's step, check number, priority, title, and reason", () => {
		const p1 = ok(
			apply(
				buildChecking(),
				verdict("build", 1, "fail", {
					explanation: "issues",
					findings: [
						{ priority: "P1", title: "edge crash", evidence: "a:1" },
						{ priority: "P2", title: "style", evidence: "a:2" },
						{ priority: "P3", title: "nit", evidence: "a:3" },
					],
				}),
				"checker",
				AT,
			),
		);
		const p2 = ok(
			apply(
				p1,
				{
					do: "end",
					id: "build",
					result: "answered",
					commits: ["c2"],
					answers: [
						{ disposition: "declined", reason: "handled upstream" },
						{ disposition: "fixed" },
						{ disposition: "declined", reason: "out of scope" },
					],
				},
				"pilot",
				AT,
			),
		);
		expect(declinedFindings(p2)).toEqual(["- build#1 P1 edge crash — handled upstream", "- build#1 P3 nit — out of scope"]);
	});

	test("answers on a first open check while checking are refused, and a later fail with no findings holds", () => {
		expect(apply(buildChecking(), { do: "end", id: "build", result: "r1b", commits: ["c1b"], answers: [{ disposition: "fixed" }] }, "pilot", AT)).toEqual({
			why: "answers are only given after a failed check with findings",
		});
		const f1 = ok(apply(buildChecking(), verdict("build", 1, "fail", { explanation: "bug", findings: [FINDING] }), "checker", AT));
		const e2 = ok(apply(f1, { do: "end", id: "build", result: "r2", commits: ["c2"], answers: [{ disposition: "fixed" }] }, "pilot", AT));
		const held = ok(apply(e2, verdict("build", 2, "fail", { explanation: "no findings", findings: [] }), "checker", AT));
		expect(held.state).toBe("held");
		expect(held.steps[0].fails).toBe(2);
		expect(held.hold).toEqual({ reason: "failed", step: "build", text: "failed checks included a failing command, a P0/P1 finding, or no findings", since: AT });
	});
});
