import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { startHerdrStandIn, type HerdrStandIn, type StandInTerminal } from "../../testing/herdr-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";
import { makeGitWorktree, runGit } from "./machine-start-flight-fixture.ts";

type Plan = components["schemas"]["Plan"];
type StartRes = components["schemas"]["StartPlanStepResponse"];
type EndRes = components["schemas"]["EndPlanStepResponse"];
type PlanItem = components["schemas"]["PlanItem"];
type AnswerRes = components["schemas"]["AnswerPlanResponse"];
type Deliveries = components["schemas"]["DeliveryListResponse"];
type Inbox = components["schemas"]["ControllerInboxResponse"];
type TopicList = components["schemas"]["MessageBoardTopicListResponse"];
type TopicView = components["schemas"]["MessageBoardTopicView"];

type TowerStatus = components["schemas"]["TowerStatusResponse"];
const standIns: HerdrStandIn[] = [];
afterEach(async () => {
	await cleanupTestServers();
	while (standIns.length) await standIns.pop()!.close();
});

async function api<T>(
	srv: RunningServer,
	token: string,
	method: string,
	p: string,
	body?: unknown,
	signal?: AbortSignal,
): Promise<{ status: number; body: T }> {
	const res = await fetch(`${srv.url}${p}`, {
		method,
		signal,
		headers: {
			authorization: `Bearer ${token}`,
			...(body !== undefined ? { "content-type": "application/json" } : {}),
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	return { status: res.status, body: (await res.json()) as T };
}

type CheckerAction = (ctx: {
	runIndex: number;
	address: string;
	resultFile: string;
	wt: string;
	finish: (exitCode: number) => void;
}) => Promise<void> | void;

async function startCheckerHerdr(home: string, wt: string, onCheckerRun: CheckerAction) {
	let seq = 0;
	const runs: Array<{ address: string; resultFile: string; labels: Record<string, string> }> = [];
	const terms = new Map<string, StandInTerminal>();
	const killed: string[] = [];
	const removed: string[] = [];

	let standIn!: HerdrStandIn;
	standIn = await startHerdrStandIn(home, [], (req, reply, fail) => {
		const addr = typeof req.params?.terminal === "string" ? req.params.terminal : "";
		if (req.method === "terminal.run") {
			const argv = Array.isArray(req.params?.argv) ? (req.params.argv as string[]) : [];
			const resultFile = argv[6] ?? "";
			const labels = (req.params?.labels ?? {}) as Record<string, string>;
			const address = `chk${++seq}`;
			const runIndex = seq;
			const term: StandInTerminal = { address, state: "live", labels, argv, cwd: wt };
			terms.set(address, term);
			runs.push({ address, resultFile, labels });
			reply(term);
			const finish = (exitCode: number) => {
				const cur = terms.get(address);
				if (cur) {
					cur.state = "finished";
					(cur as Record<string, unknown>).exit_code = exitCode;
					(cur as Record<string, unknown>).reason = "exited";
				}
				standIn.setNextSnapshot(Array.from(terms.values()));
				standIn.sendFinished(address, "exited", exitCode);
			};
			void Promise.resolve(onCheckerRun({ runIndex, address, resultFile, wt, finish }));
		} else if (req.method === "terminal.get") {
			const cur = terms.get(addr);
			if (!cur) return fail("not_found", `${addr} not found`);
			reply(cur);
		} else if (req.method === "terminal.read") {
			reply({ text: "checker stderr\n", complete: true, how: "history", why: null });
		} else if (req.method === "terminal.kill") {
			killed.push(addr);
			const cur = terms.get(addr);
			if (cur) {
				cur.state = "finished";
				(cur as Record<string, unknown>).reason = "killed";
				(cur as Record<string, unknown>).signal = 9;
			}
			standIn.setNextSnapshot(Array.from(terms.values()));
			reply(cur ?? { address: addr, state: "finished", labels: {}, argv: [], cwd: wt });
		} else if (req.method === "terminal.wait") {
			reply({ terminal: addr, ended: true, reason: "exit", exit_code: 0, signal: null, status: null, turn: 0 });
		} else if (req.method === "terminal.rm") {
			removed.push(addr);
			terms.delete(addr);
			standIn.setNextSnapshot(Array.from(terms.values()));
			reply({ removed: addr });
		}
	});
	standIns.push(standIn);
	return { standIn, runs, killed, removed, terms };
}

async function setupFlight(
	onCheckerRun: CheckerAction,
	opts: { timeoutMs?: number; folderFlight?: boolean } = {},
) {
	const home = mkHome();
	const { repo, wt } = opts.folderFlight
		? (() => {
				const plain = fs.mkdtempSync(path.join(home, "plain-"));
				return { repo: plain, wt: plain };
			})()
		: makeGitWorktree(home, "wt-owl");
	const herdr = await startCheckerHerdr(home, wt, onCheckerRun);
	const env: Record<string, string> = {
		AIRPORT_HERDR_SOCKET: herdr.standIn.sockPath,
		AIRPORT_CHECK_POLL_MS: "25",
		...(opts.timeoutMs ? { AIRPORT_CHECK_TIMEOUT_MS: String(opts.timeoutMs) } : {}),
	};
	const srv = await startServer(home, env);
	await herdr.standIn.waitConnected();

	const tower = (await api<{ id: string }>(srv, srv.humanToken, "POST", "/api/v1/towers", {
		place_key: repo,
		place_path: repo,
		controller_terminal_key: "controller:tw",
	})).body;
	const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: tower.id, flight_id: null, terminal_key: "controller:tw" })).token;
	const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: "owl-1", terminal_key: "t1" })).token;

	expect((await api(srv, ctrl, "PUT", `/api/v1/towers/${tower.id}/flights/owl-1`, {
		id: "owl-1",
		title: "owl-1",
		charter: "work",
		repo: { key: repo, label: "repo", main: repo, folder: null },
		effort: "med",
		terminal: "t1",
		launched: Date.now(),
		copy: { kind: "full", path: wt, branch: "wt/owl-1", base: "main" },
	})).status).toBe(200);
	expect((await api(srv, pilot, "POST", `/api/v1/towers/${tower.id}/sessions`, {
		key: `${tower.id}/owl-1@t1`,
		terminal: "t1",
		worktree: wt,
		omp_session_id: "omp-owl-1",
	})).status).toBe(201);

	return { home, repo, wt, herdr, env, srv, towerId: tower.id, ctrl, pilot };
}

