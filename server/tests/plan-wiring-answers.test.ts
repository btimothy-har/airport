import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { mintTokenFile } from "../../testing/server.ts";
import {
	api,
	cleanupWiringTests,
	type EndRes,
	type ErrBody,
	type Plan,
	setupFlight,
} from "./plan-wiring-fixture.ts";

afterEach(cleanupWiringTests);

describe("plan step item answers and end", () => {
	async function startCheckedStep(items: Array<{ kind: "blocking" | "suggestion"; title: string; evidence: string }>) {
		const ctx = await setupFlight(({ resultFile, finish }) => {
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "Check report", items }));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		const firstEnd = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "first" });
		expect(firstEnd.status).toBe(200);
		return { ctx, planId };
	}

	test("valid fixed, actioned, and ignored answers store places or reason in history", async () => {
		const { ctx, planId } = await startCheckedStep([
			{ kind: "blocking", title: "Null check", evidence: "line 10" },
			{ kind: "suggestion", title: "Extract helper", evidence: "line 20" },
			{ kind: "suggestion", title: "Rename var", evidence: "line 30" },
		]);

		const res = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, {
			answers: [
				{ item: "B1", disposition: "fixed", places: ["src/a.rs:10-20", "local://design.md"] },
				{ item: "S1", disposition: "actioned", places: ["Makefile:66", "docs/My Plan.md:12"] },
				{ item: "S2", disposition: "ignored", reason: "out of scope for this change" },
			],
		});
		expect(res.status).toBe(200);
		expect(JSON.stringify(res.body)).not.toContain("plan-checks");

		const items = res.body.steps[0]!.items ?? [];
		const b1 = items.find(i => i.id === "B1")!;
		expect(b1.state).toBe("fixed");
		expect(b1.history?.at(-1)).toMatchObject({
			by: "pilot", event: "fixed", places: ["src/a.rs:10-20", "local://design.md"], look: 1,
		});

		const s1 = items.find(i => i.id === "S1")!;
		expect(s1.state).toBe("actioned");
		expect(s1.history?.at(-1)).toMatchObject({
			by: "pilot", event: "actioned", places: ["Makefile:66", "docs/My Plan.md:12"], look: 1,
		});

		const s2 = items.find(i => i.id === "S2")!;
		expect(s2.state).toBe("ignored");
		const s2Entry = s2.history?.at(-1)!;
		expect(s2Entry).toMatchObject({ by: "pilot", event: "ignored", text: "out of scope for this change", look: 1 });
		expect(s2Entry.places).toBeUndefined();
	});

	test("refuses invalid answers with 400 naming the offending item without mutating state", async () => {
		const { ctx, planId } = await startCheckedStep([
			{ kind: "blocking", title: "First blocker", evidence: "e1" },
			{ kind: "blocking", title: "Second blocker", evidence: "e2" },
			{ kind: "suggestion", title: "First suggestion", evidence: "e3" },
			{ kind: "suggestion", title: "Second suggestion", evidence: "e4" },
		]);
		expect((await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, {
			answers: [{ item: "B2", disposition: "fixed", places: ["src/a.rs:1"] }],
		})).status).toBe(200);

		const before = (await api<Plan>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/by-flight/${ctx.flightId}`)).body.steps[0]!.items;
		const tooManyPlaces = Array.from({ length: 51 }, (_, i) => `src/f.rs:${i + 1}`);
		const overLimit = "a".repeat(4001);

		const cases: Array<[string, object[], string]> = [
			["fixed with empty places", [{ item: "B1", disposition: "fixed", places: [] }], "B1"],
			["fixed without places", [{ item: "B1", disposition: "fixed" }], "B1"],
			["actioned with blank place", [{ item: "S1", disposition: "actioned", places: ["   "] }], "S1"],
			["place with line 0", [{ item: "B1", disposition: "fixed", places: ["src/a.rs:0"] }], "B1"],
			["place with reversed range", [{ item: "B1", disposition: "fixed", places: ["src/a.rs:20-10"] }], "B1"],
			["place with non-numeric line", [{ item: "B1", disposition: "fixed", places: ["src/a.rs:abc"] }], "B1"],
			["place with trailing colon", [{ item: "B1", disposition: "fixed", places: ["src/a.rs:10:"] }], "B1"],
			["place with empty path before line", [{ item: "B1", disposition: "fixed", places: [":10"] }], "B1"],
			["place with bare scheme", [{ item: "B1", disposition: "fixed", places: ["local://"] }], "B1"],
			["place with scheme and empty path before line", [{ item: "B1", disposition: "fixed", places: ["local://:10"] }], "B1"],
			["place is dot", [{ item: "B1", disposition: "fixed", places: ["."] }], "B1"],
			["place is slash", [{ item: "B1", disposition: "fixed", places: ["/"] }], "B1"],
			["place with newline", [{ item: "B1", disposition: "fixed", places: ["a\nb"] }], "B1"],
			["more than 50 places", [{ item: "B1", disposition: "fixed", places: tooManyPlaces }], "B1"],
			["place over 4000 chars", [{ item: "B1", disposition: "fixed", places: [overLimit] }], "B1"],
			["declined without reason", [{ item: "B1", disposition: "declined" }], "B1"],
			["declined with blank reason", [{ item: "B1", disposition: "declined", reason: "   " }], "B1"],
			["ignored without reason", [{ item: "S1", disposition: "ignored" }], "S1"],
			["ignored with blank reason", [{ item: "S1", disposition: "ignored", reason: " \t " }], "S1"],
			["ignored with over-limit reason", [{ item: "S1", disposition: "ignored", reason: overLimit }], "S1"],
			["places on ignored", [{ item: "S1", disposition: "ignored", reason: "x", places: ["src/a.rs:1"] }], "S1"],
			["places on declined", [{ item: "B1", disposition: "declined", reason: "x", places: ["src/a.rs:1"] }], "B1"],
			["places on duplicate", [{ item: "B1", disposition: "duplicate", duplicate_of: "B2", places: ["src/a.rs:1"] }], "B1"],
			["reason on duplicate", [{ item: "B1", disposition: "duplicate", duplicate_of: "B2", reason: "same" }], "B1"],
			["duplicate_of on fixed", [{ item: "B1", disposition: "fixed", places: ["src/a.rs:1"], duplicate_of: "B2" }], "B1"],
			["duplicate_of on declined", [{ item: "B1", disposition: "declined", reason: "x", duplicate_of: "B2" }], "B1"],
			["duplicate_of on ignored", [{ item: "S1", disposition: "ignored", reason: "x", duplicate_of: "S2" }], "S1"],
			["actioned on blocking item", [{ item: "B1", disposition: "actioned", places: ["src/a.rs:1"] }], "B1"],
			["fixed on suggestion item", [{ item: "S1", disposition: "fixed", places: ["src/a.rs:1"] }], "S1"],
			["empty answers batch", [], ""],
			["duplicate item in batch", [
				{ item: "B1", disposition: "fixed", places: ["src/a.rs:1"] },
				{ item: "B1", disposition: "declined", reason: "dup" },
			], "B1"],
			["unknown item", [{ item: "B9", disposition: "fixed", places: ["src/a.rs:1"] }], "B9"],
			["already closed item", [{ item: "B2", disposition: "fixed", places: ["src/a.rs:2"] }], "B2"],
		];

		for (const [label, answers, expectedName] of cases) {
			const res = await api<ErrBody>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, { answers });
			expect([label, res.status]).toEqual([label, 400]);
			if (expectedName) expect([label, res.body.message]).toEqual([label, expect.stringContaining(expectedName)]);
		}

		const after = (await api<Plan>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/by-flight/${ctx.flightId}`)).body.steps[0]!.items;
		expect(after).toEqual(before);
	});

	test("supports partial multi-call answers and cross-call duplicate_of while refusing open targets", async () => {
		const { ctx, planId } = await startCheckedStep([
			{ kind: "blocking", title: "Blocker 1", evidence: "e1" },
			{ kind: "blocking", title: "Blocker 2", evidence: "e2" },
			{ kind: "suggestion", title: "Suggestion 1", evidence: "e3" },
			{ kind: "suggestion", title: "Suggestion 2", evidence: "e4" },
		]);

		const badDup = await api<ErrBody>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, {
			answers: [{ item: "S2", disposition: "duplicate", duplicate_of: "S1" }],
		});
		expect(badDup.status).toBe(400);
		expect(badDup.body.message).toContain("S1");

		const call1 = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, {
			answers: [
				{ item: "B1", disposition: "fixed", places: ["a.rs:1"] },
				{ item: "S1", disposition: "actioned", places: ["a.rs:2"] },
			],
		});
		expect(call1.status).toBe(200);

		const call2 = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, {
			answers: [
				{ item: "B2", disposition: "duplicate", duplicate_of: "B1" },
				{ item: "S2", disposition: "duplicate", duplicate_of: "S1" },
			],
		});
		expect(call2.status).toBe(200);
		const items = call2.body.steps[0]!.items ?? [];
		expect(items.find(i => i.id === "B2")).toMatchObject({ state: "duplicate", duplicate_of: "B1" });
		expect(items.find(i => i.id === "S2")).toMatchObject({ state: "duplicate", duplicate_of: "S1" });
		expect(items.find(i => i.id === "B2")!.history?.at(-1)).toMatchObject({ by: "pilot", event: "duplicate", text: "B1", look: 1 });
	});

	test("refuses answers for wrong role, unchecked step, wrong step or plan state, and missing plan or step", async () => {
		const ctx = await setupFlight(({ resultFile, finish }) => {
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [] }));
			finish(0);
		});
		const jayFl = await api<{ id: string }>(ctx.srv, ctx.ctrl, "POST", `/api/v1/towers/${ctx.towerId}/flights`, {
			callsign: "jay-2", title: "jay-2", charter: "work",
			repo: { key: ctx.repo, label: "repo", main: ctx.repo, folder: null },
			effort: "med", terminal: "t2", launched: Date.now(),
			copy: { kind: "full", path: `${ctx.wt}-jay`, branch: "wt/jay-2", base: "main" },
		});
		expect(jayFl.status).toBe(201);
		const otherPilot = (await mintTokenFile(ctx.srv, {
			role: "pilot", tower_id: ctx.towerId, flight_id: jayFl.body.id,
		})).token;
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [
				{ id: "r", kind: "research", goal: "Explore", criteria: [] },
				{ id: "b", kind: "build", goal: "Build", criteria: ["ok"] },
			],
		})).body.id;
		const sample = { answers: [{ item: "B1", disposition: "fixed", places: ["a.rs:1"] }] };

		expect((await api(ctx.srv, ctx.ctrl, "POST", `/api/v1/plans/${planId}/steps/b/answers`, sample)).status).toBe(403);
		expect((await api(ctx.srv, otherPilot, "POST", `/api/v1/plans/${planId}/steps/b/answers`, sample)).status).toBe(403);
		expect((await api(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/99999/steps/b/answers", sample)).status).toBe(404);
		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/nope/answers`, sample)).status).toBe(404);
		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b/answers`, sample)).status).toBe(409);

		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/r/start`, {});
		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/r/answers`, sample)).status).toBe(400);

		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/r/end`, { result: "notes" });
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b/start`, {});
		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "objective", objectives: ["Smaller"], reason: "scope" },
		})).status).toBe(200);
		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b/answers`, sample)).status).toBe(409);
	});

	test("end after suggestions-only answers completes without a second look", async () => {
		const { ctx, planId } = await startCheckedStep([
			{ kind: "suggestion", title: "Consider helper", evidence: "detail" },
		]);
		expect((await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, {
			answers: [{ item: "S1", disposition: "ignored", reason: "not needed" }],
		})).status).toBe(200);

		const ended = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "done" });
		expect(ended.status).toBe(200);
		expect(ended.body.outcome).toBe("completed");
		expect(ended.body.plan.steps[0]!.state).toBe("completed");
		expect(ended.body.plan.steps[0]!.looks).toBe(1);
		expect(ctx.herdr.runs.length).toBe(1);
	});

	test("end refuses while any item is open and holds for controller after a declined blocking item", async () => {
		const { ctx, planId } = await startCheckedStep([
			{ kind: "blocking", title: "Risky branch", evidence: "e1" },
			{ kind: "suggestion", title: "Minor rename", evidence: "e2" },
		]);
		expect((await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, {
			answers: [{ item: "B1", disposition: "declined", reason: "required by spec" }],
		})).status).toBe(200);

		const refused = await api<ErrBody>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "done" });
		expect(refused.status).toBe(400);
		expect(refused.body.message).toContain("S1");
		expect((await api<Plan>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/by-flight/${ctx.flightId}`)).body.state).toBe("active");

		expect((await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, {
			answers: [{ item: "S1", disposition: "ignored", reason: "clear as is" }],
		})).status).toBe(200);

		const held = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "done" });
		expect(held.status).toBe(200);
		expect(held.body.outcome).toBe("held_for_controller");
		expect(held.body.plan.state).toBe("held");
		expect(held.body.plan.hold).toMatchObject({ reason: "declined", step: "build" });

		for (const field of ["answers", "item_answers"]) {
			const badEnd = await api<{ error: string; message: string }>(
				ctx.srv,
				ctx.pilot,
				"POST",
				`/api/v1/plans/${planId}/steps/build/end`,
				{ result: "done", [field]: [] },
			);
			expect(badEnd.status).toBe(400);
			expect(badEnd.body.message).toContain("answer");
		}
	});
});
