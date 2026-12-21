import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { startHerdrStandIn, type HerdrStandIn, type StandInTerminal } from "../../testing/herdr-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";

type StartFlightResponse = components["schemas"]["StartFlightResponse"];

const standIns: HerdrStandIn[] = [];

afterEach(async () => {
	await cleanupTestServers();
	while (standIns.length) await standIns.pop()!.close();
});

interface StandInOpts {
	nextAddress?: string;
	failKill?: { terminal: string; kind: string };
	failWaitExit?: { terminal: string; exitCode: number; tail?: string };
	failEndAfterExit?: string[];
	emitEndedOnKill?: boolean;
	onRun?: (params: Record<string, unknown>, address: string) => Promise<void> | void;
}

async function startStandIn(home: string, initialTerms: StandInTerminal[], opts: StandInOpts = {}) {
	const calls: Array<{ method: string; terminal?: string; params?: Record<string, unknown> }> = [];
	let runSeq = 0;
	let standIn!: HerdrStandIn;
	standIn = await startHerdrStandIn(home, initialTerms, (req, reply, fail) => {
		const term = typeof req.params?.terminal === "string" ? req.params.terminal : undefined;
		calls.push({ method: req.method, terminal: term, params: req.params });
		if (req.method === "terminal.kill") {
			if (opts.failKill && term === opts.failKill.terminal) {
				fail(opts.failKill.kind, `${term} unavailable`);
			} else if (opts.failEndAfterExit?.includes(term ?? "")) {
				fail("unavailable", `${term} stuck`);
			} else if (opts.emitEndedOnKill && term) {
				standIn.sendFinished(term, "exited", 0);
				// Let the background Herdr feed process the finished event while terminal.kill is in flight to prove SettlingGuard blocks reconcile_terminal_ended.
				setTimeout(() => reply({ address: term, state: "finished", labels: {}, argv: [], cwd: "/w" }), 150);
			} else {
				reply({ address: term, state: "finished", labels: {}, argv: [], cwd: "/w" });
			}
		} else if (req.method === "terminal.run") {
			const address = runSeq === 0 && opts.nextAddress ? opts.nextAddress : `tnew${++runSeq}`;
			if (opts.nextAddress && runSeq === 0) runSeq += 1;
			Promise.resolve(opts.onRun?.(req.params ?? {}, address)).then(() => {
				reply({ address, state: "live", labels: req.params?.labels ?? {}, argv: req.params?.argv ?? [], cwd: req.params?.cwd ?? "/w" });
			});
		} else if (req.method === "terminal.wait") {
			if (opts.failWaitExit && term === opts.failWaitExit.terminal) {
				reply({
					terminal: term,
					ended: true,
					reason: "exit",
					exit_code: opts.failWaitExit.exitCode,
					signal: null,
					status: null,
					turn: 0,
				});
			} else if (opts.failEndAfterExit?.includes(term ?? "")) {
				reply({ terminal: term, ended: false, reason: "timeout", exit_code: null, signal: null, status: null, turn: 0 });
			} else {
				reply({ terminal: term, ended: false, reason: "timeout", exit_code: null, signal: null, status: null, turn: 0 });
			}
		} else if (req.method === "terminal.read") {
			reply({ text: opts.failWaitExit?.tail ?? "boot error\n", complete: true, how: "history", why: null });
		} else if (req.method === "terminal.rm") {
			reply({ removed: term });
		}
	});
	standIns.push(standIn);
	return { sockPath: standIn.sockPath, calls, standIn, waitConnected: () => standIn.waitConnected() };
}

const hdrs = (tok: string) => ({ authorization: `Bearer ${tok}`, "content-type": "application/json" });
const post = (url: string, tok: string, body: unknown = {}) =>
	fetch(url, { method: "POST", headers: hdrs(tok), body: JSON.stringify(body) });
async function readJson<T>(res: Response): Promise<T> {
	return (await res.json()) as T;
}

