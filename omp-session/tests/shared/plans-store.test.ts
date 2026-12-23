import { describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { serverPlans } from "../../shared/server/plans.ts";

const PLAN = {
	id: 9,
	flight_id: "fl_00000000000000a1",
	callsign: "flight-a",
	state: "active",
	base: "main",
	filed: 1000,
	holds: 0,
	objectives: ["Ship checks"],
	tickets: [12],
	steps: [
		{
			id: "build",
			kind: "build",
			state: "open",
			goal: "Build it",
			criteria: ["passes"],
			items: [
				{
					id: "S1",
					kind: "suggestion",
					title: "Extract helper",
					evidence: "src/a.ts:10",
					state: "open",
					history: [{ at: 1000, by: "checker", event: "raised", look: 1 }],
				},
			],
		},
	],
	log: [],
};

describe("serverPlans flight-keyed store", () => {
	test("maps flight-keyed plan operations, items, and verbatim scrubbed 400/404/409 refusals", async () => {
		let endStatus = 200;
		let answerStatus = 200;
		let answerBody: unknown = PLAN;
		let capturedAnswerBody: unknown;
		let endBody: unknown = {
			plan: PLAN,
			outcome: "await_pilot_answers",
			summary: "One suggestion.",
			blocking: [],
			suggestions: [{ id: "S1", title: "Extract helper" }],
			size_notice: "build patch is 450 lines",
		};
		let fileStatus = 200;
		let fileBody: unknown = PLAN;
		let stepStatus = 200;
		let stepBody: unknown = PLAN.steps[0];
		const client = createClient({
			baseUrl: "http://127.0.0.1:7420",
			token: "tok",
			fetch: async (input, init) => {
				const url = new URL(String(input));
				if (url.pathname === "/api/v1/plans/flight") {
					return new Response(JSON.stringify(fileBody), { status: fileStatus, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/by-flight/fl_00000000000000a1" || url.pathname === "/api/v1/plans/9") {
					return new Response(JSON.stringify(PLAN), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/9/steps/build") {
					return new Response(JSON.stringify(stepBody), { status: stepStatus, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/9/steps/build/start") {
					return new Response(JSON.stringify({ plan: PLAN, prompt: "Start build prompt" }), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/9/steps/build/answers") {
					capturedAnswerBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
					return new Response(JSON.stringify(answerBody), { status: answerStatus, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/9/steps/build/end") {
					return new Response(JSON.stringify(endBody), { status: endStatus, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/9/act" && init?.method === "POST") {
					return new Response(JSON.stringify(PLAN), { status: 200, headers: { "content-type": "application/json" } });
				}
				return new Response(JSON.stringify({ error: "not_found", message: "missing" }), { status: 404, headers: { "content-type": "application/json" } });
			},
		});

		const plans = serverPlans(client);
		const found = await plans.planByFlight("sp", "fl_00000000000000a1");
		expect(found?.flightId).toBe("fl_00000000000000a1");
		expect(found?.callsign).toBe("flight-a");
		expect((await plans.planById("sp", 9))?.id).toBe(9);
		expect(await plans.planById("sp", 999)).toBeUndefined();
		expect(found?.steps[0].items).toEqual([
			{
				id: "S1",
				kind: "suggestion",
				title: "Extract helper",
				evidence: "src/a.ts:10",
				state: "open",
				history: [{ at: 1000, by: "checker", event: "raised", look: 1 }],
			},
		]);

		const started = await plans.planStartStep("sp", "fl_00000000000000a1", "build", "local://s.md");
		expect("prompt" in started && started.prompt).toBe("Start build prompt");

		const answered = await plans.planAnswerItems("sp", "fl_00000000000000a1", "build", [
			{ item: "S1", disposition: "actioned", places: ["src/a.ts:10"] },
		]);
		expect("plan" in answered && answered.plan.id).toBe(9);
		expect(capturedAnswerBody).toEqual({
			answers: [{ item: "S1", disposition: "actioned", places: ["src/a.ts:10"] }],
		});

		const ended = await plans.planEndStep("sp", "fl_00000000000000a1", "build", "Done.");
		expect(ended).toMatchObject({
			outcome: "await_pilot_answers",
			suggestions: [{ id: "S1", title: "Extract helper" }],
			sizeNotice: "build patch is 450 lines",
		});

		const step = await plans.planStep("sp", "fl_00000000000000a1", "build");
		expect("step" in step && step.planId === 9 && step.step.items?.[0]?.evidence).toBe("src/a.ts:10");

		const stepById = await plans.planStepById("sp", 9, "build");
		expect("step" in stepById && stepById.step.items?.[0]?.evidence).toBe("src/a.ts:10");
		const acted = await plans.planActFlight("sp", "fl_00000000000000a1", { do: "drop", id: "build", reason: "done" }, "pilot");
		expect("plan" in acted && acted.plan.id).toBe(9);

		// Verbatim scrubbed 400/404/409 refusals.
		endStatus = 400;
		endBody = { error: "invalid", message: "item S1 has no answer\u001b[31m" };
		expect(await plans.planEndStep("sp", "fl_00000000000000a1", "build", "Done.")).toEqual({ why: "item S1 has no answer\ufffd[31m" });
		answerStatus = 400;
		answerBody = { error: "bad_request", message: "item S1 requires places\u001b[31m" };
		expect(await plans.planAnswerItems("sp", "fl_00000000000000a1", "build", [{ item: "S1", disposition: "actioned" }])).toEqual({
			why: "item S1 requires places\ufffd[31m",
		});

		fileStatus = 409;
		fileBody = { error: "conflict", message: "flight already has an open plan" };
		expect(
			await plans.planFileFlight("sp", "fl_00000000000000a1", {
				objectives: ["Ship"],
				tickets: [],
				base: "main",
				steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
			}),
		).toEqual({ why: "flight already has an open plan" });

		stepStatus = 404;
		stepBody = { error: "not_found", message: "step build not found" };
		expect(await plans.planStep("sp", "fl_00000000000000a1", "build")).toEqual({ why: "step build not found" });
		expect(await plans.planStepById("sp", 9, "build")).toEqual({ why: "step build not found" });
	});
});
