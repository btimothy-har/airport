import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { startHerdrStandIn, type HerdrStandIn, type StandInTerminal } from "../../testing/herdr-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";
import { isolatedEnv, makeGitWorktree } from "./machine-start-flight-fixture.ts";

export type Plan = components["schemas"]["Plan"];
export type StartRes = components["schemas"]["StartPlanStepResponse"];
export type EndRes = components["schemas"]["EndPlanStepResponse"];
export type PlanItem = components["schemas"]["PlanItem"];
export type AnswerRes = components["schemas"]["AnswerPlanResponse"];
export type Deliveries = components["schemas"]["DeliveryListResponse"];
export type Inbox = components["schemas"]["ControllerInboxResponse"];
export type TowerStatus = components["schemas"]["TowerStatusResponse"];
export type ErrBody = components["schemas"]["ErrorResponse"];

const standIns: HerdrStandIn[] = [];
export async function cleanupWiringTests() {
	await cleanupTestServers();
	while (standIns.length) await standIns.pop()!.close();
}

export async function api<T>(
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
	const text = await res.text(); // a 204 has none
	return { status: res.status, body: (text === "" ? undefined : JSON.parse(text)) as T };
}

export type CheckerAction = (ctx: {
	runIndex: number;
	resultFile: string;
	tools: string;
	wt: string;
	cwd: string;
	finish: (exitCode: number) => void;
}) => Promise<void> | void;

export interface HerdrHarnessOpts {
	failGetRemaining?: () => number;
	onFailGet?: () => void;
	failRunRemaining?: () => number;
	onFailRun?: () => void;
	corruptRunRemaining?: () => number;
	onCorruptRun?: () => void;
	refuseEnd?: () => boolean;
	onRefusedEnd?: () => void;
}

export async function startCheckerHerdr(
	home: string,
	wt: string,
	onCheckerRun: CheckerAction,
	opts: HerdrHarnessOpts = {},
) {
	let seq = 0;
	const runs: Array<{ address: string; resultFile: string; tools: string; config: string; labels: Record<string, string>; cwd: string }> = [];
	const terms = new Map<string, StandInTerminal>();
	const killed: string[] = [];
	const removed: string[] = [];

	let standIn!: HerdrStandIn;
	standIn = await startHerdrStandIn(home, [], (req, reply, fail) => {
		const addr = typeof req.params?.terminal === "string" ? req.params.terminal : "";
		if (req.method === "terminal.run") {
			if (opts.failRunRemaining && opts.failRunRemaining() > 0) {
				opts.onFailRun?.();
				return fail("unavailable", "herdr temporarily unreachable");
			}
			if (opts.corruptRunRemaining && opts.corruptRunRemaining() > 0) {
				opts.onCorruptRun?.();
				return reply("not-an-object");
			}
			const argv = Array.isArray(req.params?.argv) ? (req.params.argv as string[]) : [];
			const resultFile = argv[6] ?? "";
			const tools = argv[8] ?? "";
			const config = argv[10] ?? "";
			const labels = (req.params?.labels ?? {}) as Record<string, string>;
			const address = `chk${++seq}`;
			const cwd = typeof req.params?.cwd === "string" ? req.params.cwd : wt;
			const term: StandInTerminal = { address, state: "live", labels, argv, cwd };
			terms.set(address, term);
			standIn.setNextSnapshot(Array.from(terms.values()));
			standIn.sendStarted(address, null, null, labels);
			reply(term);
			if (labels["airport.role"] !== "checker") return;
			const runIndex = runs.push({ address, resultFile, tools, config, labels, cwd });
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
			void Promise.resolve(onCheckerRun({ runIndex, resultFile, tools, wt, cwd, finish }));
		} else if (req.method === "terminal.get") {
			if (opts.failGetRemaining && opts.failGetRemaining() > 0) {
				opts.onFailGet?.();
				return fail("unavailable", "herdr get failed");
			}
			const cur = terms.get(addr);
			if (!cur) return fail("not_found", `${addr} not found`);
			reply(cur);
		} else if (req.method === "terminal.read") {
			reply({ text: "checker stderr\n", complete: true, how: "history", why: null });
		} else if ((req.method === "terminal.kill" || req.method === "terminal.rm") && opts.refuseEnd?.()) {
			opts.onRefusedEnd?.();
			fail("unavailable", "herdr end failed");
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
			const ended = terms.get(addr)?.state !== "live";
			reply({ terminal: addr, ended, reason: ended ? "exit" : "timeout", exit_code: ended ? 0 : null, signal: null, status: null, turn: 0 });
		} else if (req.method === "terminal.rm") {
			removed.push(addr);
			terms.delete(addr);
			standIn.setNextSnapshot(Array.from(terms.values()));
			standIn.sendRemoved(addr);
			reply({ removed: addr });
		}
	});
	standIns.push(standIn);
	return { standIn, runs, killed, removed };
}