async function waitPendingDelivery(srv: RunningServer, token: string, term: string, kind?: string) {
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		const list = (await api<Deliveries>(srv, token, "GET", `/api/v1/deliveries?terminal_key=${term}&state=pending`)).body.deliveries ?? [];
		const hit = kind ? list.find(d => d.kind === kind) : list[0];
		if (hit) return hit;
		await Bun.sleep(25); // polling real airport-server binary delivery queue
	}
	throw new Error(`no pending delivery (kind=${kind ?? "any"}) appeared`);
}

describe("flight-keyed plan wiring", () => {
	test("folder flight refuses plan filing; git flight completes happy path and serves item evidence on demand", async () => {
		const folderCtx = await setupFlight(() => {}, { folderFlight: true });
		const badFile = await api(folderCtx.srv, folderCtx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["tests pass"] }],
		});
		expect(badFile.status).toBe(400);

		const ctx = await setupFlight(({ resultFile, finish }) => {
			fs.writeFileSync(resultFile, JSON.stringify({
				summary: "One blocking, one suggestion",
				items: [
					{ kind: "blocking", title: "Fix edge case", evidence: "full blocking evidence" },
					{ kind: "suggestion", title: "Extract helper", evidence: "secret suggestion evidence" },
				],
			}));
			finish(0);
		});

		fs.writeFileSync(path.join(ctx.wt, "app.txt"), "hello\n");
		const filed = await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship feature"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build it", criteria: ["tests pass"] }],
		});
		expect(filed.status).toBe(201);
		const planId = filed.body.id;
		const statusRes = await api<TowerStatus>(ctx.srv, ctx.ctrl, "GET", `/api/v1/towers/${ctx.towerId}/status`);
		expect(statusRes.status).toBe(200);
		expect(statusRes.body.flights.find(f => f.id === "owl-1")?.plan).toMatchObject({
			id: planId, state: "active", active_step: "build",
		});

		expect((await api<Plan>(ctx.srv, ctx.ctrl, "GET", "/api/v1/plans/by-flight/owl-1")).body.id).toBe(planId);
		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "start", id: "build" },
		})).status).toBe(400);

		const started = await api<StartRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		expect(started.status).toBe(200);
		expect(started.body.prompt.length).toBeGreaterThan(20);

		const ended = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "built it", item_answers: [],
		});
		expect(ended.status).toBe(200);
		expect(ctx.herdr.runs.length).toBe(1);
		expect(ended.body.outcome).toBe("held_for_pilot");
		expect(ended.body.blocking).toEqual([{ id: "B1", title: "Fix edge case", evidence: "full blocking evidence" }]);
		expect(ended.body.suggestions).toEqual([{ id: "S1", title: "Extract helper" }]);
		expect(JSON.stringify(ended.body)).not.toContain("secret suggestion evidence");

		const item = await api<PlanItem>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/${planId}/steps/build/items/S1`);
		expect(item.status).toBe(200);
		expect(item.body.evidence).toBe("secret suggestion evidence");
		const pendingAfterWait = (await api<Deliveries>(ctx.srv, ctx.pilot, "GET", "/api/v1/deliveries?terminal_key=t1&state=pending")).body.deliveries ?? [];
		expect(pendingAfterWait.some(d => d.kind === "plan_check")).toBe(false);
	});

	test("declined blocking item holds plan, notifies controller inbox, and refuse/approve deliver PlanHold", async () => {
		const ctx = await setupFlight(({ resultFile, finish }) => {
			fs.writeFileSync(resultFile, JSON.stringify({
				summary: "Found blocker",
				items: [{ kind: "blocking", title: "Null check", evidence: "line 5" }],
			}));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "done", item_answers: [] });

		const held = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "declining", item_answers: [{ id: "B1", disposition: "declined", reason: "handled upstream" }],
		});
		expect(held.status).toBe(200);
		expect(held.body.outcome).toBe("held_for_controller");

		const inbox = (await api<Inbox>(ctx.srv, ctx.ctrl, "GET", `/api/v1/towers/${ctx.towerId}/inbox`)).body;
		expect(inbox.conditions.some(c => c.condition === "held" && c.hold_number === 1)).toBe(true);

		const ackRefuse = (async () => {
			const d = await waitPendingDelivery(ctx.srv, ctx.pilot, "t1", "plan_hold");
			await api(ctx.srv, ctx.pilot, "POST", `/api/v1/deliveries/${d.id}/claim`);
			await api(ctx.srv, ctx.pilot, "POST", `/api/v1/deliveries/${d.id}/ack`, { mode: "idle_started" });
			return d;
		})();
		const refused = await api<AnswerRes>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/flights/owl-1/plan-answer`, {
			action: "refuse", holds: 1, words: "Please fix it here",
		});
		expect(refused.status).toBe(200);
		expect(refused.body.delivered).toBe(true);
		expect(String((await ackRefuse).payload)).toContain("Please fix it here");

		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "declining again", item_answers: [{ id: "B1", disposition: "declined", reason: "really upstream" }],
		});
		const ackApprove = (async () => {
			const d = await waitPendingDelivery(ctx.srv, ctx.pilot, "t1", "plan_hold");
			await api(ctx.srv, ctx.pilot, "POST", `/api/v1/deliveries/${d.id}/claim`);
			await api(ctx.srv, ctx.pilot, "POST", `/api/v1/deliveries/${d.id}/ack`, { mode: "idle_started" });
		})();
		const approved = await api<AnswerRes>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/flights/owl-1/plan-answer`, {
			action: "approve", holds: 2, words: "Accepted upstream",
		});
		await ackApprove;
		expect(approved.status).toBe(200);
		expect(approved.body.plan.state).toBe("complete");
	});

	test("controller approve of declined item alongside fixed item launches background check", async () => {
		const ctx = await setupFlight(({ runIndex, resultFile, finish }) => {
			if (runIndex === 1) {
				fs.writeFileSync(resultFile, JSON.stringify({
					summary: "Two blockers",
					items: [
						{ kind: "blocking", title: "Fixable bug", evidence: "line 1" },
						{ kind: "blocking", title: "Declinable item", evidence: "line 2" },
					],
				}));
			} else {
				fs.writeFileSync(resultFile, JSON.stringify({
					summary: "B1 resolved",
					statuses: [{ id: "B1", status: "resolved", evidence: "verified fixed" }],
					new_blocking: [],
				}));
			}
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "l1", item_answers: [] });
		const held = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "fixed B1, declining B2",
			item_answers: [
				{ id: "B1", disposition: "fixed" },
				{ id: "B2", disposition: "declined", reason: "accepted risk" },
			],
		});
		expect(held.body.outcome).toBe("held_for_controller");
		const ackHold = (async () => {
			const d = await waitPendingDelivery(ctx.srv, ctx.pilot, "t1", "plan_hold");
			await api(ctx.srv, ctx.pilot, "POST", `/api/v1/deliveries/${d.id}/claim`);
			await api(ctx.srv, ctx.pilot, "POST", `/api/v1/deliveries/${d.id}/ack`, { mode: "idle_started" });
		})();
		const approved = await api<AnswerRes>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/flights/owl-1/plan-answer`, {
			action: "approve", holds: 1, words: "Approved B2; verify B1",
		});
		await ackHold;
		expect(approved.status).toBe(200);
		const checkDeliv = await waitPendingDelivery(ctx.srv, ctx.pilot, "t1", "plan_check");
		expect((checkDeliv.payload as Record<string, unknown>).outcome).toBe("completed");
		expect(ctx.herdr.runs.length).toBe(2);
		expect((await api<Plan>(ctx.srv, ctx.pilot, "GET", "/api/v1/plans/by-flight/owl-1")).body.state).toBe("complete");
	});

	test("third look holds for controller (blocking_standing) and approve completes", async () => {
		const ctx = await setupFlight(({ runIndex, resultFile, finish }) => {
			if (runIndex === 1) {
				fs.writeFileSync(resultFile, JSON.stringify({
					summary: "look 1", items: [{ kind: "blocking", title: "Bug", evidence: "e1" }],
				}));
			} else {
				fs.writeFileSync(resultFile, JSON.stringify({
					summary: `look ${runIndex}`,
					statuses: [{ id: "B1", status: "still_standing", evidence: "still broken" }],
					new_blocking: [],
				}));
			}
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		const r1 = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "l1", item_answers: [] });
		expect(r1.body.outcome).toBe("held_for_pilot");
		const r2 = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "l2", item_answers: [{ id: "B1", disposition: "fixed" }],
		});
		expect(r2.body.outcome).toBe("held_for_pilot");
		const r3 = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "l3", item_answers: [{ id: "B1", disposition: "fixed" }],
		});
		expect(r3.body.outcome).toBe("held_for_controller");
		expect(r3.body.plan.hold?.reason).toBe("blocking_standing");

		const ack = (async () => {
			const d = await waitPendingDelivery(ctx.srv, ctx.pilot, "t1", "plan_hold");
			await api(ctx.srv, ctx.pilot, "POST", `/api/v1/deliveries/${d.id}/claim`);
			await api(ctx.srv, ctx.pilot, "POST", `/api/v1/deliveries/${d.id}/ack`, { mode: "idle_started" });
		})();
		const approved = await api<AnswerRes>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/flights/owl-1/plan-answer`, {
			action: "approve", holds: 1, words: "Ship with known issue",
		});
		await ack;
		expect(approved.body.plan.state).toBe("complete");
	});

	test("dead + bad checker retries once, holds checker_failed, and continue restarts cleanly", async () => {
		const staleSeenAtStart: boolean[] = [];
		let staleMarker = "";
		const ctx = await setupFlight(({ runIndex, resultFile, finish }) => {
			if (runIndex === 1) {
				finish(1);
			} else if (runIndex === 2) {
				fs.writeFileSync(resultFile, JSON.stringify({ invalid: true }));
				finish(0);
			} else {
				staleSeenAtStart.push(fs.existsSync(staleMarker));
				fs.writeFileSync(resultFile, JSON.stringify({ summary: "Clean pass", items: [] }));
				finish(0);
			}
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		const held = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "try", item_answers: [] });
		expect(held.body.outcome).toBe("held_for_controller");
		expect(held.body.plan.hold?.reason).toBe("checker_failed");
		expect(ctx.herdr.runs.length).toBe(2);
		staleMarker = path.join(ctx.home, "plan-checks", `p${planId}-build-l1-a1`, "stale.txt");
		fs.mkdirSync(path.dirname(staleMarker), { recursive: true });
		fs.writeFileSync(staleMarker, "leftover");

		const ack = (async () => {
			const d = await waitPendingDelivery(ctx.srv, ctx.pilot, "t1", "plan_hold");
			await api(ctx.srv, ctx.pilot, "POST", `/api/v1/deliveries/${d.id}/claim`);
			await api(ctx.srv, ctx.pilot, "POST", `/api/v1/deliveries/${d.id}/ack`, { mode: "idle_started" });
		})();
		await api<AnswerRes>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/flights/owl-1/plan-answer`, {
			action: "continue", holds: 1, words: "Try again",
		});
		await ack;

		const passed = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "retry", item_answers: [] });
		expect(passed.body.outcome).toBe("completed");
		expect(passed.body.plan.state).toBe("complete");
		expect(ctx.herdr.runs[2]!.labels["airport.plan_look"]).toBe("1");
		expect(ctx.herdr.runs[2]!.labels["airport.plan_attempt"]).toBe("1");
		expect(staleSeenAtStart).toEqual([false]);
		expect(ctx.herdr.runs.length).toBe(3);
	});

	test("hung checker times out with short limit, removes terminal, retries once, then holds", async () => {
		const ctx = await setupFlight(() => {}, { timeoutMs: 200 });
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		const held = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "hang", item_answers: [] });
		expect(held.body.outcome).toBe("held_for_controller");
		expect(held.body.plan.hold?.reason).toBe("checker_failed");
		expect(ctx.herdr.runs.length).toBe(2);
		expect(ctx.herdr.killed.length).toBe(2);
		expect(ctx.herdr.removed.length).toBeGreaterThanOrEqual(2);
	});

	test("files changed during check retries once cleanly and holds when files change on both attempts", async () => {
		const ctx = await setupFlight(({ runIndex, resultFile, wt, finish }) => {
			if (runIndex === 1 || runIndex >= 3) {
				fs.writeFileSync(path.join(wt, `dirty-${runIndex}.txt`), `edit ${runIndex}\n`);
			}
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [] }));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [
				{ id: "first", kind: "build", goal: "Retry passes", criteria: ["ok"] },
				{ id: "second", kind: "build", goal: "Two edits hold", criteria: ["ok"] },
			],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/first/start`, {});
		const done = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/first/end`, { result: "done", item_answers: [] });
		expect(done.body.outcome).toBe("completed");
		expect(ctx.herdr.runs.length).toBe(2);

		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/second/start`, {});
		const held = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/second/end`, { result: "dirty twice", item_answers: [] });
		expect(held.body.outcome).toBe("held_for_controller");
		expect(held.body.plan.hold?.reason).toBe("checker_failed");
		expect(ctx.herdr.runs.length).toBe(4);
	});

	test("broken wait delivers PlanCheck; duplicate end calls start one checker; size notice uses airport author", async () => {
		const { promise: gate, resolve: releaseChecker } = Promise.withResolvers<void>();
		const ctx = await setupFlight(async ({ resultFile, finish }) => {
			await gate;
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "All clear", items: [] }));
			finish(0);
		});

		fs.writeFileSync(path.join(ctx.wt, "big.txt"), Array.from({ length: 220 }, (_, i) => `line ${i}`).join("\n") + "\n");
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [
				{ id: "a", kind: "build", goal: "First", criteria: ["ok"], estimate_lines: 100 },
				{ id: "b", kind: "build", goal: "Second", criteria: ["ok"] },
			],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});

		const abort = new AbortController();
		const abortedEnd = api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, {
			result: "big step", item_answers: [],
		}, abort.signal).catch(() => null); // expected AbortError when client disconnects mid-check

		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // waiting for live server to start checker
		abort.abort();
		await abortedEnd;
		await Bun.sleep(50); // allow server to observe dropped HTTP connection before checker finishes

		releaseChecker();
		const deliv = await waitPendingDelivery(ctx.srv, ctx.pilot, "t1", "plan_check");
		expect(deliv.sender).toBe("airport");
		expect((deliv.payload as Record<string, unknown>).step_id).toBe("a");
		expect((deliv.payload as Record<string, unknown>).outcome).toBe("completed");

		const topics = (await api<TopicList>(ctx.srv, ctx.ctrl, "GET", `/api/v1/towers/${ctx.towerId}/message-board/topics`)).body.topics;
		expect(topics.length).toBe(1);
		const view = (await api<TopicView>(ctx.srv, ctx.ctrl, "GET", `/api/v1/message-board/topics/${topics[0]!.id}`)).body;
		expect(view.posts[0]!.author).toBe("airport");
		expect(view.posts[0]!.text).toContain("220 lines");

		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b/start`, {});
		const [e1, e2] = await Promise.all([
			api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b/end`, { result: "dup 1", item_answers: [] }),
			api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b/end`, { result: "dup 2", item_answers: [] }),
		]);
		expect(e1.status).toBe(200);
		expect(e2.status).toBe(200);
		expect(ctx.herdr.runs.length).toBe(2);
	});

	test("server restart mid-check collects finished run without starting a second checker", async () => {
		let finishPending!: (code: number) => void;
		let pendingResultFile = "";
		const ctx = await setupFlight(({ resultFile, finish }) => {
			pendingResultFile = resultFile;
			finishPending = finish;
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});

		const endPromise = api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "before restart", item_answers: [],
		}).catch(() => null); // expected disconnect when server stops mid-check
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // waiting for live server to start checker
		await Bun.sleep(50); // allow server to persist check terminal before stop

		await ctx.srv.stop();
		await endPromise;
		fs.writeFileSync(pendingResultFile, JSON.stringify({ summary: "Finished while down", items: [] }));
		finishPending(0);

		const srv2 = await startServer(ctx.home, ctx.env);
		const deliv = await waitPendingDelivery(srv2, ctx.pilot, "t1", "plan_check");
		expect(deliv.sender).toBe("airport");
		expect((deliv.payload as Record<string, unknown>).outcome).toBe("completed");
		expect(ctx.herdr.runs.length).toBe(1);
		const finalPlan = (await api<Plan>(srv2, ctx.pilot, "GET", "/api/v1/plans/by-flight/owl-1")).body;
		expect(finalPlan.state).toBe("complete");
		expect(runGit(ctx.wt, "status", "--porcelain")).toBe("");
	});

	test("flight-keyed act amendments, route authorization, and stopping a checking plan release waiters", async () => {
		const ctx = await setupFlight(() => {}); // stays live so Stop interrupts an in-flight check
		const otherPilot = (await mintTokenFile(ctx.srv, {
			role: "pilot", tower_id: ctx.towerId, flight_id: "jay-2", terminal_key: "t2",
		})).token;
		expect((await api(ctx.srv, ctx.ctrl, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "a", kind: "build", goal: "A", criteria: ["ok"] }],
		})).status).toBe(403);

		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [
				{ id: "a", kind: "build", goal: "A", criteria: ["ok"] },
				{ id: "b", kind: "build", goal: "B", criteria: ["ok"] },
			],
		})).body.id;
		expect((await api(ctx.srv, otherPilot, "GET", "/api/v1/plans/by-flight/owl-1")).status).toBe(403);
		expect((await api(ctx.srv, ctx.ctrl, "POST", `/api/v1/plans/${planId}/steps/a/start`, {})).status).toBe(403);
		expect((await api(ctx.srv, ctx.ctrl, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "x", item_answers: [] })).status).toBe(403);

		const added = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "add", step: { id: "c", kind: "build", goal: "C", criteria: ["ok"] }, after: "b", reason: "extra" },
		});
		expect(added.status).toBe(200);
		expect(added.body.steps.map(s => s.id)).toEqual(["a", "b", "c"]);
		const moved = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "move", id: "c", after: "a", reason: "earlier" },
		});
		expect(moved.body.steps.map(s => s.id)).toEqual(["a", "c", "b"]);
		const dropped = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "drop", id: "c", reason: "not needed" },
		});
		expect(dropped.body.steps.find(s => s.id === "c")?.state).toBe("dropped");
		expect((await api(ctx.srv, ctx.ctrl, "POST", `/api/v1/plans/${planId}/act`, {
			by: "controller", act: { op: "drop", id: "b", reason: "nope" },
		})).status).toBe(403);
		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "stop", reason: "pilot cannot stop" },
		})).status).toBe(403);
		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "answer", action: "approve", words: "", holds: 1 },
		})).status).toBe(400);

		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		const waitingEnd = api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "x", item_answers: [] });
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // waiting for live server to start checker
		const stopped = await api<Plan>(ctx.srv, ctx.srv.humanToken, "POST", `/api/v1/plans/${planId}/act`, {
			by: "person", act: { op: "stop", reason: "cancelled" },
		});
		expect(stopped.status).toBe(200);
		expect(stopped.body.state).toBe("ended");
		const endRes = await waitingEnd;
		expect(endRes.status).toBe(500);
		expect(ctx.herdr.killed.length).toBe(1);
	});
});
