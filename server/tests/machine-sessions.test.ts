import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

afterEach(cleanupTestServers);

function makeFlight(id: string, title: string, terminal: string, repo: string) {
	return {
		callsign: id,
		title,
		charter: "scope",
		repo: { key: repo, label: "repo-a", main: repo },
		terminal,
		launched: 1_734_700_000_000,
		copy: { kind: "full" as const, path: `${repo}-wt-${id}`, branch: `wt/${id}`, base: "main" },
	};
}

async function createFlight(baseUrl: string, token: string, towerId: string, body: Record<string, unknown>): Promise<{ id: string }> {
	const r = await fetch(`${baseUrl}/api/v1/towers/${towerId}/flights`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(r.status).toBe(201);
	return (await r.json()) as { id: string };
}

async function listSessionsHttp(baseUrl: string, token: string, towerId: string, params: Record<string, string | number> = {}) {
	const qs = new URLSearchParams();
	for (const [k, v] of Object.entries(params)) qs.set(k, String(v));
	const q = qs.toString();
	const r = await fetch(`${baseUrl}/api/v1/machine/towers/${towerId}/sessions${q ? `?${q}` : ""}`, {
		headers: { authorization: `Bearer ${token}` },
	});
	return { status: r.status, body: (await r.json()) as { sessions: Array<{ name: string; flight_id?: string | null; kind: string; tower_id: string; title: string; held_tickets: number[]; session_file?: string }>; more: number; text: string } };
}

function writeTranscript(dir: string, filename: string, firstLine: string): string {
	fs.mkdirSync(dir, { recursive: true });
	const full = path.join(dir, filename);
	fs.writeFileSync(full, `${firstLine}\n`);
	return full;
}

describe("GET /api/v1/machine/towers/{tower_id}/sessions", () => {
	test("an empty tower returns no earlier sessions even when Herdr is disconnected", async () => {
		const home = mkHome();
		const repo = path.join(home, "repo-a");
		fs.mkdirSync(repo, { recursive: true });
		const srv = await startServer(home);
		const client = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const tower = await client.agents.createTower({ place_key: repo, folder: repo, label: "repo-a" });

		expect(await client.machine.listSessions(tower.id)).toEqual({ sessions: [], more: 0, text: "no earlier sessions" });
		const byId = await listSessionsHttp(srv.url, srv.humanToken, tower.id, { flight_id: "fl_0000000000000000" });
		expect(byId.status).toBe(200);
		expect(byId.body).toEqual({
			sessions: [],
			more: 0,
			text: "no earlier sessions",
		});
		expect((await listSessionsHttp(srv.url, srv.humanToken, tower.id, { flight: "f1" })).status).toBe(400);
		expect((await listSessionsHttp(srv.url, srv.humanToken, tower.id, { flight_id: "f1" })).status).toBe(400);
	});

	test("lists active and ended same-folder towers, classifies all kinds, sorts newest first, filters, limits, and shows holds", async () => {
		const home = mkHome();
		const [repoA, repoB, airportHome, ompDir] = ["repo-a", "repo-b", "airport-home", "omp-agent"].map(d => path.join(home, d));
		fs.mkdirSync(repoA, { recursive: true });
		fs.mkdirSync(repoB, { recursive: true });
		const srv = await startServer(home, { AIRPORT_HOME: airportHome, PI_CODING_AGENT_DIR: ompDir });
		const client = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });

		const oldTower = await client.agents.createTower({ place_key: repoA, folder: repoA, label: "repo-a" });
		const f0 = await createFlight(srv.url, srv.humanToken, oldTower.id, makeFlight("f0", "Old", "t0", repoA));
		await client.agents.registerSession(oldTower.id, { key: `${oldTower.id}/f0@t0`, terminal: "t0", omp_session_id: "omp-closed", worktree: `${repoA}-wt-f0` });
		await client.agents.deleteFlight(oldTower.id, f0.id);
		await client.agents.endTower(oldTower.id);

		const newTower = await client.agents.createTower({
			place_key: repoA,
			folder: repoA,
			label: "repo-a",
			workspace_id: "sp_attached",
		});
		const otherTower = await client.agents.createTower({ place_key: repoB, folder: repoB, label: "repo-b" });
		const f1 = await createFlight(srv.url, srv.humanToken, newTower.id, makeFlight("f1", "Active task", "t2", repoA));
		await client.agents.registerSession(newTower.id, { key: `${newTower.id}/f1@t1`, terminal: "t1", run_id: "r1", omp_session_id: "omp-earlier" });
		await client.agents.registerSession(newTower.id, { key: `${newTower.id}/f1@t2`, terminal: "t2", run_id: "r2", omp_session_id: "omp-listed", worktree: `${repoA}-wt-f1` });
		await createFlight(srv.url, srv.humanToken, otherTower.id, makeFlight("fx", "Other", "tx", repoB));
		await client.agents.registerSession(otherTower.id, { key: `${otherTower.id}/fx@tx`, terminal: "tx", omp_session_id: "omp-other" });

		const tClosed = writeTranscript(path.join(ompDir, "sessions", "p"), "2026-12-21T08-00-00-000Z_omp-closed.jsonl", JSON.stringify({ type: "title", title: "Old\u200Bwork" }));
		const tEarlier = writeTranscript(path.join(ompDir, "sessions", "p"), "2026-12-21T09-00-00-000Z_omp-earlier.jsonl", JSON.stringify({ type: "title", title: "Earlier work" }));
		const tListed = writeTranscript(path.join(ompDir, "sessions", "p"), "2026-12-21T11-00-00-000Z_omp-listed.jsonl", JSON.stringify({ type: "title", title: "Ignored" }));
		const tCtrl = writeTranscript(path.join(airportHome, "spaces", newTower.id, "sessions"), "2026-12-21T10-00-00-000Z_ctrl1.jsonl", JSON.stringify({ type: "session" }));

		const pilotF1 = await mintTokenFile(srv, { role: "pilot", tower_id: newTower.id, flight_id: f1.id });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilotF1.tokenFile });
		const tkClaimed = await client.tickets.create({ place_key: repoA, place_label: "repo-a", title: "Claimed", body: "b" });
		await client.tickets.postUpdate(tkClaimed.id, { state: "ready", text: "ready" });
		await pilotClient.tickets.postUpdate(tkClaimed.id, { state: "claimed", text: "taking" });
		const tkBlocked = await client.tickets.create({ place_key: repoA, place_label: "repo-a", title: "Blocked", body: "b" });
		await client.tickets.postUpdate(tkBlocked.id, { state: "ready", text: "ready" });
		await pilotClient.tickets.postUpdate(tkBlocked.id, { state: "claimed", text: "taking" });
		await pilotClient.tickets.postUpdate(tkBlocked.id, { state: "blocked", text: "waiting" });

		// A controller PATCHing its mutable folder to another tower's path cannot read that tower's sessions.
		const ownCtrl = await mintTokenFile(srv, { role: "controller", tower_id: newTower.id, flight_id: null });
		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ownCtrl.tokenFile });
		await ctrlClient.agents.updateTower(newTower.id, { space_folder: repoB });

		const snapFs = () => [
			fs.existsSync(path.join(home, "airport.db")) ? fs.readFileSync(path.join(home, "airport.db")) : null,
			fs.existsSync(path.join(home, "airport.db-wal")) ? fs.readFileSync(path.join(home, "airport.db-wal")) : null,
			fs.readdirSync(path.join(ompDir, "sessions", "p")).sort(),
			fs.readdirSync(path.join(airportHome, "spaces", newTower.id, "sessions")).sort(),
		];
		const before = snapFs();
		const res = await ctrlClient.machine.listSessions(newTower.id);
		expect(snapFs()).toEqual(before);
		expect(res.more).toBe(0);
		expect(res.sessions.map(s => [s.name, s.kind, s.tower_id, s.title, s.held_tickets])).toEqual([
			["f1", "listed", newTower.id, "Active task", [tkClaimed.id]],
			["controller", "controller", newTower.id, "repo-a", []],
			["f1", "earlier", newTower.id, "Earlier work", []],
			["f0", "closed", oldTower.id, "Oldwork", []],
		]);
		expect(res.sessions.map(s => s.session_file)).toEqual([tListed, tCtrl, tEarlier, tClosed]);
		expect(res.text).toContain("Earlier sessions of the repo-a tower's folder, newest first");
		expect(res.text).toContain(`- f1 (${f1.id}) [listed] Active task\n  workspace sp_attached, terminal t2, worktree ${repoA}-wt-f1`);
		expect(res.text).toContain(`  omp session omp-listed\n  session file ${tListed}\n  holds #${tkClaimed.id} claimed`);
		expect(res.text).toContain(`- controller [controller] repo-a\n  workspace sp_attached`);
		expect(res.text).toContain(`- f0 (${f0.id}) [closed] Oldwork\n  workspace ${oldTower.id}, terminal t0, worktree ${repoA}-wt-f0`);
		expect(res.text).toContain("  started ");
		expect(res.text).not.toContain(`#${tkBlocked.id}`);
		expect((await listSessionsHttp(srv.url, srv.humanToken, newTower.id, { flight_id: "" })).body.sessions).toHaveLength(4);
		expect((await listSessionsHttp(srv.url, srv.humanToken, newTower.id, { limit: 50 })).body.sessions).toHaveLength(4);
		expect((await listSessionsHttp(srv.url, srv.humanToken, newTower.id, { flight_id: "controller" })).body.sessions.map(s => s.kind)).toEqual(["controller"]);
		const limited = (await listSessionsHttp(srv.url, srv.humanToken, newTower.id, { flight_id: f1.id, limit: 1 })).body;
		expect(limited.sessions.map(s => s.kind)).toEqual(["listed"]);
		expect(limited.more).toBe(1);
		expect(limited.text).toContain("1 more: name a flight or raise the limit");
		const missing = await listSessionsHttp(srv.url, srv.humanToken, newTower.id, { flight_id: "fl_0000000000000000" });
		expect(missing.status).toBe(200);
		expect(missing.body).toEqual({
			sessions: [],
			more: 0,
			text: "no earlier session of fl_0000000000000000",
		});
	});

	test("enforces query validation, unknown tower 404, and caller token authorization", async () => {
		const home = mkHome();
		const repo = path.join(home, "repo-a");
		fs.mkdirSync(repo, { recursive: true });
		const srv = await startServer(home);
		const client = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const tower = await client.agents.createTower({ place_key: repo, folder: repo, label: "repo-a" });

		for (const bad of ["0", "51", "-1", "abc"]) {
			const r = await fetch(`${srv.url}/api/v1/machine/towers/${tower.id}/sessions?limit=${bad}`, {
				headers: { authorization: `Bearer ${srv.humanToken}` },
			});
			expect(r.status, `limit=${bad}`).toBe(400);
			expect(await r.json()).toMatchObject({ error: "bad_request", message: "sessions needs a limit of 1 to 50" });
		}
		expect((await fetch(`${srv.url}/api/v1/machine/towers/tw_missing/sessions`, { headers: { authorization: `Bearer ${srv.humanToken}` } })).status).toBe(404);

		const otherTower = await client.agents.createTower({ place_key: `${repo}-other`, folder: `${repo}-other`, label: "other" });
		const f1 = await createFlight(srv.url, srv.humanToken, tower.id, makeFlight("f1", "Task", "t1", repo));
		const ownCtrl = (await mintTokenFile(srv, { role: "controller", tower_id: tower.id, flight_id: null })).token;
		const otherCtrl = (await mintTokenFile(srv, { role: "controller", tower_id: otherTower.id, flight_id: null })).token;
		const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: f1.id })).token;
		for (const [label, token, status] of [
			["unauth", undefined, 401],
			["human", srv.humanToken, 200],
			["ownController", ownCtrl, 200],
			["otherController", otherCtrl, 403],
			["pilot", pilot, 403],
		] as const) {
			const r = await fetch(`${srv.url}/api/v1/machine/towers/${tower.id}/sessions`, {
				headers: token ? { authorization: `Bearer ${token}` } : {},
			});
			expect(r.status, label).toBe(status);
		}
	});
});
