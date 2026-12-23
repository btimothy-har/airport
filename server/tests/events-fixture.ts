import { expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { testServerEnv } from "../../testing/server.ts";

export type Tower = components["schemas"]["Tower"];
export type FlightRecord = components["schemas"]["FlightRecord"];
export type SessionView = components["schemas"]["SessionView"];
export type ServerEvent = components["schemas"]["ServerEvent"];
export type SessionPresenceEventData = components["schemas"]["SessionPresenceEventData"];
export type FlightEventData = components["schemas"]["FlightEventData"];
export type MintTokenResponse = components["schemas"]["MintTokenResponse"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];

export async function cleanupEventsTest() {
	for (const p of procs.splice(0)) {
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Best-effort cleanup: process may already have exited.
		}
	}
	for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}

export function mkHome(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-events-"));
	temps.push(dir);
	return dir;
}

export async function startServer(home: string) {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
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
					const r = await fetch(`${url}/api/v1/health`);
					if (r.ok) {
						const token = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, auth: { authorization: `Bearer ${token}` } };
					}
				} catch {
					// Server socket not accepting connections yet; retry until deadline.
				}
			}
		}
		if (proc.exitCode !== null) break;
		// Poll subprocess startup until server.url and /health respond.
		await Bun.sleep(20);
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

export interface SseFrame {
	id?: string;
	event?: string;
	data?: ServerEvent;
}

export async function openSse(url: string, headers: Record<string, string>) {
	const ac = new AbortController();
	const res = await fetch(url, { headers, signal: ac.signal });
	expect(res.status).toBe(200);
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	let buf = "";

	async function nextEvent(timeoutMs = 3000): Promise<SseFrame> {
		// Bound SSE wait against live subprocess so a stalled stream fails promptly.
		const timer = setTimeout(() => ac.abort(), timeoutMs);
		try {
			while (true) {
				const sep = buf.indexOf("\n\n");
				if (sep !== -1) {
					const raw = buf.slice(0, sep);
					buf = buf.slice(sep + 2);
					if (!raw.trim() || raw.startsWith(":")) continue;
					const frame: SseFrame = {};
					for (const line of raw.split("\n")) {
						if (line.startsWith("id:")) frame.id = line.slice(3).trim();
						else if (line.startsWith("event:")) frame.event = line.slice(6).trim();
						else if (line.startsWith("data:")) frame.data = JSON.parse(line.slice(5).trim()) as ServerEvent;
					}
					return frame;
				}
				const chunk = await reader.read();
				if (chunk.done) throw new Error("SSE stream closed before expected event");
				buf += dec.decode(chunk.value, { stream: true });
			}
		} finally {
			clearTimeout(timer);
		}
	}

	return { nextEvent, close: () => ac.abort() };
}

export async function createTower(url: string, auth: Record<string, string>, slug: string): Promise<Tower> {
	const res = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({ place_key: `/work/repo-${slug}`, folder: `/tmp/${slug}` }),
	});
	expect(res.status).toBe(201);
	return (await res.json()) as Tower;
}

export async function putFlight(url: string, auth: Record<string, string>, towerId: string, callsign: string, terminal: string): Promise<FlightRecord> {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/flights/${callsign}`, {
		method: "PUT",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({
			callsign,
			title: `Work for ${callsign}`,
			charter: `Charter for ${callsign}`,
			repo: { key: `/tmp/repo-${callsign}/.git`, label: `repo-${callsign}`, main: `/tmp/repo-${callsign}`, folder: null },
			effort: "med",
			terminal,
			launched: 1700000000000,
			copy: { kind: "full", path: `/tmp/wt/${callsign}`, branch: `wt/${callsign}`, base: "refs/remotes/origin/main" },
		}),
	});
	expect(res.status).toBe(200);
	return (await res.json()) as FlightRecord;
}

export async function registerSession(url: string, auth: Record<string, string>, towerId: string, body: Record<string, unknown>): Promise<SessionView> {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(201);
	return (await res.json()) as SessionView;
}