function makeGitWorktree(home: string, wtName: string) {
	const repo = path.join(home, "repo");
	const wtParent = path.join(home, ".airport", "wt", "repo");
	const wt = path.join(wtParent, wtName);
	fs.mkdirSync(repo, { recursive: true });
	fs.mkdirSync(wtParent, { recursive: true });
	const git = (cwd: string, ...args: string[]) => {
		const res = Bun.spawnSync(["git", ...args], {
			cwd,
			env: {
				...process.env,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_AUTHOR_NAME: "t",
				GIT_AUTHOR_EMAIL: "t@t",
				GIT_COMMITTER_NAME: "t",
				GIT_COMMITTER_EMAIL: "t@t",
			},
		});
		if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
	};
	git(repo, "init", "-b", "main");
	fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
	git(repo, "add", ".");
	git(repo, "commit", "-m", "init");
	git(repo, "worktree", "add", "-b", `wt/${wtName}`, wt, "main");
	return { repo, wt };
}

async function putFlight(
	srv: RunningServer,
	towerId: string,
	repo: string,
	id: string,
	terminal: string,
	copyPath: string,
	opts: { custom?: string | null; launched?: number } = {},
) {
	const res = await fetch(`${srv.url}/api/v1/towers/${towerId}/flights/${id}`, {
		method: "PUT",
		headers: hdrs(srv.humanToken),
		body: JSON.stringify({
			id,
			title: id,
			charter: "work",
			repo: { key: repo, label: "repo", main: repo, folder: null },
			effort: "med",
			terminal,
			launched: opts.launched ?? Date.now() - 600_000,
			copy: { kind: "full", path: copyPath, branch: `wt/${id}`, base: "main", custom: opts.custom ?? null },
		}),
	});
	expect(res.status).toBe(200);
}

const isolatedEnv = (home: string, extra: Record<string, string> = {}) => {
	const installDir = path.join(home, "install");
	const tplDir = path.join(installDir, "prompts", "templates");
	fs.mkdirSync(tplDir, { recursive: true });
	fs.writeFileSync(path.join(tplDir, "FLIGHT_TEMPLATE.md"), "# Role\nFlight {{flight}} of {{tower}}\n");
	return {
		AIRPORT_HOME: path.join(home, "airport"),
		AIRPORT_INSTALL_DIR: installDir,
		PI_CODING_AGENT_DIR: path.join(home, ".omp", "agent"),
		...extra,
	};
};

