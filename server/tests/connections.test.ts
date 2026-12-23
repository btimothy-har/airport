import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";

interface ConnectionRecord {
	connection_id: number;
	token_id: string;
	role: "human" | "controller" | "pilot";
	tower_id: string | null;
	flight_id: string | null;
	terminal_key: string | null;
	session_key: string | null;
	connected_at: number;
}

interface ConnectionListResponse {
	connections: ConnectionRecord[];
}

interface MintResp {
	token_id: string;
	token_file: string;
	role: "human" | "controller" | "pilot";
	terminal_key: string | null;
}

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];
const aborters: AbortController[] = [];

afterEach(async () => {
	while (aborters.length) aborters.pop()!.abort();
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Best-effort cleanup.
		}
	}
	while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

async function startServer() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-conn-"));
	temps.push(home);
	const urlFile = path.join(home, "server.url");
	const proc = Bun.spawn([BIN, "serve"], {
		env: testServerEnv(home),
		stdout: "pipe",
		stderr: "pipe",
	});
	procs.push(proc);
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (url) {
				try {
					if ((await fetch(`${url}/api/v1/health`)).ok) {
						const humanToken = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, humanToken, home };
					}
				} catch {
					// Server not accepting yet.
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20);
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });
const jsonBearer = (tok: string) => ({ "content-type": "application/json", authorization: `Bearer ${tok}` });

async function mkTower(url: string, humanTok: string, slug: string): Promise<string> {
	const res = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: jsonBearer(humanTok),
		body: JSON.stringify({ place_key: `/work/r-${slug}`, folder: `/work/p-${slug}` }),
	});
	expect(res.status).toBe(201);
	const { id } = (await res.json()) as { id: string };
	return id;
}

async function mkFlight(url: string, humanTok: string, towerId: string, callsign: string, terminal: string) {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/flights/${callsign}`, {
		method: "PUT",
		headers: jsonBearer(humanTok),
		body: JSON.stringify({
			callsign, title: callsign, charter: "c", terminal, launched: 1000,
			repo: { key: `/work/${towerId}`, label: "repo", main: `/work/${towerId}` },
			copy: { kind: "full", path: `/work/${towerId}/wt-${callsign}`, branch: `wt/${callsign}`, base: "main" },
		}),
	});
	expect(res.status).toBe(200);
	const { id } = (await res.json()) as { id: string };
	return id;
}

async function mint(url: string, adminTok: string, body: Record<string, unknown>) {
	const res = await fetch(`${url}/api/v1/tokens`, {
		method: "POST",
		headers: jsonBearer(adminTok),
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(201);
	const data = (await res.json()) as MintResp;
	const raw = fs.readFileSync(data.token_file, "utf8").trim();
	return { tokenId: data.token_id, raw };
}

async function listConnections(url: string, tok: string, towerId: string) {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/connections`, { headers: bearer(tok) });
	const body = (await res.json()) as ConnectionListResponse;
	return { status: res.status, body };
}

async function waitForCount(url: string, tok: string, towerId: string, expected: number, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const r = await listConnections(url, tok, towerId);
		if (r.status === 200 && r.body.connections.length === expected) return r.body.connections;
		await Bun.sleep(20); // Poll subprocess until async TCP disconnect drops the registry guard.
	}
	const last = await listConnections(url, tok, towerId);
	expect(last.body.connections.length).toBe(expected);
	return last.body.connections;
}

async function openSse(url: string, tok: string, query = "") {
	const ac = new AbortController();
	aborters.push(ac);
	const res = await fetch(`${url}/api/v1/events${query}`, { headers: bearer(tok), signal: ac.signal });
	return { res, close: () => ac.abort() };
}

