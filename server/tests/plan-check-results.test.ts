import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { startHerdrStandIn } from "../../testing/herdr-standin.ts";
import { type RunningServer, startServer } from "../../testing/server.ts";
import {
	api,
	type CheckerAction,
	cleanupWiringTests,
	type Deliveries,
	type EndRes,
	type Inbox,
	mutatePlanDoc,
	type Plan,
	setupFlight,
	waitPendingDelivery,
} from "./plan-wiring-fixture.ts";

afterEach(cleanupWiringTests);

type FlightCtx = { srv: RunningServer; pilot: string; ctrl: string; towerId: string; flightId: string };
type CheckState = Record<string, unknown>;

const PASS = { summary: "All clear", items: [] };
const reportOf = (report: object): CheckerAction => ({ resultFile, finish }) => {
	fs.writeFileSync(resultFile, JSON.stringify(report));
	finish(0);
};

async function startBuild(ctx: FlightCtx, step: object = {}): Promise<number> {
	const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
		flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
		steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"], ...step }],
	})).body.id;
	await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
	return planId;
}

const answerBuild = (ctx: FlightCtx, planId: number, answers: object[]) =>
	api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, { answers });

const endBuild = (ctx: FlightCtx, planId: number) =>
	api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "built" });

const sizeNotices = async (ctx: FlightCtx) =>
	(await api<Inbox>(ctx.srv, ctx.ctrl, "GET", `/api/v1/towers/${ctx.towerId}/inbox`)).body.messages;

function expectProgramSizeNotice(msgs: Inbox["messages"], towerId: string, ctrlAgentId: string) {
	expect(msgs).toHaveLength(1);
	expect(msgs[0]).toMatchObject({
		tower_id: towerId,
		sender_kind: "program",
		recipient_agent_id: ctrlAgentId,
	});
	expect("sender" in msgs[0]!).toBe(false);
	expect(msgs[0]!.text.startsWith("Flight owl-1: ")).toBe(true);
}

const checkState = (doc: Record<string, unknown>): CheckState => (doc.steps as Array<{ check_state: CheckState }>)[0]!.check_state;

async function waitCheckerRecorded(home: string, planId: number) {
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		const db = new Database(path.join(home, "airport.db"), { readonly: true });
		try {
			const row = db.query("SELECT check_state_json FROM steps WHERE plan_id = ? AND id = 'build'").get(planId) as { check_state_json: string | null } | null;
			const cs = row?.check_state_json ? JSON.parse(row.check_state_json) as CheckState : null;
			if (typeof cs?.result_file === "string" && cs.result_file.length > 0) return;
		} finally {
			db.close();
		}
		await Bun.sleep(15); // polling live airport-server until record_check_started persists
	}
	throw new Error("checker start was not recorded in time");
}

