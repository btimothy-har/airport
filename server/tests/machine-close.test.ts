import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { startHerdrStandIn, type HerdrStandIn, type StandInTerminal } from "../../testing/herdr-standin.ts";
import { cleanHostEnv, cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";

type CloseFlightResponse = components["schemas"]["CloseFlightResponse"];

const standIns: HerdrStandIn[] = [];

afterEach(async () => {
	await cleanupTestServers();
	while (standIns.length) await standIns.pop()!.close();
});

interface StandInOpts {
	failKill?: { terminal: string; kind: string };
	notFound?: string[];
	emitEndedOnKill?: boolean;
	onKill?: (terminal: string) => Promise<void> | void;
}
async function startStandIn(home: string, initialTerms: StandInTerminal[], opts: StandInOpts = {}) {
	const calls: Array<{ method: string; terminal?: string }> = [];
	let standIn!: HerdrStandIn;
	standIn = await startHerdrStandIn(home, initialTerms, (req, reply, fail) => {
		const term = typeof req.params?.terminal === "string" ? req.params.terminal : undefined;
		calls.push({ method: req.method, terminal: term });
		if (req.method === "terminal.kill") {
			if (opts.failKill && term === opts.failKill.terminal) {
				fail(opts.failKill.kind, `${term} unavailable`);
			} else if (opts.notFound?.includes(term ?? "")) {
				fail("not_found", "no such terminal");
			} else if (opts.onKill && term) {
				Promise.resolve(opts.onKill(term)).then(() => reply({ address: term, state: "finished", labels: {}, argv: [], cwd: "/w" }));
			} else if (opts.emitEndedOnKill && term) {
				standIn.sendFinished(term, "exited", 0);
				// Let the background Herdr feed process the finished event while terminal.kill is in flight to prove SettlingGuard blocks reconcile_terminal_ended.
				setTimeout(() => reply({ address: term, state: "finished", labels: {}, argv: [], cwd: "/w" }), 150);
			} else {
				reply({ address: term, state: "finished", labels: {}, argv: [], cwd: "/w" });
			}
		} else if (req.method === "terminal.wait") {
			reply({ terminal: term, ended: true, reason: "exit", exit_code: 0, signal: null, status: null, turn: 0 });
		} else if (req.method === "terminal.rm") {
			reply({ removed: term });
		}
	});
	standIns.push(standIn);
	let conn = 1;
	return {
		sockPath: standIn.sockPath,
		calls,
		waitConnected: () => standIn.waitConnected(conn),
		setTerms: async (terms: StandInTerminal[]) => {
			standIn.setNextSnapshot(terms);
			standIn.dropClient();
			await standIn.waitConnected(++conn);
		},
	};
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
			env: cleanHostEnv({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }),
		});
		if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
	};
	git(repo, "init", "-b", "main");
	fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
	git(repo, "add", ".");
	git(repo, "commit", "-m", "init");
	git(repo, "worktree", "add", "-b", `wt/${wtName}`, wt, "main");
	return { repo, wt, git };
}

async function putFlight(srv: RunningServer, towerId: string, repo: string, id: string, terminal: string, copyPath: string, existingFlightId?: string) {
	const url = existingFlightId
		? `${srv.url}/api/v1/towers/${towerId}/flights/${existingFlightId}`
		: `${srv.url}/api/v1/towers/${towerId}/flights`;
	const res = await fetch(url, {
		method: existingFlightId ? "PUT" : "POST",
		headers: hdrs(srv.humanToken),
		body: JSON.stringify({
			callsign: id,
			title: id,
			charter: "work",
			repo: { key: repo, label: "repo", main: repo, folder: null },
			effort: "med",
			terminal,
			launched: Date.now(),
			copy: { kind: "full", path: copyPath, branch: `wt/${id}`, base: "main" },
		}),
	});
	expect(res.status).toBe(existingFlightId ? 200 : 201);
	return (await readJson<{ id: string }>(res)).id;
}
const isolatedEnv = (home: string, extra: Record<string, string> = {}) => ({
	AIRPORT_HOME: path.join(home, "airport"),
	PI_CODING_AGENT_DIR: path.join(home, ".omp", "agent"),
	...extra,
});