describe("server open event connection registry", () => {
	test("pilot SSE auto-binds session_key, exposes no raw secret, and cleans up on disconnect", async () => {
		const { url, humanToken } = await startServer();
		const t1 = await mkTower(url, humanToken, "t1");
		const f1 = await mkFlight(url, humanToken, t1, "f1", "p1");
		const ctrl = await mint(url, humanToken, {
			role: "controller",
			tower_id: t1,
			flight_id: null,
		});
		const pilot = await mint(url, humanToken, {
			role: "pilot",
			tower_id: t1,
			flight_id: f1,
		});

		const stream = await openSse(url, pilot.raw, `?tower_id=${t1}&scope=delivery_created`);
		expect(stream.res.status).toBe(200);

		const conns = await waitForCount(url, ctrl.raw, t1, 1);
		expect(conns).toEqual([
			{
				connection_id: expect.any(Number),
				token_id: pilot.tokenId,
				role: "pilot",
				tower_id: t1,
				flight_id: "f1",
				terminal_key: "p1",
				session_key: `${t1}/f1@p1`,
				connected_at: expect.any(Number),
			},
		]);
		expect(JSON.stringify(conns)).not.toContain(pilot.raw);

		stream.close();
		const after = await waitForCount(url, humanToken, t1, 0);
		expect(after).toEqual([]);
	});

	test("tracks two concurrent connections for one session independently", async () => {
		const { url, humanToken } = await startServer();
		const t1 = await mkTower(url, humanToken, "t1");
		const f1 = await mkFlight(url, humanToken, t1, "f1", "p1");
		const pilot = await mint(url, humanToken, {
			role: "pilot",
			tower_id: t1,
			flight_id: f1,
		});

		const s1 = await openSse(url, pilot.raw, `?tower_id=${t1}`);
		const s2 = await openSse(url, pilot.raw, `?tower_id=${t1}`);
		expect(s1.res.status).toBe(200);
		expect(s2.res.status).toBe(200);

		const two = await waitForCount(url, humanToken, t1, 2);
		expect(two.map(c => c.session_key)).toEqual([`${t1}/f1@p1`, `${t1}/f1@p1`]);
		expect(new Set(two.map(c => c.connection_id)).size).toBe(2);

		s1.close();
		const one = await waitForCount(url, humanToken, t1, 1);
		expect(one[0]!.connection_id).toBe(two[1]!.connection_id);

		s2.close();
		expect(await waitForCount(url, humanToken, t1, 0)).toEqual([]);
	});

	test("validates session_key on /events and enforces role matrix on /connections", async () => {
		const { url, humanToken } = await startServer();
		const t1 = await mkTower(url, humanToken, "t1");
		const t2 = await mkTower(url, humanToken, "t2");
		const f1 = await mkFlight(url, humanToken, t1, "f1", "p1");
		const ctrl1 = await mint(url, humanToken, {
			role: "controller",
			tower_id: t1,
			flight_id: null,
		});
		const ctrl2 = await mint(url, humanToken, {
			role: "controller",
			tower_id: t2,
			flight_id: null,
		});
		const pilot1 = await mint(url, humanToken, {
			role: "pilot",
			tower_id: t1,
			flight_id: f1,
		});

		expect((await openSse(url, humanToken, `?session_key=${t1}/f1@p1`)).res.status).toBe(400);
		expect((await openSse(url, ctrl1.raw, "?session_key=%20")).res.status).toBe(400);
		expect((await openSse(url, pilot1.raw, `?session_key=${t1}/f2@p2`)).res.status).toBe(403);
		expect((await openSse(url, ctrl1.raw, `?session_key=${t1}/f1@p1`)).res.status).toBe(403);

		const ctrlStream = await openSse(url, ctrl1.raw, `?tower_id=${t1}`);
		expect(ctrlStream.res.status).toBe(200);
		const ctrlConns = await waitForCount(url, humanToken, t1, 1);
		expect(ctrlConns[0]!.role).toBe("controller");
		expect(ctrlConns[0]!.session_key).toBe(`controller:${t1}`);
		ctrlStream.close();
		await waitForCount(url, humanToken, t1, 0);
		expect((await listConnections(url, pilot1.raw, t1)).status).toBe(403);
		expect((await listConnections(url, ctrl2.raw, t1)).status).toBe(403);
		expect((await listConnections(url, ctrl1.raw, t1)).status).toBe(200);
		expect((await listConnections(url, humanToken, t1)).status).toBe(200);
		expect((await listConnections(url, humanToken, "missing")).status).toBe(404);
	});
});
