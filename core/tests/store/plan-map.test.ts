import { describe, expect, test } from "bun:test";
import { createClient, type Plan as ServerPlan } from "../../../client/index.ts";
import { actOnFlightPlan, fromItemAnswer, fromPlanAct, toEndStepResult, toPlan, toPlanItem } from "../../store/plan-map.ts";

function sampleServerPlan(overrides: Partial<ServerPlan> = {}): ServerPlan {
	return {
		id: 7,
		flight_id: "fl_00000000000000a1",
		callsign: "flight-a",
		state: "active",
		base: "main",
		filed: 1_000,
		closed: null,
		ended: null,
		hold: null,
		holds: 0,
		objectives: ["Ship checks"],
		tickets: [12],
		steps: [
			{
				id: "build",
				kind: "build",
				state: "held",
				goal: "Build it",
				criteria: ["tests pass"],
				spec: null,
				result: null,
				dropped: null,
				started: 1_100,
				finished: null,
				looks: 2,
				estimate_lines: 180,
				items: [
					{
						id: "B1",
						kind: "blocking",
						title: "Missing guard",
						evidence: "src/a.ts:10",
						state: "declined",
						duplicate_of: null,
						history: [
							{ at: 1_200, by: "checker", event: "raised", look: 1, places: [], text: null },
							{ at: 1_250, by: "pilot", event: "fixed", look: 1, places: ["src/a.ts:10-20"], text: null },
							{ at: 1_300, by: "pilot", event: "declined", look: null, text: "intentional" },
						],
					},
					{
						id: "B2",
						kind: "blocking",
						title: "Same guard",
						evidence: "src/a.ts:20",
						state: "duplicate",
						duplicate_of: "B1",
						history: [],
					},
				],
				check_state: {
					look: 2,
					attempt: 1,
					whole_change: true,
					started_at: 1_250,
					terminal: "t9",
					result_file: "/tmp/out.json",
					patch_id: "pid-1",
				},
				patch: {
					patch_id: "pid-1",
					added: 30,
					deleted: 5,
					file: "/tmp/p.patch",
				},
			},
		],
		log: [{ seq: 1, at: 1_000, who: "pilot", what: "filed", step: null, text: "Ship checks" }],
		...overrides,
	};
}

