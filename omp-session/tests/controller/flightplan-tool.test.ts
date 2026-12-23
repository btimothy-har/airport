/**
 * The controller's `flightplan` tool.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createClient } from "../../../client/index.ts";
import { gitSandbox } from "../../../testing/world.ts";
import { CONTROLLER_ENV, OPAQUE_ZOD, boot, refused, closeRigs } from "../../../testing/extension-rig.ts";
import { flightplanTool } from "../../flight/tool.ts";
import { serverPlans } from "../../shared/server/plans.ts";
gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("flightplan: the controller's tool", () => {
	test("status and step read by plan id and return byte-identical text to the pilot tool", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const realFetch = globalThis.fetch;
		const realNow = Date.now;
		const seen: string[] = [];
		const planBody = {
			id: 9,
			omp_session_id: "omp-plan-1",
			flight_id: "a",
			state: "held",
			base: "main",
			filed: 1_000,
			closed: null,
			ended: null,
			hold: { reason: "declined", step: "build", text: "B1: intentional", value: null, since: 1_500 },
			holds: 1,
			objectives: ["Ship parser"],
			tickets: [12],
			steps: [
				{
					id: "design",
					kind: "design",
					state: "completed",
					goal: "Design parser",
					criteria: ["clear"],
					spec: null,
					result: "designed",
					dropped: null,
					started: 1_000,
					finished: 1_100,
					looks: 1,
					items: [
						{
							id: "S1",
							kind: "suggestion",
							title: "Tidy note",
							evidence: "secret-design-evidence",
							state: "ignored",
							history: [
								{ at: 1_050, by: "checker", event: "raised", look: 1, text: null },
								{ at: 1_080, by: "pilot", event: "ignored", look: 1, text: "later" },
							],
						},
					],
				},
				{
					id: "build",
					kind: "build",
					state: "held",
					goal: "Implement parser",
					criteria: ["handles tabs"],
					spec: null,
					result: "built it",
					dropped: null,
					started: 1_100,
					finished: null,
					looks: 1,
					items: [
						{
							id: "B1",
							kind: "blocking",
							title: "missing guard",
							evidence: "src/parser.ts:12",
							state: "declined",
							history: [
								{ at: 1_200, by: "checker", event: "raised", look: 1, text: null },
								{ at: 1_500, by: "pilot", event: "declined", look: null, text: "intentional" },
							],
						},
						{
							id: "S2",
							kind: "suggestion",
							title: "rename var",
							evidence: "secret-build-suggestion",
							state: "ignored",
							history: [{ at: 1_400, by: "pilot", event: "ignored", look: 1, text: "fine as is" }],
						},
					],
				},
			],
			log: [],
		};
		const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/api/v1/plans/999")) {
				seen.push(url);
				return new Response(JSON.stringify({ error: "not_found", message: "no plan" }), { status: 404, headers: { "content-type": "application/json" } });
			}
			if (url.endsWith("/api/v1/plans/9") || url.endsWith("/api/v1/plans/by-flight/a")) {
				seen.push(url);
				return new Response(JSON.stringify(planBody), { status: 200, headers: { "content-type": "application/json" } });
			}
			if (url.endsWith("/api/v1/plans/9/steps/build")) {
				seen.push(url);
				return new Response(JSON.stringify(planBody.steps[1]), { status: 200, headers: { "content-type": "application/json" } });
			}
			if (url.endsWith("/api/v1/plans/9/steps/missing")) {
				seen.push(url);
				return new Response(JSON.stringify({ error: "not_found", message: "step missing not found" }), { status: 404, headers: { "content-type": "application/json" } });
			}
			return realFetch(input, init);
		}) as typeof fetch;
		globalThis.fetch = mockFetch;
		Date.now = () => 5_000;
		try {
			expect(await controller.run("flightplan", { op: "status", plan: 999 })).toEqual(refused("plan 999 not found"));
			expect(seen.at(-1)).toEndWith("/api/v1/plans/999");

			const ctrlStatus = await controller.run("flightplan", { op: "status", plan: 9 });
			expect(ctrlStatus.isError).toBeUndefined();
			expect(ctrlStatus.text).toContain("Flight plan 9 (held) · flight a");
			expect(ctrlStatus.text).toContain('hold 1 (4s): step build has a declined blocking item: "B1: intentional"');
			expect(ctrlStatus.text).toContain("| src/parser.ts:12");
			expect(ctrlStatus.text).toContain('- declined by pilot: "intentional"');
			expect(ctrlStatus.text).not.toContain("secret-design-evidence");
			expect(ctrlStatus.text).not.toContain("secret-build-suggestion");

			const ctrlStep = await controller.run("flightplan", { op: "step", plan: 9, id: "build" });
			expect(ctrlStep.isError).toBeUndefined();
			expect(ctrlStep.text).toContain("Flight plan 9 · step build (held)");
			expect(ctrlStep.text).toContain("| secret-build-suggestion");
			expect(await controller.run("flightplan", { op: "step", plan: 9, id: "missing" })).toEqual(refused("step missing not found"));

			// Byte-identical parity with the pilot tool at the same timestamp.
			const store = serverPlans(createClient({ baseUrl: "http://127.0.0.1:7420", token: "tok", fetch: mockFetch }));
			let pilotExecute!: (id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: ExtensionContext) => Promise<{ content: Array<{ text?: string }> }>;
			const pi = { zod: OPAQUE_ZOD, registerTool: (def: { execute: typeof pilotExecute }) => { pilotExecute = def.execute; } } as unknown as ExtensionAPI;
			flightplanTool(pi, {
				flightId: "a",
				now: () => Date.now(),
				send: () => {},
				plans: () => ({
					current: fid => store.planByFlight("", fid),
					file: (fid, input) => store.planFileFlight("", fid, input),
					start: (fid, stepId, spec) => store.planStartStep("", fid, stepId, spec),
					answer: (fid, stepId, answers) => store.planAnswerItems("", fid, stepId, answers),
					end: (fid, stepId, result, signal) => store.planEndStep("", fid, stepId, result, signal),
					step: (fid, stepId) => store.planStep("", fid, stepId),
					act: (fid, change, who) => store.planActFlight("", fid, change, who),
				}),
			});
			const pilotCtx = { cwd: "/tmp", agent: { kind: "main" } } as unknown as ExtensionContext;
			const pilotStatus = (await pilotExecute("t", { op: "status" }, undefined, undefined, pilotCtx)).content[0]?.text ?? "";
			expect(ctrlStatus.text).toContain("approve:");
			expect(pilotStatus).toContain("Stop all work and wait for the controller's answer");
			expect(pilotStatus).not.toContain("approve:");
			expect(pilotStatus.replace("Stop all work and wait for the controller's answer; a person at this terminal can lift it with /flightplan resume.", "approve: the decline stands and the item is closed; refuse (with words): the pilot must fix it.")).toBe(ctrlStatus.text);
			expect((await pilotExecute("t", { op: "step", id: "build" }, undefined, undefined, pilotCtx)).content[0]?.text).toBe(ctrlStep.text);
		} finally {
			globalThis.fetch = realFetch;
			Date.now = realNow;
		}
	});

	test("continue, approve, and refuse post to the plan-id answer route, preserve refusals, and honour abort", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const realFetch = globalThis.fetch;
		const seen: { url: string; method?: string; body?: string }[] = [];
		let next: () => Response = () => new Response(JSON.stringify({ plan: {}, delivered: true, text: "answered" }), { status: 200, headers: { "content-type": "application/json" } });
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith(`/api/v1/machine/towers/${controller.space}/plans/9/answer`)) {
				seen.push({ url, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
				return next();
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			const asked: [object, object][] = [
				[{ op: "continue", plan: 9, hold: 2, words: "  cover $(tabs) \"too\"\n" }, { action: "continue", hold: 2, words: "  cover $(tabs) \"too\"\n" }],
				[{ op: "approve", plan: 9, hold: 1 }, { action: "approve", hold: 1 }],
				[{ op: "approve", plan: 9, hold: 1, words: "fine" }, { action: "approve", hold: 1, words: "fine" }],
				[{ op: "refuse", plan: 9, hold: 1, words: "out of scope" }, { action: "refuse", hold: 1, words: "out of scope" }],
			];
			for (const [params] of asked) expect(await controller.run("flightplan", params)).toEqual({ text: "answered" });
			expect(seen).toEqual(
				asked.map(([, body]) => ({
					url: `${controller.server!.running.url}/api/v1/machine/towers/${controller.space}/plans/9/answer`,
					method: "POST",
					body: JSON.stringify(body),
				})),
			);
			next = () => new Response(JSON.stringify({ error: "conflict", message: "refused: the hold changed" }), { status: 409, headers: { "content-type": "application/json" } });
			expect(await controller.run("flightplan", { op: "continue", plan: 9, hold: 1, words: "go" })).toEqual(refused("refused: the hold changed"));

			const tool = controller.tools.find(found => found.name === "flightplan")!;
			const stopped = await tool.execute("call", { op: "approve", plan: 9, hold: 1 }, AbortSignal.abort(), undefined, controller.ctx());
			expect(stopped.isError).toBe(true);
			expect(stopped.content[0].text).toBe("the plan answer was aborted: check flightplan status before answering again");
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("an answer or read without what it needs is refused before any request runs, and so is a call in a subagent", async () => {
		const controller = await boot(CONTROLLER_ENV);
		for (const [params, text] of [
			[{ op: "status" }, "status needs plan"],
			[{ op: "step", plan: 9 }, "step needs plan, id"],
			[{ op: "continue", plan: 9, words: "go" }, "continue needs plan, hold, words"],
			[{ op: "continue", plan: 9, hold: 1 }, "continue needs plan, hold, words"],
			[{ op: "continue", plan: 9, hold: 1, words: "" }, "continue needs plan, hold, words"],
			[{ op: "approve", plan: 9 }, "approve needs plan, hold"],
			[{ op: "refuse", plan: 9, hold: 1 }, "refuse needs plan, hold, words"],
		] as [object, string][]) expect(await controller.run("flightplan", params)).toEqual(refused(text));
		expect(await controller.run("flightplan", { op: "status", plan: 9 }, controller.ctx({ agent: { kind: "sub" } }))).toEqual(refused("Only the controller answers flight plans."));
	});

	test("controller flightplan schema drops show, flight, and holds and shortens description", async () => {
		const tool = (await boot(CONTROLLER_ENV)).tools.find(t => t.name === "flightplan")!;
		const ops = tool.parameters?.shape?.op?.values ?? [];
		const keys = Object.keys(tool.parameters?.shape ?? {});
		expect(ops).toEqual(["status", "step", "continue", "approve", "refuse"]);
		expect(ops).not.toContain("show");
		expect(keys).toEqual(["op", "plan", "id", "hold", "words"]);
		expect(keys).not.toContain("flight");
		expect(keys).not.toContain("holds");
		expect(["status", "step", "continue", "approve", "refuse"].filter(op => tool.description.includes(`\n- \`${op}\``))).toEqual(["status", "step", "continue", "approve", "refuse"]);
		expect(tool.description.length).toBeLessThan(2_841);
	});
});
