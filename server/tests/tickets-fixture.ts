import { expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";
import type { components } from "../../client/schema.d.ts";

type ErrBody = components["schemas"]["ErrorResponse"];
type MintResp = components["schemas"]["MintTokenResponse"];
type Ticket = components["schemas"]["Ticket"];
type PostTicketUpdateResponse = components["schemas"]["PostTicketUpdateResponse"];
type ServerEvent = components["schemas"]["ServerEvent"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");

export const bearer = (tok: string) => ({ "content-type": "application/json", authorization: `Bearer ${tok}` });

export async function api<T>(
	url: string,
	p: string,
	method = "GET",
	headers: Record<string, string> = {},
	body?: unknown,
) {
	const res = await fetch(`${url}${p}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return { status: res.status, body: (res.status === 204 ? undefined : await res.json()) as T };
}

export async function setFlightTerminal(
	url: string,
	adminTok: string,
	towerId: string,
	flightId: string,
	terminal: string,
): Promise<string> {
	const body = {
		callsign: flightId,
		title: flightId,
		charter: "c",
		terminal,
		launched: Date.now(),
		repo: { key: `/work/repo-${towerId}`, label: "repo", main: `/work/repo-${towerId}` },
		copy: { kind: "full", path: `/tmp/wt-${flightId}`, branch: `wt/${flightId}`, base: "main" },
	};
	const existing = (await api<{ flights: Array<{ id: string; callsign: string; status: string }> }>(
		url, `/api/v1/towers/${towerId}/flights`, "GET", bearer(adminTok),
	)).body.flights?.find((f) => f.callsign === flightId && f.status === "open");
	const fl = existing
		? await api<{ id: string }>(url, `/api/v1/towers/${towerId}/flights/${existing.id}`, "PUT", bearer(adminTok), body)
		: await api<{ id: string }>(url, `/api/v1/towers/${towerId}/flights`, "POST", bearer(adminTok), body);
	expect(fl.status).toBe(existing ? 200 : 201);
	return fl.body.id;
}

export async function mintToken(url: string, adminTok: string, body: Record<string, unknown>): Promise<string> {
	const { terminal_key, ...reqBody } = body;
	if (reqBody.role === "pilot" && typeof reqBody.tower_id === "string" && typeof reqBody.flight_id === "string" && !reqBody.flight_id.startsWith("fl_")) {
		const list = await api<{ flights: Array<{ id: string; callsign: string; status: string }> }>(url, `/api/v1/towers/${reqBody.tower_id}/flights`, "GET", bearer(adminTok));
		const existing = list.status === 200 ? list.body.flights.find(f => f.callsign === reqBody.flight_id && f.status === "open") : undefined;
		reqBody.flight_id = existing ? existing.id : await setFlightTerminal(url, adminTok, reqBody.tower_id, reqBody.flight_id, typeof terminal_key === "string" ? terminal_key : "p1");
	}
	const r = await api<MintResp>(url, "/api/v1/tokens", "POST", bearer(adminTok), reqBody);
	expect(r.status).toBe(201);
	return fs.readFileSync(r.body.token_file, "utf8").trim();
}

export async function mkTower(url: string, tok: string, placeKeyOrSlug = "/work/repo-t1"): Promise<string> {
	const placeKey = placeKeyOrSlug.startsWith("/") ? placeKeyOrSlug : `/work/repo-${placeKeyOrSlug}`;
	const r = await api<{ id: string }>(url, "/api/v1/towers", "POST", bearer(tok), {
		place_key: placeKey,
		folder: placeKey,
	});
	expect(r.status).toBe(201);
	return r.body.id;
}

export async function mkFlight(
	url: string,
	tok: string,
	towerId: string,
	callsign: string,
	terminal: string,
	repoKey = "/work/repo-t1",
): Promise<{ id: string; callsign: string; pilot_agent_id: string }> {
	const r = await api<{ id: string; callsign: string; pilot_agent_id: string }>(
		url,
		`/api/v1/towers/${towerId}/flights`,
		"POST",
		bearer(tok),
		{
			callsign,
			title: callsign,
			charter: "work",
			repo: { key: repoKey, label: "Repo", main: repoKey, folder: null },
			effort: "med",
			terminal,
			launched: Date.now(),
			copy: { kind: "full", path: "/tmp/wt", branch: "wt/a", base: "main" },
		},
	);
	expect(r.status).toBe(201);
	return r.body;
}

export async function mkTicket(url: string, tok: string, overrides: Record<string, unknown> = {}): Promise<Ticket> {
	const r = await api<Ticket>(url, "/api/v1/tickets", "POST", bearer(tok), {
		place_key: "/work/repo-t1",
		place_label: "Repo T1",
		title: "Work item",
		body: "Details",
		...overrides,
	});
	expect(r.status).toBe(201);
	return r.body;
}

export async function postUpdate(
	url: string,
	tok: string,
	id: number,
	body: Record<string, unknown>,
): Promise<{ status: number; body: PostTicketUpdateResponse & ErrBody }> {
	return api(url, `/api/v1/tickets/${id}/updates`, "POST", bearer(tok), body);
}

export function createTicketHarness(prefix: string) {
	const temps: string[] = [];
	const procs: Bun.Subprocess[] = [];

	async function cleanup() {
		while (procs.length) {
			const p = procs.pop()!;
			try {
				p.kill("SIGKILL");
				await p.exited;
			} catch {
				// Best-effort cleanup: process may already have exited.
			}
		}
		while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
	}

	async function startServer() {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
						// Server socket not accepting connections yet.
					}
				}
			}
			if (proc.exitCode !== null) break;
			await Bun.sleep(20); // Poll subprocess startup until server.url and /health respond.
		}
		const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
		throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
	}

	async function setupWorld() {
		const s = await startServer();
		const t1 = await mkTower(s.url, s.humanToken, "/work/repo-t1");
		const t2 = await mkTower(s.url, s.humanToken, "/work/repo-t2");
		const ctrl1 = await mintToken(s.url, s.humanToken, {
			role: "controller",
			tower_id: t1,
			terminal_key: "ctrl1",
		});
		const pilot1a = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: t1,
			flight_id: "f1",
			terminal_key: "term1",
		});
		const pilot1a2 = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: t1,
			flight_id: "f1",
			terminal_key: "term1b",
		});
		const pilot1b = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: t1,
			flight_id: "f2",
			terminal_key: "term2",
		});
		const ctrl2 = await mintToken(s.url, s.humanToken, {
			role: "controller",
			tower_id: t2,
			terminal_key: "ctrl2",
		});
		await mkFlight(s.url, ctrl2, t2, "f9", "term9", "/work/repo-t2");
		const pilot2 = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: t2,
			flight_id: "f9",
			terminal_key: "term9",
		});
		return { ...s, t1, t2, ctrl1, pilot1a, pilot1a2, pilot1b, ctrl2, pilot2 };
	}

	return { startServer, setupWorld, cleanup };
}

export async function flightId(url: string, tok: string, towerId: string, callsign: string): Promise<string> {
	const r = await api<{ flights: Array<{ id: string; callsign: string; status: string }> }>(
		url,
		`/api/v1/towers/${towerId}/flights`,
		"GET",
		bearer(tok),
	);
	expect(r.status).toBe(200);
	return r.body.flights.find(f => f.callsign === callsign && f.status === "open")!.id;
}

export async function openSse(url: string, tok: string, scope?: string) {
	const ac = new AbortController();
	const qs = scope ? `?scope=${encodeURIComponent(scope)}` : "";
	const res = await fetch(`${url}/api/v1/events${qs}`, {
		headers: { authorization: `Bearer ${tok}` },
		signal: ac.signal,
	});
	expect(res.status).toBe(200);
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	let buf = "";

	async function nextEvent(timeoutMs = 3000): Promise<ServerEvent> {
		const timer = setTimeout(() => ac.abort(), timeoutMs);
		try {
			while (true) {
				const sep = buf.indexOf("\n\n");
				if (sep !== -1) {
					const raw = buf.slice(0, sep);
					buf = buf.slice(sep + 2);
					if (!raw.trim() || raw.startsWith(":")) continue;
					for (const line of raw.split("\n")) {
						if (!line.startsWith("data:")) continue;
						const ev = JSON.parse(line.slice(5).trim()) as ServerEvent;
						if (ev.type !== "inbox_unread_updated") return ev;
					}
				}
				const { value, done } = await reader.read();
				if (done) throw new Error("SSE stream closed before expected event");
				buf += dec.decode(value, { stream: true });
			}
		} finally {
			clearTimeout(timer);
		}
	}

	return {
		nextEvent,
		close: () => {
			ac.abort();
			reader.cancel().catch(() => {
				// Best-effort cleanup: stream may already be aborted.
			});
		},
	};
}