describe("POST /api/v1/machine/towers/{tower_id}/flights/{flight_id}/close", () => {
	test("enforces auth, preconditions, 503 when disconnected, and aborts cleanly on end_terminal error", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-fail");
		const srv = await startServer(home, isolatedEnv(home));
		const human = srv.humanToken;
		const tw1Res = await post(`${srv.url}/api/v1/towers`, human, { place_key: repo, folder: repo });
		expect(tw1Res.status).toBe(201);
		const tw1 = (await readJson<{ id: string }>(tw1Res)).id;
		const hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);
		const pilotTok = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: hawkId })).token;
		const otherPlace = fs.mkdtempSync(path.join(home, "other-"));
		const otherTwRes = await post(`${srv.url}/api/v1/towers`, human, { place_key: otherPlace, folder: otherPlace });
		expect(otherTwRes.status).toBe(201);
		const otherTw = (await readJson<{ id: string }>(otherTwRes)).id;
		const otherCtrl = (await mintTokenFile(srv, { role: "controller", tower_id: otherTw, flight_id: null })).token;

		const url = `${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/close`;
		expect((await fetch(url, { method: "POST" })).status).toBe(401);
		expect((await post(url, pilotTok)).status).toBe(403);
		expect((await post(url, otherCtrl)).status).toBe(403);
		const disc = await post(url, human);
		expect(disc.status).toBe(503);
		expect((await readJson<{ error: string }>(disc)).error).toBe("herdr_unavailable");
		expect((await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/hawk-1/close`, human)).status).toBe(400);
		expect((await post(`${srv.url}/api/v1/machine/towers/missing/flights/${hawkId}/close`, human)).status).toBe(404);
		expect((await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/fl_0000000000000000/close`, human)).status).toBe(404);
		const endedPlace = fs.mkdtempSync(path.join(home, "ended-"));
		const tw2Res = await post(`${srv.url}/api/v1/towers`, human, { place_key: endedPlace, folder: endedPlace });
		expect(tw2Res.status).toBe(201);
		const tw2 = (await readJson<{ id: string }>(tw2Res)).id;
		expect((await post(`${srv.url}/api/v1/towers/${tw2}/end`, human, {})).status).toBe(200);
		const ended = await post(`${srv.url}/api/v1/machine/towers/${tw2}/flights/${hawkId}/close`, human);
		expect(ended.status).toBe(409);
		expect((await readJson<{ message: string }>(ended)).message).toBe(`tower '${tw2}' has ended`);

		const home2 = mkHome();
		const { repo: repo2, wt: wt2 } = makeGitWorktree(home2, "wt-err");
		const standIn = await startStandIn(home2, [{ address: "t1", state: "live" }], { failKill: { terminal: "t1", kind: "unavailable" } });
		const srv2 = await startServer(home2, isolatedEnv(home2, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const tw2aRes = await post(`${srv2.url}/api/v1/towers`, srv2.humanToken, { place_key: repo2, folder: repo2 });
		expect(tw2aRes.status).toBe(201);
		const tw2a = (await readJson<{ id: string }>(tw2aRes)).id;
		await standIn.setTerms([{ address: "t1", state: "live", labels: { "airport.tower": tw2a, "airport.flight": "hawk-1" } }]);
		const hawkId2 = await putFlight(srv2, tw2a, repo2, "hawk-1", "t1", wt2);
		const p2 = (await mintTokenFile(srv2, { role: "pilot", tower_id: tw2a, flight_id: hawkId2 })).token;
		const tk = await readJson<{ id: number }>(await post(`${srv2.url}/api/v1/tickets`, srv2.humanToken, { place_key: repo2, place_label: "r", title: "w", body: "b" }));
		await post(`${srv2.url}/api/v1/tickets/${tk.id}/updates`, srv2.humanToken, { state: "ready", text: "go" });
		await post(`${srv2.url}/api/v1/tickets/${tk.id}/updates`, p2, { state: "claimed", text: "c" });

		const failRes = await post(`${srv2.url}/api/v1/machine/towers/${tw2a}/flights/${hawkId2}/close`, srv2.humanToken);
		expect(failRes.status).toBe(502);
		const failBody = await readJson<{ error: string; message: string }>(failRes);
		expect(failBody.error).toBe("herdr_error");
		expect(failBody.message).toContain("flight hawk-1: terminal t1 could not be ended");
		const flightsRes = await fetch(`${srv2.url}/api/v1/towers/${tw2a}/flights`, { headers: hdrs(p2) });
		expect(flightsRes.status).toBe(200);
		expect((await readJson<{ flights: Array<{ id: string; callsign: string }> }>(flightsRes)).flights.map(f => f.callsign)).toEqual(["hawk-1"]);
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
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		const tw1Res = await post(`${srv.url}/api/v1/towers`, human, { place_key: repo, folder: repo });
		expect(tw1Res.status).toBe(201);
		const tw1Id = (await readJson<{ id: string }>(tw1Res.clone())).id;
		await standIn.setTerms([{ address: "t1", state: "live", labels: { "airport.tower": tw1Id, "airport.flight": "hawk-1" } }]);
		const tw1 = (await readJson<{ id: string }>(tw1Res)).id;
		const hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);
		const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: tw1, flight_id: null })).token;
		const pilotMinted = await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: hawkId });
		const pilot = pilotMinted.token;
		const spaceDir = path.join(home, "airport", "spaces", tw1);
		fs.mkdirSync(spaceDir, { recursive: true });
		fs.writeFileSync(path.join(spaceDir, "flight-hawk-1.token"), "x");
		fs.writeFileSync(path.join(spaceDir, "flight-hawk-1.token-id"), "y");
		await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, human, { key: `${tw1}/hawk-1@t1`, terminal: "t1", run_id: "r1", worktree: wt, omp_session_id: "omp-1" });

		const held = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, place_label: "r", title: "held", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${held.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${held.id}/updates`, pilot, { state: "claimed", text: "mine" });

		const assigned = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, place_label: "r", title: "assigned", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${assigned.id}/updates`, human, { state: "ready", text: "go" });
		expect((await fetch(`${srv.url}/api/v1/tickets/${assigned.id}/assignment`, { method: "PUT", headers: hdrs(human), body: JSON.stringify({ flight_id: hawkId }) })).status).toBe(200);

		const res = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/close`, ctrl);
		expect(res.status).toBe(200);
		const body = await readJson<CloseFlightResponse>(res);
		expect(body.callsign).toBe("hawk-1");
		expect(body.flight_id).toMatch(/^fl_[0-9a-f]{16}$/);
		expect(body.released_tickets).toEqual([held.id]);
		expect(body.unclaimed_assigned_tickets).toEqual([assigned.id]);
		expect(body.transcript_path).toBe(transcriptFile);
		expect(body.text).toContain("was removed");
		expect(body.patch_path).toBeTruthy();
		expect(body.patch_path!.startsWith(home)).toBe(true);
		expect(fs.existsSync(body.patch_path!)).toBe(true);
		expect(body.text).toContain(`closed hawk-1 (${hawkId})`);
		expect(body.text).toContain(`Back in the queue: #${held.id}`);
		expect(body.text).toContain(`Assigned to it and not claimed: #${assigned.id}: assign them to another flight`);
		expect(body.text).toContain(body.patch_path!);
		expect(body.text).toContain(transcriptFile);
		expect(fs.existsSync(wt)).toBe(false);
		expect(standIn.calls.some(c => c.method === "terminal.kill" && c.terminal === "t1")).toBe(true);
		expect(standIn.calls.some(c => c.method === "terminal.rm" && c.terminal === "t1")).toBe(true);

		const sessions = await readJson<{ sessions: Array<{ key: string; presence: string; ended_reason?: string }> }>(
			await fetch(`${srv.url}/api/v1/towers/${tw1}/sessions`, { headers: hdrs(human) }),
		);
		const settled = sessions.sessions.find(s => s.key === `${tw1}/hawk-1@t1`);
		expect(settled?.presence).toBe("ended");
		expect(settled?.ended_reason).toBe("closed");

		const heldView = await readJson<{ ticket: { state: string }; updates: Array<{ text: string }> }>(
			await fetch(`${srv.url}/api/v1/tickets/${held.id}`, { headers: hdrs(human) }),
		);
		expect(heldView.ticket.state).toBe("ready");
		expect(heldView.updates.at(-1)?.text).toBe("the flight was closed");
		expect(fs.existsSync(pilotMinted.tokenFile)).toBe(false);
		expect(fs.existsSync(path.join(spaceDir, "flight-hawk-1.token"))).toBe(false);
		expect(fs.existsSync(path.join(spaceDir, "flight-hawk-1.token-id"))).toBe(false);
		expect((await fetch(`${srv.url}/api/v1/towers/${tw1}/flights`, { headers: hdrs(pilot) })).status).toBe(401);
		expect((await readJson<{ flights: unknown[] }>(await fetch(`${srv.url}/api/v1/towers/${tw1}/flights`, { headers: hdrs(human) }))).flights).toEqual([]);
	});

	test("leaves working copy for shared copies, isolates sibling flights, accepts NotFound, and returns 409 on CAS conflict", async () => {
		const home = mkHome();
		const { repo, wt, git } = makeGitWorktree(home, "wt-shared");
		const wtJay = path.join(home, "wt-jay");
		git(repo, "worktree", "add", "-b", "wt/jay-3", wtJay, "main");
		const wtWren = path.join(home, "wt-wren");
		let srv!: RunningServer;
		let tw1 = "";
		let wrenId = "";
		const standIn = await startStandIn(
			home,
			[{ address: "t1", state: "live" }, { address: "t2", state: "live" }, { address: "t3", state: "live" }, { address: "t4", state: "live" }],
			{
				notFound: ["t3"],
				onKill: async term => {
					if (term === "t4") await putFlight(srv, tw1, repo, "wren-4", "t9", wtWren, wrenId);
				},
			},
		);
		srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		const tw1Res = await post(`${srv.url}/api/v1/towers`, human, { place_key: repo, folder: repo });
		expect(tw1Res.status).toBe(201);
		tw1 = (await readJson<{ id: string }>(tw1Res)).id;
		await standIn.setTerms([
			{ address: "t1", state: "live", labels: { "airport.tower": tw1, "airport.flight": "hawk-1" } },
			{ address: "t2", state: "live", labels: { "airport.tower": tw1, "airport.flight": "owl-2" } },
			{ address: "t3", state: "live", labels: { "airport.tower": tw1, "airport.flight": "jay-3" } },
			{ address: "t4", state: "live", labels: { "airport.tower": tw1, "airport.flight": "wren-4" } },
		]);
		const hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);
		const owlId = await putFlight(srv, tw1, repo, "owl-2", "t2", wt);
		const jayId = await putFlight(srv, tw1, repo, "jay-3", "t3", wtJay);
		wrenId = await putFlight(srv, tw1, repo, "wren-4", "t4", wtWren);
		const owlTok = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: owlId })).token;
		const wrenTok = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: wrenId })).token;
		await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, human, { key: `${tw1}/owl-2@t2`, terminal: "t2", run_id: "r2", worktree: wt });
		const owlTk = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, place_label: "r", title: "owl", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${owlTk.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${owlTk.id}/updates`, owlTok, { state: "claimed", text: "owl" });

		const shared = await readJson<CloseFlightResponse>(await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/close`, human));
		expect(shared.patch_path).toBeUndefined();
		expect(shared.transcript_path).toBeUndefined();
		expect(shared.text).toContain("owl-2 (t2) works there");
		expect(fs.existsSync(wt)).toBe(true);
		// E11: reusing hawk-1 and closing by callsign through the machine route targets only the new open flight.
		const firstClosedAt = (
			await readJson<{ flights: Array<{ id: string; closed_at: number | null }> }>(
				await fetch(`${srv.url}/api/v1/towers/${tw1}/flights?include_closed=true`, { headers: hdrs(human) }),
			)
		).flights.find(f => f.id === shared.flight_id)?.closed_at;
		expect(typeof firstClosedAt).toBe("number");
		const hawkId2 = await putFlight(srv, tw1, repo, "hawk-1", "t5", wt);
		const reusedCloseRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId2}/close`, human);
		expect(reusedCloseRes.status).toBe(200);
		const reusedClose = await readJson<CloseFlightResponse>(reusedCloseRes);
		expect(reusedClose.callsign).toBe("hawk-1");
		expect(reusedClose.flight_id).not.toBe(shared.flight_id);
		const allHawk = (
			await readJson<{ flights: Array<{ id: string; callsign: string; status: string; closed_at: number | null }> }>(
				await fetch(`${srv.url}/api/v1/towers/${tw1}/flights?include_closed=true`, { headers: hdrs(human) }),
			)
		).flights.filter(f => f.callsign === "hawk-1");
		expect(allHawk).toHaveLength(2);
		expect(allHawk.find(f => f.id === shared.flight_id)?.closed_at).toBe(firstClosedAt);
		expect(allHawk.find(f => f.id === reusedClose.flight_id)?.status).toBe("closed");
		expect((await fetch(`${srv.url}/api/v1/towers/${tw1}/flights`, { headers: hdrs(owlTok) })).status).toBe(200);
		expect((await readJson<{ ticket: { state: string } }>(await fetch(`${srv.url}/api/v1/tickets/${owlTk.id}`, { headers: hdrs(human) }))).ticket.state).toBe("claimed");
		const owlSess = (await readJson<{ sessions: Array<{ key: string; presence: string }> }>(await fetch(`${srv.url}/api/v1/towers/${tw1}/sessions`, { headers: hdrs(human) }))).sessions.find(s => s.key === `${tw1}/owl-2@t2`);
		expect(owlSess?.presence).not.toBe("ended");

		const notFoundClose = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${jayId}/close`, human);
		expect(notFoundClose.status).toBe(200);
		expect(fs.existsSync(wtJay)).toBe(false);

		const cas = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${wrenId}/close`, human);
		expect(cas.status).toBe(409);
		expect((await readJson<{ error: string; message: string }>(cas)).error).toBe("conflict");
		expect((await fetch(`${srv.url}/api/v1/towers/${tw1}/flights`, { headers: hdrs(wrenTok) })).status).toBe(200);
	});
});
