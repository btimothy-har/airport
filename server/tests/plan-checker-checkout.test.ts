import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type HerdrStandIn, startHerdrStandIn, type StandInTerminal } from "../../testing/herdr-standin.ts";
import { cleanHostEnv, type RunningServer, startServer } from "../../testing/server.ts";
import { runGit } from "./machine-start-flight-fixture.ts";
import {
	ackPlanHold,
	api,
	type AnswerRes,
	type CheckerAction,
	cleanupWiringTests,
	type EndRes,
	type ErrBody,
	type Plan,
	setupFlight,
	waitPendingDelivery,
} from "./plan-wiring-fixture.ts";

afterEach(cleanupWiringTests);

type FlightCtx = { srv: RunningServer; pilot: string; ctrl: string; towerId: string };

const PASS = { summary: "All clear", items: [] };

async function startBuild(ctx: FlightCtx): Promise<number> {
	const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
		flight_id: "owl-1",
		base: "main",
		objectives: ["Ship"],
		tickets: [],
		steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
	})).body.id;
	await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
	return planId;
}

const endBuild = (ctx: FlightCtx, planId: number) =>
	api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "built", item_answers: [] });

function captureTree(wt: string): string {
	const tmpIdx = path.join(os.tmpdir(), `airport-test-idx-${crypto.randomUUID()}`);
	const env = cleanHostEnv({
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_INDEX_FILE: tmpIdx,
	});
	try {
		const add = Bun.spawnSync(["git", "-c", "core.fsmonitor=false", "add", "-A"], { cwd: wt, env });
		if (add.exitCode !== 0) throw new Error(`git add failed: ${add.stderr.toString()}`);
		const tree = Bun.spawnSync(["git", "-c", "core.fsmonitor=false", "write-tree"], { cwd: wt, env });
		if (tree.exitCode !== 0) throw new Error(`git write-tree failed: ${tree.stderr.toString()}`);
		return tree.stdout.toString().trim();
	} finally {
		fs.rmSync(tmpIdx, { force: true });
	}
}

const worktreeList = (dir: string) => runGit(dir, "worktree", "list", "--porcelain");
const hasCheckWorktreeEntry = (dir: string) => worktreeList(dir).includes(".airport-check");

async function waitUntil(pred: () => Promise<boolean> | boolean, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	while (!(await pred())) {
		if (Date.now() > deadline) throw new Error("timed out waiting for condition");
		await Bun.sleep(15); // polling the live server process until the condition holds
	}
}

async function waitForRecordedTerminal(ctx: FlightCtx) {
	await waitUntil(async () => {
		const plan = (await api<Plan>(ctx.srv, ctx.ctrl, "GET", "/api/v1/plans/by-flight/owl-1")).body;
		return Boolean(plan.steps[0]?.check_state?.terminal);
	});
}