describe("POST /api/v1/machine/towers/{tower_id}/flights/{flight_id}/start", () => {
	test("enforces auth, preconditions, 503 when disconnected, and refuses running or starting flights", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-pre");
		const srv = await startServer(home, isolatedEnv(home));
		const human = srv.humanToken;
		expect((await post(`${srv.url}/api/v1/towers`, human, { id: "tw1", place_key: repo, place_path: repo })).status).toBe(201);
		await putFlight(srv, "tw1", repo, "hawk-1", "t1", wt);
		const pilotTok = (await mintTokenFile(srv, { role: "pilot", tower_id: "tw1", flight_id: "hawk-1", terminal_key: "t1" })).token;
		const otherCtrl = (await mintTokenFile(srv, { role: "controller", tower_id: "tw2", flight_id: null, terminal_key: "controller:tw2" })).token;

		const url = `${srv.url}/api/v1/machine/towers/tw1/flights/hawk-1/start`;
		expect((await fetch(url, { method: "POST" })).status).toBe(401);
		expect((await post(url, pilotTok)).status).toBe(403);
		expect((await post(url, otherCtrl)).status).toBe(403);
		const disc = await post(url, human);
		expect(disc.status).toBe(503);
		expect((await readJson<{ error: string }>(disc)).error).toBe("herdr_unavailable");
		expect((await readJson<{ flights: Array<{ id: string; terminal: string }> }>(await fetch(`${srv.url}/api/v1/towers/tw1/flights`, { headers: hdrs(human) }))).flights).toEqual([
			expect.objectContaining({ id: "hawk-1", terminal: "t1" }),
		]);
		expect(fs.existsSync(wt)).toBe(true);

		const home2 = mkHome();
		const { repo: repo2, wt: wt2 } = makeGitWorktree(home2, "wt-run");
		const standIn = await startStandIn(home2, [
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
			{ address: "t2", state: "live", status: null },
			{ address: "t3", state: "live", status: { app: "omp", state: "idle" } },
		]);
		const srv2 = await startServer(home2, isolatedEnv(home2, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const h2 = srv2.humanToken;
		expect((await post(`${srv2.url}/api/v1/towers`, h2, { id: "tw1", place_key: repo2, place_path: repo2 })).status).toBe(201);
		const endedPlace = fs.mkdtempSync(path.join(home2, "ended-"));
		expect((await post(`${srv2.url}/api/v1/towers`, h2, { id: "tw2", place_key: endedPlace, place_path: endedPlace })).status).toBe(201);
		expect((await post(`${srv2.url}/api/v1/towers/tw2/end`, h2, {})).status).toBe(200);

		const missTower = await post(`${srv2.url}/api/v1/machine/towers/missing/flights/hawk-1/start`, h2);
		expect(missTower.status).toBe(404);
		expect((await readJson<{ message: string }>(missTower)).message).toBe("tower 'missing' not found");
		const missFlight = await post(`${srv2.url}/api/v1/machine/towers/tw1/flights/missing/start`, h2);
		expect(missFlight.status).toBe(404);
		expect((await readJson<{ message: string }>(missFlight)).message).toBe("no flight missing");
		const ended = await post(`${srv2.url}/api/v1/machine/towers/tw2/flights/hawk-1/start`, h2);
		expect(ended.status).toBe(409);
		expect((await readJson<{ message: string }>(ended)).message).toBe("tower 'tw2' has ended");

		await putFlight(srv2, "tw1", repo2, "hawk-1", "t1", wt2);
		await post(`${srv2.url}/api/v1/towers/tw1/sessions`, h2, { key: "tw1/hawk-1@t1", terminal: "t1", run_id: "r1", worktree: wt2 });
		await putFlight(srv2, "tw1", repo2, "owl-2", "t2", wt2, { launched: Date.now() });
		await putFlight(srv2, "tw1", repo2, "jay-3", "t3", wt2);
		await post(`${srv2.url}/api/v1/towers/tw1/sessions`, h2, { key: "tw1/jay-3@t3", terminal: "t3", run_id: "r3", worktree: "" });

		for (const [flightId, term] of [["hawk-1", "t1"], ["owl-2", "t2"], ["jay-3", "t3"]] as const) {
			const res = await post(`${srv2.url}/api/v1/machine/towers/tw1/flights/${flightId}/start`, h2);
			expect(res.status).toBe(409);
			expect((await readJson<{ message: string }>(res)).message).toBe(`flight ${flightId} is already running as ${term}`);
		}
		expect(standIn.calls).toEqual([]);
	}, 15_000);

	test("continues existing standard and custom copies under SettlingGuard, releases tickets, and reports assigned tickets", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-cont");
		const customDir = path.join(home, "custom-copy");
		fs.mkdirSync(customDir, { recursive: true });

		const standIn = await startStandIn(
			home,
			[{ address: "t1", state: "finished" }, { address: "t2", state: "finished" }],
			{ emitEndedOnKill: true },
		);
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		expect((await post(`${srv.url}/api/v1/towers`, human, { id: "tw1", place_key: repo, place_path: repo })).status).toBe(201);
		await putFlight(srv, "tw1", repo, "hawk-1", "t1", wt);
		await putFlight(srv, "tw1", repo, "owl-2", "t2", customDir, { custom: "custom-cmd" });
		const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: "tw1", flight_id: null, terminal_key: "controller:tw1" })).token;
		const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: "tw1", flight_id: "hawk-1", terminal_key: "t1" })).token;
		await post(`${srv.url}/api/v1/towers/tw1/sessions`, human, { key: "tw1/hawk-1@t1", terminal: "t1", run_id: "r1", worktree: wt });

		const held = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, place_label: "r", title: "held", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${held.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${held.id}/updates`, pilot, { state: "claimed", text: "mine" });
		const assigned = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, place_label: "r", title: "assigned", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${assigned.id}/updates`, human, { state: "ready", text: "go" });
		expect((await fetch(`${srv.url}/api/v1/tickets/${assigned.id}/assignment`, { method: "PUT", headers: hdrs(human), body: JSON.stringify({ terminal_key: "t1" }) })).status).toBe(200);

		const res = await post(`${srv.url}/api/v1/machine/towers/tw1/flights/hawk-1/start`, ctrl);
		expect(res.status).toBe(200);
		const body = await readJson<StartFlightResponse>(res);
		expect(body.remade_copy).toBe(false);
		expect(body.released_tickets).toEqual([held.id]);
		expect(body.unclaimed_assigned_tickets).toEqual([assigned.id]);
		expect(body.flight.terminal).toBe("tnew1");
		expect(body.flight.copy.path).toBe(wt);
		expect(body.text).toContain(`started hawk-1 again as tnew1 in ${wt}`);
		expect(body.text).toContain(`Back in the queue: #${held.id}`);
		expect(body.text).toContain(`Assigned to its earlier session and not claimed: #${assigned.id}: assign them again`);

		const runCall = standIn.calls.find(c => c.method === "terminal.run");
		const argv = (runCall?.params?.argv as string[] | undefined) ?? [];
		expect(argv.join(" ")).toContain("--continue");

		const heldView = await readJson<{ ticket: { state: string }; updates: Array<{ text: string }> }>(
			await fetch(`${srv.url}/api/v1/tickets/${held.id}`, { headers: hdrs(human) }),
		);
		expect(heldView.ticket.state).toBe("ready");
		expect(heldView.updates.at(-1)?.text).toBe("the flight was started again");

		const sessions = await readJson<{ sessions: Array<{ key: string; presence: string }> }>(
			await fetch(`${srv.url}/api/v1/towers/tw1/sessions`, { headers: hdrs(human) }),
		);
		expect(sessions.sessions.find(s => s.key === "tw1/hawk-1@t1")?.presence).toBe("ended");

		// Custom copy without .git is probed by folder existence and continued without remaking.
		const customRes = await post(`${srv.url}/api/v1/machine/towers/tw1/flights/owl-2/start`, human);
		expect(customRes.status).toBe(200);
		const customBody = await readJson<StartFlightResponse>(customRes);
		expect(customBody.remade_copy).toBe(false);
		expect(customBody.flight.copy.path).toBe(customDir);
	}, 20_000);

	test("remakes a missing copy before teardown and leaves old state untouched when copy creation fails", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-gone");
		fs.rmSync(wt, { recursive: true, force: true });
		const customWtRoot = path.join(home, "custom-wts");
		fs.mkdirSync(customWtRoot, { recursive: true });

		const standIn = await startStandIn(home, [{ address: "t1", state: "finished" }]);
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		expect((await post(`${srv.url}/api/v1/towers`, human, { id: "tw1", place_key: repo, place_path: repo })).status).toBe(201);
		expect((await fetch(`${srv.url}/api/v1/places`, {
			method: "PUT",
			headers: hdrs(human),
			body: JSON.stringify({ folder: repo, worktree_folder: customWtRoot, extra_paths: [] }),
		})).status).toBe(200);
		await putFlight(srv, "tw1", repo, "hawk-1", "t1", wt);

		const res = await post(`${srv.url}/api/v1/machine/towers/tw1/flights/hawk-1/start`, human);
		expect(res.status).toBe(200);
		const body = await readJson<StartFlightResponse>(res);
		expect(body.remade_copy).toBe(true);
		expect(body.flight.copy.path).not.toBe(wt);
		expect(body.flight.copy.path.startsWith(fs.realpathSync(customWtRoot))).toBe(true);
		expect(fs.existsSync(path.join(body.flight.copy.path, ".git"))).toBe(true);
		expect(body.text).toContain(`Its working copy ${wt} was gone: made ${body.flight.copy.path}; the branches stay in the repository`);
		const runCall = standIn.calls.find(c => c.method === "terminal.run");
		expect(((runCall?.params?.argv as string[] | undefined) ?? []).join(" ")).not.toContain("--continue");

		// Broken repo: make_copy fails before ending terminal or releasing held tickets.
		const brokenRepo = path.join(home, "not-a-repo");
		fs.mkdirSync(brokenRepo, { recursive: true });
		await putFlight(srv, "tw1", brokenRepo, "wren-2", "t2", path.join(home, "missing-wt"));
		const wrenTok = (await mintTokenFile(srv, { role: "pilot", tower_id: "tw1", flight_id: "wren-2", terminal_key: "t2" })).token;
		const tk = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, place_label: "r", title: "keep", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, wrenTok, { state: "claimed", text: "mine" });

		const callsBefore = standIn.calls.length;
		const failRes = await post(`${srv.url}/api/v1/machine/towers/tw1/flights/wren-2/start`, human);
		expect(failRes.status).toBe(500);
		expect(standIn.calls.length).toBe(callsBefore);
		expect((await readJson<{ ticket: { state: string } }>(await fetch(`${srv.url}/api/v1/tickets/${tk.id}`, { headers: hdrs(human) }))).ticket.state).toBe("claimed");
	}, 20_000);

	test("restarts an unplaced live session, and aborts before settle (dropping any remade copy) if ending it fails", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-unplaced");
		const goneWt = path.join(home, "gone-unplaced-wt");
		const standIn = await startStandIn(
			home,
			[
				{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
				{ address: "t2", state: "live", status: { app: "omp", state: "idle" } },
			],
			{ failKill: { terminal: "t2", kind: "unavailable" } },
		);
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		expect((await post(`${srv.url}/api/v1/towers`, human, { id: "tw1", place_key: repo, place_path: repo })).status).toBe(201);
		await putFlight(srv, "tw1", repo, "hawk-1", "t1", wt);
		await post(`${srv.url}/api/v1/towers/tw1/sessions`, human, { key: "tw1/hawk-1@t1", terminal: "t1", run_id: "r1", worktree: repo });
		await putFlight(srv, "tw1", repo, "owl-2", "t2", goneWt);
		const owlTok = (await mintTokenFile(srv, { role: "pilot", tower_id: "tw1", flight_id: "owl-2", terminal_key: "t2" })).token;
		const tk = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, place_label: "r", title: "held", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, owlTok, { state: "claimed", text: "mine" });

		const okRes = await post(`${srv.url}/api/v1/machine/towers/tw1/flights/hawk-1/start`, human);
		expect(okRes.status).toBe(200);
		expect((await readJson<StartFlightResponse>(okRes)).flight.terminal).toBe("tnew1");
		expect((await post(`${srv.url}/api/v1/towers/tw1/sessions`, human, { key: "tw1/owl-2@t2", terminal: "t2", run_id: "r2", worktree: repo })).status).toBe(201);

		const wtRoot = path.join(home, ".airport", "wt", "repo");
		const beforeDirs = new Set(fs.readdirSync(wtRoot));
		const failRes = await post(`${srv.url}/api/v1/machine/towers/tw1/flights/owl-2/start`, human);
		expect(failRes.status).toBe(502);
		const failBody = await readJson<{ error: string; message: string }>(failRes);
		expect(failBody.error).toBe("herdr_error");
		expect(failBody.message).toContain("flight owl-2: terminal t2 could not be ended");
		expect((await readJson<{ ticket: { state: string } }>(await fetch(`${srv.url}/api/v1/tickets/${tk.id}`, { headers: hdrs(human) }))).ticket.state).toBe("claimed");
		expect(new Set(fs.readdirSync(wtRoot))).toEqual(beforeDirs);
		const flightsAfter = await readJson<{ flights: Array<{ id: string; terminal: string }> }>(await fetch(`${srv.url}/api/v1/towers/tw1/flights`, { headers: hdrs(human) }));
		expect(flightsAfter.flights.find(f => f.id === "owl-2")?.terminal).toBe("t2");
	}, 20_000);

	test("refuses a shared worktree before teardown and redacts other-tower names for controller callers", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-shared");
		const repoOther = path.join(home, "other-repo");
		fs.mkdirSync(repoOther, { recursive: true });
		const standIn = await startStandIn(home, [
			{ address: "t1", state: "finished" },
			{ address: "t2", state: "live", status: { app: "omp", state: "idle" } },
			{ address: "t3", state: "live", status: { app: "omp", state: "idle" } },
		]);
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		expect((await post(`${srv.url}/api/v1/towers`, human, { id: "tw1", place_key: repo, place_path: repo })).status).toBe(201);
		expect((await post(`${srv.url}/api/v1/towers`, human, { id: "tw2", place_key: repoOther, place_path: repoOther, repo_label: "secret-tower" })).status).toBe(201);
		await putFlight(srv, "tw1", repo, "hawk-1", "t1", wt);
		await putFlight(srv, "tw2", repoOther, "jay-3", "t3", wt);
		await post(`${srv.url}/api/v1/towers/tw2/sessions`, human, { key: "tw2/jay-3@t3", terminal: "t3", run_id: "r3", worktree: wt });
		const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: "tw1", flight_id: null, terminal_key: "controller:tw1" })).token;

		const ctrlRes = await post(`${srv.url}/api/v1/machine/towers/tw1/flights/hawk-1/start`, ctrl);
		expect(ctrlRes.status).toBe(409);
		const ctrlBody = await readJson<{ message: string }>(ctrlRes);
		expect(ctrlBody.message).toBe(`flight hawk-1: its worktree ${wt} is the worktree of a flight of another tower: bring it to the user`);
		expect(ctrlBody.message).not.toContain("secret-tower");

		const humanRes = await post(`${srv.url}/api/v1/machine/towers/tw1/flights/hawk-1/start`, human);
		expect(humanRes.status).toBe(409);
		expect((await readJson<{ message: string }>(humanRes)).message).toContain("jay-3 of the secret-tower tower (t3)");
		expect(standIn.calls).toEqual([]);
	}, 15_000);

	test("rolls back on launch failure (keeping existing copy, dropping remade copy, preserving back lines) and returns 409 on CAS conflict", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-roll");
		const goneWt = path.join(home, "gone-roll-wt");
		let srv!: RunningServer;
		const standIn = await startStandIn(
			home,
			[{ address: "t1", state: "finished" }, { address: "t2", state: "finished" }, { address: "t3", state: "finished" }],
			{
				failWaitExit: { terminal: "tnew1", exitCode: 1, tail: "crash" },
				onRun: async (_params, address) => {
					if (address === "tnew2") {
						await putFlight(srv, "tw1", repo, "wren-3", "t9", wt);
					}
				},
			},
		);
		srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		expect((await post(`${srv.url}/api/v1/towers`, human, { id: "tw1", place_key: repo, place_path: repo })).status).toBe(201);
		await putFlight(srv, "tw1", repo, "hawk-1", "t1", wt);
		await putFlight(srv, "tw1", repo, "wren-3", "t3", wt);
		const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: "tw1", flight_id: "hawk-1", terminal_key: "t1" })).token;
		const tk = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, place_label: "r", title: "rel", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, pilot, { state: "claimed", text: "mine" });

		const exitRes = await post(`${srv.url}/api/v1/machine/towers/tw1/flights/hawk-1/start`, human);
		expect(exitRes.status).toBe(502);
		const exitBody = await readJson<{ error: string; message: string }>(exitRes);
		expect(exitBody.error).toBe("herdr_error");
		expect(exitBody.message).toContain("flight hawk-1 did not start (exit 1): crash");
		expect(exitBody.message).toContain(`Back in the queue: #${tk.id}`);
		expect(fs.existsSync(wt)).toBe(true);
		expect((await readJson<{ ticket: { state: string } }>(await fetch(`${srv.url}/api/v1/tickets/${tk.id}`, { headers: hdrs(human) }))).ticket.state).toBe("ready");
		const flightsRollback = await readJson<{ flights: Array<{ id: string; terminal: string }> }>(await fetch(`${srv.url}/api/v1/towers/tw1/flights`, { headers: hdrs(human) }));
		expect(flightsRollback.flights.find(f => f.id === "hawk-1")?.terminal).toBe("t1");

		// CAS conflict when flight terminal changes concurrently during launch.
		const casRes = await post(`${srv.url}/api/v1/machine/towers/tw1/flights/wren-3/start`, human);
		expect(casRes.status).toBe(409);
		expect((await readJson<{ message: string }>(casRes)).message).toContain("flight wren-3 was started by another command");

		// Remade copy is dropped when launch exits early (!still_running).
		const home2 = mkHome();
		const { repo: repo2 } = makeGitWorktree(home2, "wt-base2");
		const standIn2 = await startStandIn(home2, [{ address: "t1", state: "finished" }], {
			failWaitExit: { terminal: "tnew1", exitCode: 1, tail: "boom" },
		});
		const srv2 = await startServer(home2, isolatedEnv(home2, { AIRPORT_HERDR_SOCKET: standIn2.sockPath }));
		await standIn2.waitConnected();
		expect((await post(`${srv2.url}/api/v1/towers`, srv2.humanToken, { id: "tw1", place_key: repo2, place_path: repo2 })).status).toBe(201);
		await putFlight(srv2, "tw1", repo2, "owl-2", "t1", goneWt);
		const wtRoot2 = path.join(home2, ".airport", "wt", "repo");
		const before2 = new Set(fs.readdirSync(wtRoot2));
		const dropRes = await post(`${srv2.url}/api/v1/machine/towers/tw1/flights/owl-2/start`, srv2.humanToken);
		expect(dropRes.status).toBe(502);
		expect(new Set(fs.readdirSync(wtRoot2))).toEqual(before2);
	}, 25_000);

	test("serializes concurrent starts for the same flight so one succeeds and the second is refused", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-conc");
		let standInRef!: HerdrStandIn;
		const standIn = await startStandIn(home, [{ address: "t1", state: "finished" }], {
			onRun: (_params, address) => {
				standInRef.sendStarted(address, { app: "omp", state: "idle" });
			},
		});
		standInRef = standIn.standIn;
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		expect((await post(`${srv.url}/api/v1/towers`, human, { id: "tw1", place_key: repo, place_path: repo })).status).toBe(201);
		await putFlight(srv, "tw1", repo, "hawk-1", "t1", wt);

		const [a, b] = await Promise.all([
			post(`${srv.url}/api/v1/machine/towers/tw1/flights/hawk-1/start`, human),
			post(`${srv.url}/api/v1/machine/towers/tw1/flights/hawk-1/start`, human),
		]);
		const [okResp, conflictResp] = a.status === 200 ? [a, b] : [b, a];
		expect(okResp.status).toBe(200);
		expect(conflictResp.status).toBe(409);
		expect((await readJson<{ message: string }>(conflictResp)).message).toBe("flight hawk-1 is already running as tnew1");
		expect(standIn.calls.filter(c => c.method === "terminal.run")).toHaveLength(1);
	}, 15_000);

	test("nests under a live controller, ignores kill failure on finished terminals, keeps remade copy when still_running, and redacts post-wait worktree conflicts", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-parent");
		const standIn = await startStandIn(
			home,
			[
				{ address: "tctrl", state: "live", status: { app: "omp", state: "idle" } },
				{ address: "t1", state: "finished" },
			],
			{ failKill: { terminal: "t1", kind: "unavailable" } },
		);
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		expect((await post(`${srv.url}/api/v1/towers`, human, { id: "tw1", place_key: repo, place_path: repo })).status).toBe(201);
		expect((await fetch(`${srv.url}/api/v1/towers/tw1`, {
			method: "PATCH",
			headers: hdrs(human),
			body: JSON.stringify({ controller: { terminal: "tctrl", tab: "tab1", since: Date.now(), launched: Date.now() } }),
		})).status).toBe(200);
		await putFlight(srv, "tw1", repo, "hawk-1", "t1", wt);

		const okRes = await post(`${srv.url}/api/v1/machine/towers/tw1/flights/hawk-1/start`, human);
		expect(okRes.status).toBe(200);
		const runCall = standIn.calls.find(c => c.method === "terminal.run");
		expect(runCall?.params?.parent).toBe("tctrl");

		// still_running rollback keeps a freshly remade copy on disk.
		const home2 = mkHome();
		const { repo: repo2 } = makeGitWorktree(home2, "wt-still");
		let srv2!: RunningServer;
		const standIn2 = await startStandIn(home2, [{ address: "t1", state: "finished" }], {
			failEndAfterExit: ["tnew1"],
			onRun: async (_params, address) => {
				if (address === "tnew1") {
					await putFlight(srv2, "tw1", repo2, "owl-2", "t9", path.join(home2, "gone-still"));
				}
			},
		});
		srv2 = await startServer(home2, isolatedEnv(home2, { AIRPORT_HERDR_SOCKET: standIn2.sockPath }));
		await standIn2.waitConnected();
		expect((await post(`${srv2.url}/api/v1/towers`, srv2.humanToken, { id: "tw1", place_key: repo2, place_path: repo2 })).status).toBe(201);
		await putFlight(srv2, "tw1", repo2, "owl-2", "t1", path.join(home2, "gone-still"));
		const wtRoot2 = path.join(home2, ".airport", "wt", "repo");
		const before2 = new Set(fs.readdirSync(wtRoot2));
		const stillRes = await post(`${srv2.url}/api/v1/machine/towers/tw1/flights/owl-2/start`, srv2.humanToken);
		expect(stillRes.status).toBe(409);
		const stillBody = await readJson<{ message: string }>(stillRes);
		expect(stillBody.message).toContain("may still run");
		const after2 = fs.readdirSync(wtRoot2).filter(d => !before2.has(d));
		expect(after2).toHaveLength(1);

		// Post-wait continued shared-worktree refusal redacts other-tower label for controller callers.
		const home3 = mkHome();
		const { repo: repo3, wt: wt3 } = makeGitWorktree(home3, "wt-post");
		const otherRepo = path.join(home3, "other-repo");
		fs.mkdirSync(otherRepo, { recursive: true });
		const sharedDir = path.join(home3, "shared-post");
		fs.mkdirSync(sharedDir, { recursive: true });
		const sharedLink = path.join(home3, "shared-post-link");
		fs.symlinkSync(sharedDir, sharedLink);
		let srv3!: RunningServer;
		const standIn3 = await startStandIn(
			home3,
			[
				{ address: "t1", state: "finished" },
				{ address: "t2", state: "live", status: { app: "omp", state: "idle" } },
			],
			{
				onRun: async (_params, address) => {
					await post(`${srv3.url}/api/v1/towers/tw1/sessions`, srv3.humanToken, {
						key: `tw1/hawk-1@${address}`,
						terminal: address,
						run_id: "rnew",
						worktree: sharedDir,
					});
				},
			},
		);
		srv3 = await startServer(home3, isolatedEnv(home3, { AIRPORT_HERDR_SOCKET: standIn3.sockPath }));
		await standIn3.waitConnected();
		const h3 = srv3.humanToken;
		expect((await post(`${srv3.url}/api/v1/towers`, h3, { id: "tw1", place_key: repo3, place_path: repo3 })).status).toBe(201);
		expect((await post(`${srv3.url}/api/v1/towers`, h3, { id: "tw2", place_key: otherRepo, place_path: otherRepo, repo_label: "secret-tower" })).status).toBe(201);
		await putFlight(srv3, "tw1", repo3, "hawk-1", "t1", wt3);
		await putFlight(srv3, "tw2", otherRepo, "jay-2", "t2", sharedLink);
		expect((await post(`${srv3.url}/api/v1/towers/tw2/sessions`, h3, { key: "tw2/jay-2@t2", terminal: "t2", run_id: "r2", worktree: sharedLink })).status).toBe(201);
		const ctrl3 = (await mintTokenFile(srv3, { role: "controller", tower_id: "tw1", flight_id: null, terminal_key: "controller:tw1" })).token;
		const postWaitRes = await post(`${srv3.url}/api/v1/machine/towers/tw1/flights/hawk-1/start`, ctrl3);
		expect(postWaitRes.status).toBe(409);
		const postWaitBody = await readJson<{ message: string }>(postWaitRes);
		expect(postWaitBody.message).toContain("went back into");
		expect(postWaitBody.message).toContain("a flight of another tower");
		expect(postWaitBody.message).not.toContain("secret-tower");
	}, 25_000);
});