describe("results of program-run checks", () => {
	test.each([
		["Herdr is back", false],
		["Herdr stays unreachable", true],
	])("a checker that finished while the server was stopped past the time limit has its report applied: %s", async (_case, herdrGone) => {
		let finishChecker!: () => void;
		const ctx = await setupFlight(run => { finishChecker = () => void reportOf(PASS)(run); }, {
			timeoutMs: 60_000,
			extraEnv: { AIRPORT_START_UNCERTAIN_GRACE_MS: "200" },
		});
		const planId = await startBuild(ctx);
		const cut = endBuild(ctx, planId).catch(() => null); // the wait breaks when the server stops
		await waitCheckerRecorded(ctx.home, planId);
		await ctx.srv.stop();
		await cut;

		finishChecker();
		mutatePlanDoc(ctx.home, planId, doc => { checkState(doc).started_at = Date.now() - 120_000; });
		if (herdrGone) await ctx.herdr.standIn.close();
		const srv = await startServer(ctx.home, ctx.env);

		const late = await waitPendingDelivery(srv, ctx.pilot, ctx.pilotAgentId, "plan_check");
		expect(late.payload).toMatchObject({ outcome: "completed", summary: "All clear" });
		expect(ctx.herdr.runs.length).toBe(1);
		// Without Herdr nobody knows whether the checker has ended: its folder stays.
		if (herdrGone) {
			await Bun.sleep(50); // the folder is put aside right after the message is stored
			expect(fs.readdirSync(path.join(ctx.home, "plan-checks"))).toEqual([expect.stringContaining("-left-")]);
		}
	});

	test("a check that got no checker before the server stopped past the time limit gets one after the restart", async () => {
		let refuse = 999;
		const { promise: refused, resolve: onFailRun } = Promise.withResolvers<void>();
		const ctx = await setupFlight(reportOf(PASS), { timeoutMs: 60_000, herdrOpts: { failRunRemaining: () => refuse, onFailRun } });
		const planId = await startBuild(ctx);
		const cut = endBuild(ctx, planId).catch(() => null); // the wait breaks when the server stops
		await refused;
		await ctx.srv.stop();
		await cut;

		refuse = 0;
		mutatePlanDoc(ctx.home, planId, doc => { checkState(doc).started_at = Date.now() - 120_000; });
		const srv = await startServer(ctx.home, ctx.env);

		expect((await waitPendingDelivery(srv, ctx.pilot, ctx.pilotAgentId, "plan_check")).payload).toMatchObject({ outcome: "completed" });
	});

	test("a report written by a checker that still runs at the time limit is applied", async () => {
		const ctx = await setupFlight(({ resultFile }) => fs.writeFileSync(resultFile, JSON.stringify(PASS)), { timeoutMs: 1000 });

		const ended = await endBuild(ctx, await startBuild(ctx));

		expect(ended.body).toMatchObject({ outcome: "completed", summary: "All clear" });
		expect(ctx.herdr.runs.length).toBe(1);
	});

	test("a checker that could not be ended at the time limit before the server stopped is taken up by the next start", async () => {
		let refusing = true;
		let finishChecker!: () => void;
		const { promise: refused, resolve: onRefusedEnd } = Promise.withResolvers<void>();
		const ctx = await setupFlight(run => { finishChecker = () => void reportOf(PASS)(run); }, {
			timeoutMs: 60_000,
			herdrOpts: { refuseEnd: () => refusing, onRefusedEnd },
		});
		const planId = await startBuild(ctx);
		const cut = endBuild(ctx, planId).catch(() => null); // the wait breaks when the server stops
		await waitCheckerRecorded(ctx.home, planId);
		await ctx.srv.stop();
		await cut;

		mutatePlanDoc(ctx.home, planId, doc => { checkState(doc).started_at = Date.now() - 120_000; });
		const expiring = await startServer(ctx.home, ctx.env);
		await refused;
		await expiring.stop();

		expect(fs.existsSync(ctx.herdr.runs[0]!.resultFile.replace("result.json", "prompt.txt"))).toBe(true);
		refusing = false;
		finishChecker();
		const srv = await startServer(ctx.home, ctx.env);

		const late = await waitPendingDelivery(srv, ctx.pilot, ctx.pilotAgentId, "plan_check");
		expect(late.payload).toMatchObject({ outcome: "completed", summary: "All clear" });
		expect(ctx.herdr.runs.length).toBe(1);
	});

	test("Herdr calls that fail for a moment at the time limit leave the check its second try", async () => {
		let ran = 0;
		const ctx = await setupFlight(run => {
			if (run.runIndex === 1) ran = Date.now();
			else return reportOf(PASS)(run);
		}, {
			timeoutMs: 1000,
			herdrOpts: { failGetRemaining: () => (Date.now() - ran > 300 && Date.now() - ran < 1500 ? 1 : 0) },
		});

		const ended = await endBuild(ctx, await startBuild(ctx));

		expect(ended.body.outcome).toBe("completed");
		expect(ended.body.summary).toContain("try 1: checker did not report within the time limit");
		expect(ctx.herdr.runs.length).toBe(2);
	});

	test("a check whose Herdr stays away past the time limit holds the plan and says so", async () => {
		const ctx = await setupFlight(() => {}, { timeoutMs: 1000, extraEnv: { AIRPORT_START_UNCERTAIN_GRACE_MS: "200" } });
		const end = endBuild(ctx, await startBuild(ctx));
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // polling the live server until its checker runs
		await Bun.sleep(50); // the server records the terminal right after the run

		await ctx.herdr.standIn.close();

		const held = (await end).body;
		expect(held.outcome).toBe("held_for_controller");
		expect(held.plan.hold?.text).toContain("try 1: checker did not report within the time limit: Herdr unreachable");
	});

	test("a checker whose try was settled without Herdr is ended once Herdr is back", async () => {
		const ctx = await setupFlight(() => {}, { timeoutMs: 1000, extraEnv: { AIRPORT_START_UNCERTAIN_GRACE_MS: "200" } });
		const end = endBuild(ctx, await startBuild(ctx));
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // polling the live server until its checker runs
		await Bun.sleep(50); // the server records the terminal right after the run
		await ctx.herdr.standIn.close();
		expect((await end).body.outcome).toBe("held_for_controller");

		const { address, labels } = ctx.herdr.runs[0]!;
		const removed: unknown[] = [];
		const back = await startHerdrStandIn(ctx.home, [{ address, labels, state: "live" }], (req, reply) => {
			if (req.method === "terminal.rm") {
				removed.push(req.params?.terminal);
				reply({ removed: address });
			} else if (req.method === "terminal.wait") {
				reply({ terminal: address, ended: true, reason: "exit", exit_code: 0, signal: null, status: null, turn: 0 });
			} else reply({ address, state: "finished", labels, argv: [], cwd: ctx.wt });
		});

		const runs = () => fs.readdirSync(path.join(ctx.home, "plan-checks")).filter(name => !name.endsWith(".patch"));
		while (runs().length > 0) await Bun.sleep(15); // polling the live server's clean-up
		expect(removed).toContain(address);
		await back.close();
	}, 20_000);

	test("a result the waiting end returns is never stored as a message", async () => {
		const ctx = await setupFlight(reportOf(PASS));
		const ended = await endBuild(ctx, await startBuild(ctx));

		expect(ended.body.outcome).toBe("completed");
		const all = (await api<Deliveries>(ctx.srv, ctx.pilot, "GET", `/api/v1/deliveries?recipient_agent_id=${ctx.pilotAgentId}`)).body.deliveries ?? [];
		expect(all.filter(d => d.kind === "plan_check")).toEqual([]);
	});

	test("a report after files changed during the earlier try names the changed files", async () => {
		const ctx = await setupFlight(run => {
			if (run.runIndex === 1) {
				fs.writeFileSync(path.join(run.wt, "edited.txt"), "by the pilot\n");
				fs.mkdirSync(path.join(run.wt, "made"));
				fs.writeFileSync(path.join(run.wt, "made", "new.txt"), "new\n");
			}
			return reportOf(PASS)(run);
		});
		fs.writeFileSync(path.join(ctx.wt, "edited.txt"), "before\n");

		const ended = await endBuild(ctx, await startBuild(ctx));

		expect(ended.body.outcome).toBe("completed");
		expect(ended.body.summary).toBe("All clear\nNote: try 1: files in the working copy changed during the check: edited.txt, made/new.txt");
	});

	test("the size notice is posted once, on the first end whose change crosses the line", async () => {
		const ctx = await setupFlight(run =>
			reportOf(run.runIndex === 1
				? { summary: "One fault", items: [{ kind: "blocking", title: "Fault", evidence: "seen" }] }
				: { summary: "Still", statuses: [{ id: "B1", status: "still_standing", evidence: "seen" }], new_blocking: [] })(run));
		const planId = await startBuild(ctx, { estimate_lines: 100 });
		const lines = (n: number) => fs.writeFileSync(path.join(ctx.wt, "app.txt"), "line\n".repeat(n));
		const fixed = [{ item: "B1", disposition: "fixed", places: ["app.txt:1"] }];

		lines(10);
		await endBuild(ctx, planId);
		expect(await sizeNotices(ctx)).toEqual([]);
		lines(300);
		expect((await answerBuild(ctx, planId, fixed)).status).toBe(200);
		await endBuild(ctx, planId);
		lines(400);
		expect((await answerBuild(ctx, planId, fixed)).status).toBe(200);
		await endBuild(ctx, planId);

		expectProgramSizeNotice(await sizeNotices(ctx), ctx.towerId, ctx.ctrlAgentId);
	});

	test.each([
		["a declined item", "blocking", { item: "B1", disposition: "declined", reason: "as meant" }, "held_for_controller" as const],
		["the last suggestion answered", "suggestion", { item: "S1", disposition: "actioned", places: ["app.txt:1"] }, "completed" as const],
	])("the size notice is posted on an end that starts no check: %s", async (_case, kind, answer, outcome) => {
		const ctx = await setupFlight(reportOf({ summary: "One item", items: [{ kind, title: "Item", evidence: "seen" }] }));
		const planId = await startBuild(ctx, { estimate_lines: 100 });
		await endBuild(ctx, planId);
		fs.writeFileSync(path.join(ctx.wt, "app.txt"), "line\n".repeat(300));

		expect((await answerBuild(ctx, planId, [answer])).status).toBe(200);
		const ended = await endBuild(ctx, planId);

		expect(ended.body.outcome).toBe(outcome);
		expectProgramSizeNotice(await sizeNotices(ctx), ctx.towerId, ctx.ctrlAgentId);
	});

	test("the size notice is posted when the change crosses the line during the earlier try", async () => {
		const ctx = await setupFlight(run => {
			if (run.runIndex === 1) fs.writeFileSync(path.join(run.wt, "app.txt"), "line\n".repeat(300));
			return reportOf(PASS)(run);
		});

		await endBuild(ctx, await startBuild(ctx, { estimate_lines: 100 }));

		expectProgramSizeNotice(await sizeNotices(ctx), ctx.towerId, ctx.ctrlAgentId);
	});

	test("a check whose files could not be recorded is not started", async () => {
		const ctx = await setupFlight(({ finish }) => finish(1));
		const planId = await startBuild(ctx);
		const db = new Database(path.join(ctx.home, "airport.db"));
		db.exec(`CREATE TRIGGER refuse_second_tree BEFORE UPDATE ON steps
			WHEN json_extract(NEW.check_state_json, '$.attempt') = 2 AND json_extract(NEW.check_state_json, '$.tree') IS NOT NULL
			BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
		db.close();

		const held = await endBuild(ctx, planId);

		expect(held.body.outcome).toBe("held_for_controller");
		expect(held.body.plan.hold?.text).toContain("try 2: checker could not be started: disk full");
		expect(ctx.herdr.runs.length).toBe(1);
	});
});
