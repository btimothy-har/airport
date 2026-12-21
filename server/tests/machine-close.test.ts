import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";

type CloseFlightResponse = components["schemas"]["CloseFlightResponse"];
type StandInTerm = { address: string; state: "live" | "finished" };

const servers: net.Server[] = [];
const sockets: net.Socket[] = [];

afterEach(async () => {
	await cleanupTestServers();
	while (sockets.length) sockets.pop()!.destroy();
	while (servers.length) {
		const closed = Promise.withResolvers<void>();
		servers.pop()!.close(() => closed.resolve());
		await closed.promise;
	}
});

interface StandInOpts {
	failKill?: { terminal: string; kind: string };
	notFound?: string[];
	emitEndedOnKill?: boolean;
}

async function startStandIn(home: string, initialTerms: StandInTerm[], opts: StandInOpts = {}) {
	const sockPath = path.join(home, "herdr.sock");
	const connected = Promise.withResolvers<void>();
	const calls: Array<{ method: string; terminal?: string }> = [];
	const wire = initialTerms.map(t => ({ labels: {}, argv: [], cwd: "/w", ...t }));
	let subSocket: net.Socket | null = null;
	let seq = 1;

	const standIn = net.createServer(socket => {
		sockets.push(socket);
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk.toString();
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) continue;
				const req = JSON.parse(line) as { id: number; method: string; params?: { terminal?: string } };
				const term = req.params?.terminal;
				calls.push({ method: req.method, terminal: term });
				const reply = (result: unknown) => socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
				const fail = (kind: string, message: string) =>
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message, data: { kind } } })}\n`);
				if (req.method === "hello") {
					reply({ generation: 1, core: { id: "c1", name: "standin" } });
				} else if (req.method === "events.subscribe") {
					subSocket = socket;
					reply({ seq, terminals: wire });
					connected.resolve();
				} else if (req.method === "terminal.kill") {
					if (opts.failKill && term === opts.failKill.terminal) {
						fail(opts.failKill.kind, `${term} unavailable`);
					} else if (opts.notFound?.includes(term ?? "")) {
						fail("not_found", "no such terminal");
					} else {
						if (opts.emitEndedOnKill && subSocket && term) {
							subSocket.write(`${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: ++seq, terminal: term, type: "terminal.ended", data: {} } })}\n`);
							// Let the background Herdr feed process terminal.ended while terminal.kill is still in flight to prove SettlingGuard blocks reconcile_terminal_ended.
							setTimeout(() => reply({ address: term, state: "finished", labels: {}, argv: [], cwd: "/w" }), 150);
						} else {
							reply({ address: term, state: "finished", labels: {}, argv: [], cwd: "/w" });
						}
					}
				} else if (req.method === "terminal.wait") {
					reply({ terminal: term, ended: true, reason: "exit", exit_code: 0, signal: null, status: null, turn: 0 });
				} else if (req.method === "terminal.rm") {
					reply({ removed: term });
				}
			}
		});
	});
	servers.push(standIn);
	const listening = Promise.withResolvers<void>();
	standIn.once("error", listening.reject);
	standIn.listen(sockPath, listening.resolve);
	await listening.promise;
	return { sockPath, calls, waitConnected: () => connected.promise };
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
			env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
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

async function putFlight(srv: RunningServer, towerId: string, repo: string, id: string, terminal: string, copyPath: string, custom: string | null = null) {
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
			launched: Date.now(),
			copy: { kind: "full", path: copyPath, branch: `wt/${id}`, base: "main", custom },
		}),
	});
	expect(res.status).toBe(200);
}

describe("POST /api/v1/machine/towers/{tower_id}/flights/{flight_id}/close", () => {
	test("enforces auth, preconditions, 503 when disconnected, and aborts cleanly on end_terminal error", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-fail");
		const srv = await startServer(home);
		const human = srv.humanToken;
		expect((await post(`${srv.url}/api/v1/towers`, human, { id: "tw1", place_key: repo, place_path: repo })).status).toBe(201);
		await putFlight(srv, "tw1", repo, "hawk-1", "t1", wt);
		const pilotTok = (await mintTokenFile(srv, { role: "pilot", tower_id: "tw1", flight_id: "hawk-1", terminal_key: "t1" })).token;
		const otherCtrl = (await mintTokenFile(srv, { role: "controller", tower_id: "tw2", flight_id: null, terminal_key: "controller:tw2" })).token;

		const url = `${srv.url}/api/v1/machine/towers/tw1/flights/hawk-1/close`;
		expect((await fetch(url, { method: "POST" })).status).toBe(401);
		expect((await post(url, pilotTok)).status).toBe(403);
		expect((await post(url, otherCtrl)).status).toBe(403);
		const disc = await post(url, human);
		expect(disc.status).toBe(503);
		expect((await readJson<{ error: string }>(disc)).error).toBe("herdr_unavailable");
		expect((await post(`${srv.url}/api/v1/machine/towers/missing/flights/hawk-1/close`, human)).status).toBe(404);
		expect((await post(`${srv.url}/api/v1/machine/towers/tw1/flights/missing/close`, human)).status).toBe(404);
		const endedPlace = fs.mkdtempSync(path.join(home, "ended-"));
		expect((await post(`${srv.url}/api/v1/towers`, human, { id: "tw2", place_key: endedPlace, place_path: endedPlace })).status).toBe(201);
		expect((await post(`${srv.url}/api/v1/towers/tw2/end`, human, {})).status).toBe(200);
		const ended = await post(`${srv.url}/api/v1/machine/towers/tw2/flights/hawk-1/close`, human);
		expect(ended.status).toBe(409);
		expect((await readJson<{ message: string }>(ended)).message).toBe("tower 'tw2' has ended");

		const home2 = mkHome();
		const { repo: repo2, wt: wt2 } = makeGitWorktree(home2, "wt-err");
		const standIn = await startStandIn(home2, [{ address: "t1", state: "live" }], { failKill: { terminal: "t1", kind: "unavailable" } });
		const srv2 = await startServer(home2, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
		await standIn.waitConnected();
		expect((await post(`${srv2.url}/api/v1/towers`, srv2.humanToken, { id: "tw1", place_key: repo2, place_path: repo2 })).status).toBe(201);
		await putFlight(srv2, "tw1", repo2, "hawk-1", "t1", wt2);
		const p2 = (await mintTokenFile(srv2, { role: "pilot", tower_id: "tw1", flight_id: "hawk-1", terminal_key: "t1" })).token;
		const tk = await readJson<{ id: number }>(await post(`${srv2.url}/api/v1/tickets`, srv2.humanToken, { place_key: repo2, place_label: "r", title: "w", body: "b" }));
		await post(`${srv2.url}/api/v1/tickets/${tk.id}/updates`, srv2.humanToken, { state: "ready", text: "go" });
		await post(`${srv2.url}/api/v1/tickets/${tk.id}/updates`, p2, { state: "claimed", text: "c" });

		const failRes = await post(`${srv2.url}/api/v1/machine/towers/tw1/flights/hawk-1/close`, srv2.humanToken);
		expect(failRes.status).toBe(502);
		const failBody = await readJson<{ error: string; message: string }>(failRes);
		expect(failBody.error).toBe("herdr_error");
		expect(failBody.message).toContain("flight hawk-1: terminal t1 could not be ended");
		const flightsRes = await fetch(`${srv2.url}/api/v1/towers/tw1/flights`, { headers: hdrs(p2) });
		expect(flightsRes.status).toBe(200);
		expect((await readJson<{ flights: Array<{ id: string }> }>(flightsRes)).flights.map(f => f.id)).toEqual(["hawk-1"]);
		expect((await readJson<{ ticket: { state: string } }>(await fetch(`${srv2.url}/api/v1/tickets/${tk.id}`, { headers: hdrs(srv2.humanToken) }))).ticket.state).toBe("claimed");
		expect(fs.existsSync(wt2)).toBe(true);
	}, 15_000);

	test("ends terminal under SettlingGuard, revokes token, releases tickets, deletes flight, saves patch, and returns transcript & assigned tickets", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-ok");
		fs.writeFileSync(path.join(wt, "dirty.txt"), "unsaved\n");
		const sessionsDir = path.join(home, ".omp", "agent", "sessions", "proj");
		fs.mkdirSync(sessionsDir, { recursive: true });
		const transcriptFile = path.join(sessionsDir, "2026-12-21T00-00-00-000Z_omp-1.jsonl");
		fs.writeFileSync(transcriptFile, "{}\n");

		const standIn = await startStandIn(home, [{ address: "t1", state: "live" }], { emitEndedOnKill: true });
		const srv = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
		await standIn.waitConnected();
		const human = srv.humanToken;
		expect((await post(`${srv.url}/api/v1/towers`, human, { id: "tw1", place_key: repo, place_path: repo })).status).toBe(201);
		await putFlight(srv, "tw1", repo, "hawk-1", "t1", wt);
		const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: "tw1", flight_id: null, terminal_key: "controller:tw1" })).token;
		const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: "tw1", flight_id: "hawk-1", terminal_key: "t1" })).token;
		await post(`${srv.url}/api/v1/towers/tw1/sessions`, human, { key: "tw1/hawk-1@t1", terminal: "t1", run_id: "r1", worktree: wt, omp_session_id: "omp-1" });

		const held = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, place_label: "r", title: "held", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${held.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${held.id}/updates`, pilot, { state: "claimed", text: "mine" });

		const assigned = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, place_label: "r", title: "assigned", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${assigned.id}/updates`, human, { state: "ready", text: "go" });
		expect((await fetch(`${srv.url}/api/v1/tickets/${assigned.id}/assignment`, { method: "PUT", headers: hdrs(human), body: JSON.stringify({ terminal_key: "t1" }) })).status).toBe(200);

		const res = await post(`${srv.url}/api/v1/machine/towers/tw1/flights/hawk-1/close`, ctrl);
		expect(res.status).toBe(200);
		const body = await readJson<CloseFlightResponse>(res);
		expect(body.flight_id).toBe("hawk-1");
		expect(body.released_tickets).toEqual([held.id]);
		expect(body.unclaimed_assigned_tickets).toEqual([assigned.id]);
		expect(body.transcript_path).toBe(transcriptFile);
		expect(body.text).toContain("was removed");
		expect(body.patch_path).toBeTruthy();
		expect(body.patch_path!.startsWith(home)).toBe(true);
		expect(fs.existsSync(body.patch_path!)).toBe(true);
		expect(body.text).toContain("closed hawk-1");
		expect(body.text).toContain(`Back in the queue: #${held.id}`);
		expect(body.text).toContain(`#${assigned.id}`);
		expect(body.text).toContain(body.patch_path!);
		expect(body.text).toContain(transcriptFile);
		expect(fs.existsSync(wt)).toBe(false);
		expect(standIn.calls.some(c => c.method === "terminal.kill" && c.terminal === "t1")).toBe(true);
		expect(standIn.calls.some(c => c.method === "terminal.rm" && c.terminal === "t1")).toBe(true);

		const sessions = await readJson<{ sessions: Array<{ key: string; presence: string; ended_reason?: string }> }>(
			await fetch(`${srv.url}/api/v1/towers/tw1/sessions`, { headers: hdrs(human) }),
		);
		const settled = sessions.sessions.find(s => s.key === "tw1/hawk-1@t1");
		expect(settled?.presence).toBe("ended");
		expect(settled?.ended_reason).toBe("process_gone");

		const heldView = await readJson<{ ticket: { state: string }; updates: Array<{ text: string }> }>(
			await fetch(`${srv.url}/api/v1/tickets/${held.id}`, { headers: hdrs(human) }),
		);
		expect(heldView.ticket.state).toBe("ready");
		expect(heldView.updates.at(-1)?.text).toBe("the flight was closed");
		expect((await fetch(`${srv.url}/api/v1/towers/tw1/flights`, { headers: hdrs(pilot) })).status).toBe(401);
		expect((await readJson<{ flights: unknown[] }>(await fetch(`${srv.url}/api/v1/towers/tw1/flights`, { headers: hdrs(human) }))).flights).toEqual([]);
	});

	test("leaves working copy in place for shared worktree and custom copy, and accepts NotFound terminal", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-shared");
		const customDir = path.join(home, "custom-copy");
		fs.mkdirSync(customDir, { recursive: true });
		const standIn = await startStandIn(
			home,
			[{ address: "t1", state: "live" }, { address: "t2", state: "live" }, { address: "t3", state: "live" }],
			{ notFound: ["t3"] },
		);
		const srv = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
		await standIn.waitConnected();
		const human = srv.humanToken;
		expect((await post(`${srv.url}/api/v1/towers`, human, { id: "tw1", place_key: repo, place_path: repo })).status).toBe(201);
		await putFlight(srv, "tw1", repo, "hawk-1", "t1", wt);
		await putFlight(srv, "tw1", repo, "owl-2", "t2", wt);
		await putFlight(srv, "tw1", repo, "jay-3", "t3", customDir, "custom-cmd");
		await post(`${srv.url}/api/v1/towers/tw1/sessions`, human, { key: "tw1/owl-2@t2", terminal: "t2", run_id: "r2", worktree: wt });

		const shared = await readJson<CloseFlightResponse>(await post(`${srv.url}/api/v1/machine/towers/tw1/flights/hawk-1/close`, human));
		expect(shared.patch_path).toBeUndefined();
		expect(shared.transcript_path).toBeUndefined();
		expect(shared.text).toContain("owl-2 (t2) works there");
		expect(fs.existsSync(wt)).toBe(true);

		const custom = await readJson<CloseFlightResponse>(await post(`${srv.url}/api/v1/machine/towers/tw1/flights/jay-3/close`, human));
		expect(custom.patch_path).toBeUndefined();
		expect(custom.text).toContain(`Its working copy stays at ${customDir}: its place has no clean command`);
		expect(fs.existsSync(customDir)).toBe(true);
	});
});