describe("core/store/plan-map", () => {
	test("toPlan and toPlanItem map flight_id, callsign, items, history null omission, checkState, patch, estimateLines, and looks", () => {
		const mapped = toPlan(sampleServerPlan());
		expect(mapped.flightId).toBe("fl_00000000000000a1");
		expect(mapped.callsign).toBe("flight-a");
		const step = mapped.steps[0]!;
		expect(step.looks).toBe(2);
		expect(step.estimateLines).toBe(180);
		expect(step.checkState).toEqual({
			look: 2,
			attempt: 1,
			wholeChange: true,
			startedAt: 1_250,
			terminal: "t9",
			resultFile: "/tmp/out.json",
			patchId: "pid-1",
		});
		expect(step.patch).toEqual({ patchId: "pid-1", added: 30, deleted: 5, file: "/tmp/p.patch" });
		expect(step.items).toEqual([
			{
				id: "B1",
				kind: "blocking",
				title: "Missing guard",
				evidence: "src/a.ts:10",
				state: "declined",
				history: [
					{ at: 1_200, by: "checker", event: "raised", look: 1 },
					{ at: 1_250, by: "pilot", event: "fixed", look: 1, places: ["src/a.ts:10-20"] },
					{ at: 1_300, by: "pilot", event: "declined", text: "intentional" },
				],
			},
			{
				id: "B2",
				kind: "blocking",
				title: "Same guard",
				evidence: "src/a.ts:20",
				state: "duplicate",
				duplicateOf: "B1",
				history: [],
			},
		]);
		expect(toPlanItem(sampleServerPlan().steps[0]!.items![0]!)).toEqual(step.items![0]!);
	});

	test("fromItemAnswer and toEndStepResult map optional snake_case fields cleanly", () => {
		expect(fromItemAnswer({ item: "B1", disposition: "fixed", places: ["src/a.ts:10-20"] })).toEqual({
			item: "B1",
			disposition: "fixed",
			places: ["src/a.ts:10-20"],
		});
		expect(fromItemAnswer({ item: "B1", disposition: "declined", reason: "out of scope" })).toEqual({
			item: "B1",
			disposition: "declined",
			reason: "out of scope",
		});
		expect(fromItemAnswer({ item: "B2", disposition: "duplicate", duplicateOf: "B1" })).toEqual({
			item: "B2",
			disposition: "duplicate",
			duplicate_of: "B1",
		});
		expect(
			toEndStepResult({
				plan: sampleServerPlan(),
				outcome: "held_for_pilot",
				summary: "Fix B1.",
				blocking: [{ id: "B1", title: "Missing guard", evidence: "src/a.ts:10" }],
				suggestions: [{ id: "S1", title: "Trim helper" }],
				size_notice: "patch is 420 lines",
			}),
		).toMatchObject({
			outcome: "held_for_pilot",
			summary: "Fix B1.",
			blocking: [{ id: "B1", title: "Missing guard", evidence: "src/a.ts:10" }],
			suggestions: [{ id: "S1", title: "Trim helper" }],
			sizeNotice: "patch is 420 lines",
		});
	});

	test("fromPlanAct maps every supported Act discriminant", () => {
		expect(fromPlanAct({ do: "add", step: { id: "docs", kind: "research", goal: "Read", criteria: [] }, after: "build", reason: "check" })).toEqual({
			op: "add",
			step: { id: "docs", kind: "research", goal: "Read", criteria: [] },
			after: "build",
			reason: "check",
		});
		expect(fromPlanAct({ do: "move", id: "docs", after: "build", reason: "order" })).toEqual({ op: "move", id: "docs", after: "build", reason: "order" });
		expect(fromPlanAct({ do: "drop", id: "docs", reason: "done" })).toEqual({ op: "drop", id: "docs", reason: "done" });
		expect(fromPlanAct({ do: "criteria", id: "build", criteria: ["a"], reason: "tighten" })).toEqual({ op: "criteria", id: "build", criteria: ["a"], reason: "tighten" });
		expect(fromPlanAct({ do: "objective", objectives: ["Ship"], reason: "scope" })).toEqual({ op: "objective", objectives: ["Ship"], reason: "scope" });
		expect(fromPlanAct({ do: "answer", action: "continue", words: "change approach", holds: 1 })).toEqual({ op: "answer", action: "continue", words: "change approach", holds: 1 });
		expect(fromPlanAct({ do: "stop", reason: "done" })).toEqual({ op: "stop", reason: "done" });
	});

	test("actOnFlightPlan returns refusal when missing, scrubs 400/409 errors, and forwards other errors to onError", async () => {
		let mode: "missing" | "conflict" | "boom" = "missing";
		const client = createClient({
			baseUrl: "http://127.0.0.1:7420",
			token: "tok",
			fetch: async input => {
				const url = new URL(String(input));
				if (url.pathname === "/api/v1/plans/by-flight/fl_00000000000000a1") {
					if (mode === "missing") {
						return new Response(JSON.stringify({ error: "not_found", message: "no plan" }), { status: 404, headers: { "content-type": "application/json" } });
					}
					return new Response(JSON.stringify(sampleServerPlan()), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (mode === "conflict") {
					return new Response(JSON.stringify({ error: "conflict", message: "plan is held\u001b[31m" }), { status: 409, headers: { "content-type": "application/json" } });
				}
				return new Response(JSON.stringify({ error: "internal_error", message: "secret" }), { status: 500, headers: { "content-type": "application/json" } });
			},
		});

		const onError = (error: unknown): never => {
			throw error;
		};
		expect(await actOnFlightPlan(client, "fl_00000000000000a1", "pilot", { do: "drop", id: "build", reason: "x" }, { onError })).toEqual({
			why: "no open flight plan; file one",
		});

		mode = "conflict";
		expect(await actOnFlightPlan(client, "fl_00000000000000a1", "pilot", { do: "drop", id: "build", reason: "x" }, { onError })).toEqual({
			why: "plan is held\ufffd[31m",
		});

		mode = "boom";
		await expect(actOnFlightPlan(client, "fl_00000000000000a1", "pilot", { do: "drop", id: "build", reason: "x" }, { onError })).rejects.toMatchObject({ status: 500 });
	});
});
