import { describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { serverPlans } from "../../shared/server/plans.ts";

const PLAN = {
	id: 9,
	omp_session_id: "sess-1",
	flight_id: "sparrow-82",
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
			fails: 0,
			holds_at: 2,
			checks: [],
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
		let itemStatus = 200;
		let itemBody: unknown = PLAN.steps[0].items[0];

		const client = createClient({
			baseUrl: "http://127.0.0.1:7420",
			token: "tok",
			fetch: async (input, init) => {
				const url = new URL(String(input));
				if (url.pathname === "/api/v1/plans/flight") {
					return new Response(JSON.stringify(fileBody), { status: fileStatus, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/by-flight/sparrow-82") {
					return new Response(JSON.stringify(PLAN), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/9/steps/build/start") {
					return new Response(JSON.stringify({ plan: PLAN, prompt: "Start build prompt" }), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/9/steps/build/end") {
					return new Response(JSON.stringify(endBody), { status: endStatus, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/9/steps/build/items/S1") {
					return new Response(JSON.stringify(itemBody), { status: itemStatus, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/9/act" && init?.method === "POST") {
					return new Response(JSON.stringify(PLAN), { status: 200, headers: { "content-type": "application/json" } });
				}
				return new Response(JSON.stringify({ code: "not_found", message: "missing" }), { status: 404, headers: { "content-type": "application/json" } });
			},
		});

		const plans = serverPlans(client);
		const found = await plans.planByFlight("sp", "sparrow-82");
		expect(found?.flightId).toBe("sparrow-82");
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

		const started = await plans.planStartStep("sp", "sparrow-82", "build", "local://s.md");
		expect("prompt" in started && started.prompt).toBe("Start build prompt");

		const ended = await plans.planEndStep("sp", "sparrow-82", "build", "Done.");
		expect(ended).toMatchObject({
			outcome: "await_pilot_answers",
			suggestions: [{ id: "S1", title: "Extract helper" }],
			sizeNotice: "build patch is 450 lines",
		});

		const item = await plans.planItem("sp", "sparrow-82", "build", "S1");
		expect("item" in item && item.item.evidence).toBe("src/a.ts:10");

		const acted = await plans.planActFlight("sp", "sparrow-82", { do: "drop", id: "build", reason: "done" }, "pilot");
		expect("plan" in acted && acted.plan.id).toBe(9);

		// Verbatim scrubbed 400/404/409 refusals.
		endStatus = 400;
		endBody = { code: "invalid", message: "item S1 has no answer\u001b[31m" };
		expect(await plans.planEndStep("sp", "sparrow-82", "build", "Done.")).toEqual({ why: "item S1 has no answer\ufffd[31m" });

		fileStatus = 409;
		fileBody = { code: "conflict", message: "flight already has an open plan" };
		expect(
			await plans.planFileFlight("sp", "sparrow-82", {
				objectives: ["Ship"],
				tickets: [],
				base: "main",
				steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
			}),
		).toEqual({ why: "flight already has an open plan" });

		itemStatus = 404;
		itemBody = { code: "not_found", message: "item S1 not found" };
		expect(await plans.planItem("sp", "sparrow-82", "build", "S1")).toEqual({ why: "item S1 not found" });
	});
});