export async function setupFlight(
	onCheckerRun: CheckerAction,
	opts: { timeoutMs?: number; herdrOpts?: HerdrHarnessOpts; extraEnv?: Record<string, string> } = {},
) {
	const home = mkHome();
	const { repo, wt } = makeGitWorktree(home, "wt-owl");
	const herdr = await startCheckerHerdr(home, wt, onCheckerRun, opts.herdrOpts);
	const env: Record<string, string> = {
		...isolatedEnv(home),
		AIRPORT_HERDR_SOCKET: herdr.standIn.sockPath,
		AIRPORT_CHECK_POLL_MS: "25",
		...(opts.timeoutMs ? { AIRPORT_CHECK_TIMEOUT_MS: String(opts.timeoutMs) } : {}),
		...(opts.extraEnv ?? {}),
	};
	const srv = await startServer(home, env);
	await herdr.standIn.waitConnected();

	const tower = (await api<{ id: string }>(srv, srv.humanToken, "POST", "/api/v1/towers", {
		place_key: repo,
	})).body;
	const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: tower.id, flight_id: null })).token;
	const putFl = await api<{ id: string; pilot_agent_id: string }>(srv, ctrl, "POST", `/api/v1/towers/${tower.id}/flights`, {
		callsign: "owl-1",
		title: "owl-1",
		charter: "work",
		repo: { key: repo, label: "repo", main: repo, folder: null },
		effort: "med",
		terminal: "t1",
		launched: Date.now(),
		copy: { kind: "full", path: wt, branch: "wt/owl-1", base: "main" },
	});
	expect(putFl.status).toBe(201);
	const pilotAgentId = putFl.body.pilot_agent_id;
	const ctrlAgents = (await api<{ agents: Array<{ id: string }> }>(srv, ctrl, "GET", `/api/v1/towers/${tower.id}/agents?kind=controller`)).body.agents;
	const ctrlAgentId = ctrlAgents[0]!.id;
	const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: putFl.body.id })).token;
	expect((await api(srv, pilot, "POST", `/api/v1/towers/${tower.id}/sessions`, {
		key: `${tower.id}/owl-1@t1`,
		terminal: "t1",
		worktree: wt,
		omp_session_id: "omp-owl-1",
	})).status).toBe(201);

	return { home, repo, wt, herdr, env, srv, towerId: tower.id, flightId: putFl.body.id, ctrl, pilot, pilotAgentId, ctrlAgentId };
}

export async function waitPendingDelivery(srv: RunningServer, token: string, recipientAgentId: string, kind?: string) {
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		const list = (await api<Deliveries>(srv, token, "GET", `/api/v1/deliveries?recipient_agent_id=${recipientAgentId}&state=pending`)).body.deliveries ?? [];
		const hit = kind ? list.find(d => d.kind === kind) : list[0];
		if (hit) return hit;
		await Bun.sleep(25); // polling live airport-server binary delivery queue
	}
	throw new Error(`no pending delivery (kind=${kind ?? "any"}) appeared`);
}

export async function ackPlanHold(srv: RunningServer, token: string, recipientAgentId: string) {
	const d = await waitPendingDelivery(srv, token, recipientAgentId, "plan_hold");
	await api(srv, token, "POST", `/api/v1/deliveries/${d.id}/claim`);
	await api(srv, token, "POST", `/api/v1/deliveries/${d.id}/ack`, { mode: "idle_started" });
	return d;
}

export function setFlightFolderFlag(home: string, flightId: string) {
	const db = new Database(path.join(home, "airport.db"));
	try {
		const row = db.query("SELECT id, repo_json FROM flights WHERE id = ? OR callsign = ?").get(flightId, flightId) as { id: string; repo_json: string };
		const repo = JSON.parse(row.repo_json) as Record<string, unknown>;
		repo.folder = true;
		db.query("UPDATE flights SET repo_json = ? WHERE id = ?").run(JSON.stringify(repo), row.id);
	} finally {
		db.close();
	}
}

export function mutatePlanDoc(home: string, planId: number, fn: (doc: Record<string, unknown>) => void) {
	const db = new Database(path.join(home, "airport.db"));
	try {
		const planRow = db.query("SELECT state FROM plans WHERE id = ?").get(planId) as { state: string };
		const stepRows = db.query("SELECT id, state, start_tree, check_state_json, checker_agent_id FROM steps WHERE plan_id = ? ORDER BY position ASC")
			.all(planId) as Array<{ id: string; state: string; start_tree: string | null; check_state_json: string | null; checker_agent_id: string | null }>;
		const steps: Array<Record<string, unknown>> = stepRows.map(s => ({
			id: s.id,
			state: s.state,
			...(s.start_tree !== null ? { start_tree: s.start_tree } : {}),
			...(s.check_state_json !== null ? { check_state: JSON.parse(s.check_state_json) } : {}),
			...(s.checker_agent_id !== null ? { checker_agent_id: s.checker_agent_id } : {}),
		}));
		const doc: Record<string, unknown> = { state: planRow.state, steps };
		fn(doc);
		db.query("UPDATE plans SET state = ? WHERE id = ?").run(doc.state as string, planId);
		for (const s of steps) {
			db.query("UPDATE steps SET state = ?, start_tree = ?, check_state_json = ?, checker_agent_id = ? WHERE plan_id = ? AND id = ?").run(
				s.state as string,
				(s.start_tree as string | undefined) ?? null,
				s.check_state ? JSON.stringify(s.check_state) : null,
				(s.checker_agent_id as string | undefined) ?? null,
				planId,
				s.id as string,
			);
		}
	} finally {
		db.close();
	}
}
