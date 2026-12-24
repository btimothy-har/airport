import { expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type HerdrStandIn, startHerdrStandIn } from "../../testing/herdr-standin.ts";
import { testServerEnv } from "../../testing/server.ts";

export interface SessionView {
	key: string;
	terminal: string;
	worktree: string | null;
	omp_session_id: string | null;
	run_id: string;
	presence: "live" | "ended";
	presence_changed_at: number | null;
	ended_reason: "process_gone" | null;
}

interface MintResp {
	token_id: string;
	token_file: string;
}

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];
const aborters: AbortController[] = [];
const standIns: HerdrStandIn[] = [];

export async function cleanupPresence() {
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
	while (standIns.length) await standIns.pop()!.close();
	while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
}

export function mkHome(prefix = "airport-pres-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

export async function attachHerdr(home: string, ...terminals: string[]) {
	const standIn = await startHerdrStandIn(home, terminals.map(address => ({ address, state: "live" })));
	standIns.push(standIn);
	return standIn;
}

export async function startServer(home: string, extraEnv: Record<string, string> = {}) {
	const urlFile = path.join(home, "server.url");
	try {
		fs.rmSync(urlFile, { force: true });
	} catch {
		// Ignore absent file.
	}
	const proc = Bun.spawn([BIN, "serve"], {
		env: testServerEnv(home, extraEnv),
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
		await Bun.sleep(20); // Poll subprocess startup until /health responds.
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

export const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });
export const jsonBearer = (tok: string) => ({ "content-type": "application/json", authorization: `Bearer ${tok}` });

export async function mkTower(url: string, tok: string, place = "t1") {
	const res = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: jsonBearer(tok),
		body: JSON.stringify({ place_key: `/work/r-${place}` }),
	});
	expect(res.status).toBe(201);
	return (await res.json()) as { id: string };
}

export async function mint(url: string, tok: string, body: Record<string, unknown>, seedFlight = true) {
	const { terminal_key, ...reqBody } = body;
	if (seedFlight && reqBody.role === "pilot" && typeof reqBody.tower_id === "string" && typeof reqBody.flight_id === "string") {
		const list = await fetch(`${url}/api/v1/towers/${reqBody.tower_id}/flights`, { headers: bearer(tok) });
		const listBody: { flights: Array<{ id: string; callsign: string }> } = list.status === 200 ? await list.json() : { flights: [] };
		const existing = listBody.flights.find((f) => f.callsign === reqBody.flight_id);
		const flightPayload = JSON.stringify({
			callsign: reqBody.flight_id, title: reqBody.flight_id, charter: "c", terminal: typeof terminal_key === "string" ? terminal_key : "p1", launched: 1000,
			repo: { key: `/work/r-${reqBody.tower_id}`, label: "r", main: `/work/p-${reqBody.tower_id}` },
			copy: { kind: "full", path: `/work/wt-${reqBody.flight_id}`, branch: `wt/${reqBody.flight_id}`, base: "main" },
		});
		const fl = existing
			? await fetch(`${url}/api/v1/towers/${reqBody.tower_id}/flights/${existing.id}`, { method: "PUT", headers: jsonBearer(tok), body: flightPayload })
			: await fetch(`${url}/api/v1/towers/${reqBody.tower_id}/flights`, { method: "POST", headers: jsonBearer(tok), body: flightPayload });
		expect(fl.status).toBe(existing ? 200 : 201);
		const flBody = (await fl.json()) as { id: string };
		reqBody.flight_id = flBody.id;
	}
	const res = await fetch(`${url}/api/v1/tokens`, {
		method: "POST",
		headers: jsonBearer(tok),
		body: JSON.stringify(reqBody),
	});
	expect(res.status).toBe(201);
	const data = (await res.json()) as MintResp;
	return { tokenId: data.token_id, raw: fs.readFileSync(data.token_file, "utf8").trim(), flightId: reqBody.flight_id as string | null | undefined };
}

export async function registerSession(url: string, tok: string, towerId: string, body: Record<string, unknown>) {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
		method: "POST",
		headers: jsonBearer(tok),
		body: JSON.stringify(body),
	});
	return { status: res.status, body: (await res.json()) as SessionView & { error?: string; message?: string } };
}

export async function getSession(
	url: string,
	tok: string,
	towerId: string,
	flightId: string,
	key?: string,
): Promise<SessionView | undefined> {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/sessions?flight_id=${encodeURIComponent(flightId)}`, {
		headers: bearer(tok),
	});
	expect(res.status).toBe(200);
	const data = (await res.json()) as { sessions: SessionView[] };
	return (key ? data.sessions.filter((s) => s.key === key) : data.sessions).at(-1);
}

export async function waitForSession(
	url: string,
	tok: string,
	towerId: string,
	flightId: string,
	pred: (s: SessionView) => boolean,
	key?: string,
	timeoutMs = 2000,
): Promise<SessionView> {
	const deadline = Date.now() + timeoutMs;
	let last: SessionView | undefined;
	while (Date.now() < deadline) {
		last = await getSession(url, tok, towerId, flightId, key);
		if (last && pred(last)) return last;
		await Bun.sleep(20); // Poll subprocess HTTP state until async presence transition completes.
	}
	throw new Error(`timed out waiting for session ${key ?? flightId}; last=${JSON.stringify(last)}`);
}

export async function openSse(url: string, tok: string, query = "") {
	const ac = new AbortController();
	aborters.push(ac);
	const res = await fetch(`${url}/api/v1/events${query}`, { headers: bearer(tok), signal: ac.signal });
	return { res, close: () => ac.abort() };
}

export async function waitEof(res: Response, timeoutMs = 1500) {
	const reader = res.body!.getReader();
	while (true) {
		const next = await Promise.race([
			reader.read(),
			Bun.sleep(timeoutMs).then(() => ({ done: false, value: undefined, timedOut: true })), // Guard against hung SSE stream.
		]);
		if ("timedOut" in next) return "timeout";
		if (next.done) return "eof";
	}
}

export async function readNextSseJson(res: Response, timeoutMs = 1500): Promise<Record<string, unknown>> {
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	let buf = "";
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const next = await Promise.race([
			reader.read(),
			Bun.sleep(Math.max(10, deadline - Date.now())).then(() => ({ done: true, value: undefined })),
		]);
		if (next.done || !next.value) break;
		buf += dec.decode(next.value, { stream: true });
		for (const block of buf.split("\n\n")) {
			const data = block.split("\n").find(l => l.startsWith("data:"))?.slice(5).trim();
			if (data) return JSON.parse(data) as Record<string, unknown>;
		}
	}
	throw new Error("timed out waiting for SSE JSON frame");
}

// Poll the server's disconnect signal so the state assertion runs after it handles the client abort.
export async function waitForSseClose(home: string) {
	const deadline = Date.now() + 2000;
	while (Date.now() < deadline) {
		const closed = fs.readdirSync(home)
			.filter(name => /^requests\.log\.\d{4}-\d{2}-\d{2}$/.test(name))
			.some(name => fs.readFileSync(path.join(home, name), "utf8").includes(" sse_close path=/api/v1/events "));
		if (closed) return;
		await Bun.sleep(20);
	}
	throw new Error("server did not observe the SSE disconnect");
}