describe("nested checker checkouts", () => {
	test("isolates checker edits and build artifacts from the pilot's working copy", async () => {
		let seenSrc = "";
		let seenCwd = "";
		const ctx = await setupFlight(({ cwd, resultFile, finish }) => {
			seenCwd = fs.realpathSync(cwd);
			seenSrc = fs.readFileSync(path.join(cwd, "src.txt"), "utf8");
			fs.writeFileSync(path.join(cwd, "src.txt"), "checker\n");
			fs.writeFileSync(path.join(cwd, "new.txt"), "checker file\n");
			fs.mkdirSync(path.join(cwd, "build-out"), { recursive: true });
			fs.writeFileSync(path.join(cwd, "build-out", "artifact.bin"), Buffer.from([1, 2, 3, 4]));
			fs.writeFileSync(resultFile, JSON.stringify(PASS));
			finish(0);
		});

		fs.writeFileSync(path.join(ctx.wt, "src.txt"), "pilot\n");
		const treeBefore = captureTree(ctx.wt);

		const planId = await startBuild(ctx);
		const ended = await endBuild(ctx, planId);

		expect(ended.status).toBe(200);
		expect(ended.body.outcome).toBe("completed");
		expect(seenSrc).toBe("pilot\n");
		const checkRoot = path.join(fs.realpathSync(ctx.wt), ".airport-check");
		const rel = path.relative(checkRoot, seenCwd);
		expect(rel.startsWith("check-") && !rel.includes(path.sep)).toBe(true);
		expect(fs.readFileSync(path.join(ctx.wt, "src.txt"), "utf8")).toBe("pilot\n");
		expect(fs.existsSync(path.join(ctx.wt, "new.txt"))).toBe(false);
		expect(fs.existsSync(path.join(ctx.wt, "build-out"))).toBe(false);
		expect(captureTree(ctx.wt)).toBe(treeBefore);
		expect(fs.existsSync(path.join(ctx.wt, ".airport-check"))).toBe(false);
		expect(hasCheckWorktreeEntry(ctx.wt)).toBe(false);
	});

	test.each([
		[
			"passing report",
			undefined,
			(({ resultFile, finish }) => {
				fs.writeFileSync(resultFile, JSON.stringify(PASS));
				finish(0);
			}) as CheckerAction,
			"completed" as const,
		],
		[
			"crash on both tries",
			undefined,
			(({ finish }) => {
				finish(1);
			}) as CheckerAction,
			"held_for_controller" as const,
		],
		[
			"timeout on both tries",
			600,
			(() => {}) as CheckerAction,
			"held_for_controller" as const,
		],
	])("removes the nested checkout and worktree record after %s", async (_label, timeoutMs, action, expectedOutcome) => {
		const ctx = await setupFlight(action, timeoutMs ? { timeoutMs } : {});
		const planId = await startBuild(ctx);
		const ended = await endBuild(ctx, planId);

		expect(ended.status).toBe(200);
		expect(ended.body.outcome).toBe(expectedOutcome);
		expect(fs.existsSync(path.join(ctx.wt, ".airport-check"))).toBe(false);
		expect(hasCheckWorktreeEntry(ctx.wt)).toBe(false);
	});

	test("clears leftover crash checkouts and stale worktree records before starting the next check without touching unrelated worktrees", async () => {
		let stale1 = "";
		let stale2Admin = "";
		let stale1ExistsDuring = true;
		let stale2AdminExistsDuring = true;
		let worktreesDuring = "";

		const ctx = await setupFlight(({ resultFile, finish }) => {
			stale1ExistsDuring = fs.existsSync(stale1);
			stale2AdminExistsDuring = fs.existsSync(stale2Admin);
			worktreesDuring = worktreeList(ctx.wt);
			fs.writeFileSync(resultFile, JSON.stringify(PASS));
			finish(0);
		});

		const siblingWt = path.join(path.dirname(ctx.wt), "wt-sibling");
		runGit(ctx.repo, "worktree", "add", "-b", "wt/sibling", siblingWt, "main");
		const siblingReal = fs.realpathSync(siblingWt);

		stale1 = path.join(ctx.wt, ".airport-check", "check-stale1");
		const stale2 = path.join(ctx.wt, ".airport-check", "check-stale2");
		fs.mkdirSync(path.dirname(stale1), { recursive: true });
		runGit(ctx.wt, "worktree", "add", "--detach", stale1, "HEAD");
		runGit(ctx.wt, "worktree", "add", "--detach", stale2, "HEAD");
		fs.rmSync(stale2, { recursive: true, force: true });

		const commonGitDir = runGit(ctx.wt, "rev-parse", "--path-format=absolute", "--git-common-dir");
		stale2Admin = path.join(commonGitDir, "worktrees", "check-stale2");
		expect(fs.existsSync(stale1)).toBe(true);
		expect(fs.existsSync(stale2Admin)).toBe(true);

		const planId = await startBuild(ctx);
		const ended = await endBuild(ctx, planId);

		expect(ended.status).toBe(200);
		expect(ended.body.outcome).toBe("completed");
		expect(stale1ExistsDuring).toBe(false);
		expect(stale2AdminExistsDuring).toBe(false);
		expect(worktreesDuring).not.toContain("check-stale1");
		expect(worktreesDuring).not.toContain("check-stale2");
		expect(worktreesDuring).toContain(siblingReal);
		expect(fs.existsSync(siblingWt)).toBe(true);
		expect(worktreeList(ctx.wt)).toContain(siblingReal);
		expect(fs.existsSync(path.join(ctx.wt, ".airport-check"))).toBe(false);
		expect(hasCheckWorktreeEntry(ctx.wt)).toBe(false);
	});

	test("same-key rerun after settling without Herdr uses a distinct checkout and ending the old checker keeps the new one intact", async () => {
		const ctx = await setupFlight(() => {}, {
			timeoutMs: 1000,
			extraEnv: { AIRPORT_START_UNCERTAIN_GRACE_MS: "200" },
		});
		const planId = await startBuild(ctx);
		const firstEnd = endBuild(ctx, planId);

		await waitUntil(() => ctx.herdr.runs.length === 1);
		await waitForRecordedTerminal(ctx);
		await ctx.herdr.standIn.close();

		expect((await firstEnd).body.outcome).toBe("held_for_controller");

		const { address: oldAddr, labels: oldLabels, cwd: oldCwd } = ctx.herdr.runs[0]!;
		expect(fs.existsSync(oldCwd)).toBe(true);
		expect(
			fs.readdirSync(path.join(ctx.home, "plan-checks")).some(name => name.startsWith(`p${planId}-build-l1-a1-left-`)),
		).toBe(true);

		const ack = ackPlanHold(ctx.srv, ctx.pilot, "t1");
		await api<AnswerRes>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/flights/owl-1/plan-answer`, {
			action: "continue",
			holds: 1,
			words: "Try again",
		});
		await ack;

		const allowEndOld = Promise.withResolvers<void>();
		const terms = new Map<string, StandInTerminal>([
			[oldAddr, { address: oldAddr, labels: oldLabels, state: "live", cwd: oldCwd }],
		]);
		let newAddr = "";
		let newCwd = "";
		let newResultFile = "";
		let newLabels: Record<string, string> = {};
		let oldCwdExistedWhenNewStarted = false;
		let finishNew!: (exitCode: number) => void;

		let back!: HerdrStandIn;
		back = await startHerdrStandIn(ctx.home, Array.from(terms.values()), (req, reply, fail) => {
			const addr = typeof req.params?.terminal === "string" ? req.params.terminal : "";
			if (req.method === "terminal.run") {
				const argv = Array.isArray(req.params?.argv) ? (req.params.argv as string[]) : [];
				newAddr = "chk2";
				newCwd = typeof req.params?.cwd === "string" ? req.params.cwd : ctx.wt;
				newResultFile = argv[6] ?? "";
				newLabels = (req.params?.labels ?? {}) as Record<string, string>;
				oldCwdExistedWhenNewStarted = fs.existsSync(oldCwd);
				const term: StandInTerminal = { address: newAddr, state: "live", labels: newLabels, argv, cwd: newCwd };
				terms.set(newAddr, term);
				back.setNextSnapshot(Array.from(terms.values()));
				back.sendStarted(newAddr, null, null, newLabels);
				reply(term);
				finishNew = (exitCode: number) => {
					const cur = terms.get(newAddr);
					if (cur) {
						cur.state = "finished";
						(cur as Record<string, unknown>).exit_code = exitCode;
						(cur as Record<string, unknown>).reason = "exited";
					}
					back.setNextSnapshot(Array.from(terms.values()));
					back.sendFinished(newAddr, "exited", exitCode);
				};
			} else if (req.method === "terminal.get") {
				const cur = terms.get(addr);
				if (!cur) return fail("not_found", `${addr} not found`);
				reply(cur);
			} else if (req.method === "terminal.read") {
				reply({ text: "", complete: true, how: "history", why: null });
			} else if (req.method === "terminal.kill") {
				const cur = terms.get(addr);
				if (cur) {
					cur.state = "finished";
					(cur as Record<string, unknown>).reason = "killed";
					(cur as Record<string, unknown>).signal = 9;
				}
				back.setNextSnapshot(Array.from(terms.values()));
				reply(cur ?? { address: addr, state: "finished", labels: {}, argv: [], cwd: ctx.wt });
			} else if (req.method === "terminal.wait") {
				const ended = terms.get(addr)?.state !== "live";
				reply({ terminal: addr, ended, reason: ended ? "exit" : "timeout", exit_code: ended ? 0 : null, signal: null, status: null, turn: 0 });
			} else if (req.method === "terminal.rm") {
				const removeNow = () => {
					terms.delete(addr);
					back.setNextSnapshot(Array.from(terms.values()));
					back.sendRemoved(addr);
					reply({ removed: addr });
				};
				if (addr === oldAddr) {
					void allowEndOld.promise.then(removeNow);
				} else {
					removeNow();
				}
			}
		});

		try {
			await back.waitConnected();
			const secondEnd = endBuild(ctx, planId);
			await waitUntil(() => newCwd !== "");

			expect(oldCwdExistedWhenNewStarted).toBe(true);
			expect(fs.existsSync(oldCwd)).toBe(true);
			expect(fs.existsSync(newCwd)).toBe(true);
			expect(fs.realpathSync(newCwd)).not.toBe(fs.realpathSync(oldCwd));
			expect(newLabels["airport.plan_look"]).toBe("1");
			expect(newLabels["airport.plan_attempt"]).toBe("1");

			allowEndOld.resolve();
			await waitUntil(() => !fs.existsSync(oldCwd), 10_000);
			expect(fs.existsSync(newCwd)).toBe(true);

			fs.writeFileSync(newResultFile, JSON.stringify(PASS));
			finishNew(0);

			const ended = await secondEnd;
			expect(ended.status).toBe(200);
			expect(ended.body.outcome).toBe("completed");
			expect(fs.existsSync(path.join(ctx.wt, ".airport-check"))).toBe(false);
			expect(hasCheckWorktreeEntry(ctx.wt)).toBe(false);
		} finally {
			allowEndOld.resolve();
			await back.close();
		}
	}, 20_000);

	test("pilot edits during a check discard the report, name the changed files, and remove the checkout", async () => {
		let firstCwd = "";
		const ctx = await setupFlight(({ runIndex, resultFile, wt, cwd, finish }) => {
			if (runIndex === 1) {
				firstCwd = cwd;
				fs.writeFileSync(path.join(wt, "edited.txt"), "by pilot\n");
				fs.mkdirSync(path.join(wt, "made"), { recursive: true });
				fs.writeFileSync(path.join(wt, "made", "new.txt"), "new\n");
			}
			fs.writeFileSync(resultFile, JSON.stringify(PASS));
			finish(0);
		});
		fs.writeFileSync(path.join(ctx.wt, "edited.txt"), "before\n");

		const planId = await startBuild(ctx);
		const ended = await endBuild(ctx, planId);

		expect(ended.status).toBe(200);
		expect(ended.body.outcome).toBe("completed");
		expect(ended.body.summary).toContain("Note: try 1: files in the working copy changed during the check: edited.txt, made/new.txt");
		expect(ctx.herdr.runs.length).toBe(2);
		expect(fs.existsSync(firstCwd)).toBe(false);
		expect(fs.existsSync(path.join(ctx.wt, ".airport-check"))).toBe(false);
		expect(hasCheckWorktreeEntry(ctx.wt)).toBe(false);
	});

	test("stopping a plan while a checker is running removes its nested checkout and worktree record", async () => {
		const ctx = await setupFlight(() => {}, { timeoutMs: 10_000 });
		const planId = await startBuild(ctx);
		const waiting = api<ErrBody>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "built",
			item_answers: [],
		});

		await waitUntil(() => ctx.herdr.runs.length === 1);
		await waitForRecordedTerminal(ctx);
		expect(fs.existsSync(ctx.herdr.runs[0]!.cwd)).toBe(true);

		const stopped = await api<Plan>(ctx.srv, ctx.srv.humanToken, "POST", `/api/v1/plans/${planId}/act`, {
			by: "person",
			act: { op: "stop", reason: "cancelled while checking" },
		});
		expect(stopped.status).toBe(200);
		expect((await waiting).status).toBe(409);

		await waitUntil(() => !fs.existsSync(path.join(ctx.wt, ".airport-check")));
		expect(hasCheckWorktreeEntry(ctx.wt)).toBe(false);
	});

	test("server restart while a check is running collects the report and removes the nested checkout", async () => {
		let finishPending!: (code: number) => void;
		let pendingResultFile = "";
		let checkerCwd = "";
		const ctx = await setupFlight(({ resultFile, cwd, finish }) => {
			pendingResultFile = resultFile;
			checkerCwd = cwd;
			finishPending = finish;
		});
		const planId = await startBuild(ctx);
		const endP = endBuild(ctx, planId).catch(() => null); // expected disconnect when server stops mid-check

		await waitUntil(() => ctx.herdr.runs.length === 1);
		await waitForRecordedTerminal(ctx);
		expect(fs.existsSync(checkerCwd)).toBe(true);

		await ctx.srv.stop();
		await endP;

		const srv2 = await startServer(ctx.home, ctx.env);
		await ctx.herdr.standIn.waitConnected(2);

		fs.writeFileSync(pendingResultFile, JSON.stringify(PASS));
		finishPending(0);

		const deliv = await waitPendingDelivery(srv2, ctx.pilot, "t1", "plan_check");
		expect((deliv.payload as Record<string, unknown>).outcome).toBe("completed");
		await waitUntil(() => !fs.existsSync(path.join(ctx.wt, ".airport-check")));
		expect(hasCheckWorktreeEntry(ctx.wt)).toBe(false);
	});

	test("closing a flight with an orphaned nested checkout removes both the flight worktree and the nested worktree record", async () => {
		const ctx = await setupFlight(() => {});
		const wtReal = fs.realpathSync(ctx.wt);
		const orphan = path.join(ctx.wt, ".airport-check", "check-orphan");
		fs.mkdirSync(path.dirname(orphan), { recursive: true });
		runGit(ctx.wt, "worktree", "add", "--detach", orphan, "HEAD");

		expect(worktreeList(ctx.repo)).toContain(wtReal);
		expect(worktreeList(ctx.repo)).toContain("check-orphan");

		const closed = await api(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/flights/owl-1/close`);
		expect(closed.status).toBe(200);

		const list = worktreeList(ctx.repo);
		expect(list).not.toContain(wtReal);
		expect(list).not.toContain("check-orphan");
		expect(fs.existsSync(ctx.wt)).toBe(false);
	});
});
