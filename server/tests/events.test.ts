import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { testServerEnv } from "../../testing/server.ts";

type Tower = components["schemas"]["Tower"];
type FlightRecord = components["schemas"]["FlightRecord"];
type SessionView = components["schemas"]["SessionView"];
type ServerEvent = components["schemas"]["ServerEvent"];
type SessionPresenceEventData = components["schemas"]["SessionPresenceEventData"];
type FlightEventData = components["schemas"]["FlightEventData"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];
afterEach(async () => {
	for (const p of procs.splice(0)) {
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Best-effort cleanup: process may already have exited.
		}
	}
	for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function mkHome(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-events-"));
	temps.push(dir);
	return dir;
}

async function startServer(home: string) {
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

interface SseFrame {
	id?: string;
	event?: string;
	data?: ServerEvent;
}

async function openSse(url: string, headers: Record<string, string>) {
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

async function createTower(url: string, auth: Record<string, string>, slug: string): Promise<Tower> {
	const res = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({ place_key: `/work/repo-${slug}`, folder: `/tmp/${slug}` }),
	});
	expect(res.status).toBe(201);
	return (await res.json()) as Tower;
}

async function putFlight(url: string, auth: Record<string, string>, towerId: string, callsign: string, terminal: string): Promise<FlightRecord> {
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

async function registerSession(url: string, auth: Record<string, string>, towerId: string, body: Record<string, unknown>): Promise<SessionView> {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(201);
	return (await res.json()) as SessionView;
}

describe("events header and identity payloads", () => {
	test("pilot session_presence_updated carries opaque agent, session, and flight IDs alongside callsign on live and replayed SSE", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const tower = await createTower(first.url, first.auth, "pilot-ev");
		const flight = await putFlight(first.url, first.auth, tower.id, "hawk-7", "t9x2");

		const liveSse = await openSse(
			`${first.url}/api/v1/events?tower_id=${tower.id}&scope=session_presence_updated`,
			first.auth,
		);
		let liveEvent: ServerEvent;
		let session: SessionView;
		try {
			session = await registerSession(first.url, first.auth, tower.id, {
				key: `${tower.id}/hawk-7@t9x2`,
				terminal: "t9x2",
				run_id: "custom_run_7",
			});
			const frame = await liveSse.nextEvent();
			expect(frame.event).toBe("session_presence_updated");
			liveEvent = frame.data!;
			const data = liveEvent.data as SessionPresenceEventData;
			expect(liveEvent.type).toBe("session_presence_updated");
			expect(liveEvent.tower_id).toBe(tower.id);
			expect(data.agent_id).toBe(flight.pilot_agent_id);
			expect(data.agent_id).toMatch(/^ag_[0-9a-f]{16}$/);
			expect(data.session_id).toBe(session.id);
			expect(data.session_id).toMatch(/^run_[0-9a-f]{16}$/);
			expect(data.flight_id).toBe(flight.id);
			expect(data.flight_id).toMatch(/^fl_[0-9a-f]{16}$/);
			expect(data.callsign).toBe("hawk-7");
			expect(data.flight_id).not.toBe(data.callsign);
			expect(data.agent_id).not.toBe(data.terminal);
			expect(data.presence).toBe("live");
		} finally {
			liveSse.close();
		}

		first.proc.kill("SIGKILL");
		await first.proc.exited;

		const second = await startServer(home);
		const replay = await openSse(
			`${second.url}/api/v1/events?tower_id=${tower.id}&scope=session_presence_updated`,
			{ ...second.auth, "Last-Event-ID": "0" },
		);
		try {
			const frame = await replay.nextEvent();
			expect(frame.id).toBe(String(liveEvent.id));
			expect(frame.event).toBe("session_presence_updated");
			expect(frame.data).toEqual(liveEvent);
		} finally {
			replay.close();
		}
	});

	test("controller session_presence_updated carries controller agent_id and session_id and omits flight fields", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const tower = await createTower(first.url, first.auth, "ctrl-ev");

		const liveSse = await openSse(
			`${first.url}/api/v1/events?tower_id=${tower.id}&scope=session_presence_updated`,
			first.auth,
		);
		let liveEvent: ServerEvent;
		try {
			const session = await registerSession(first.url, first.auth, tower.id, {
				key: `controller:${tower.id}`,
				terminal: "t1x1",
			});
			const frame = await liveSse.nextEvent();
			liveEvent = frame.data!;
			const data = liveEvent.data as SessionPresenceEventData;
			expect(data.agent_id).toBe(session.agent_id);
			expect(data.agent_id).toMatch(/^ag_[0-9a-f]{16}$/);
			expect(data.session_id).toBe(session.id);
			expect(data.session_id).toMatch(/^run_[0-9a-f]{16}$/);
			expect("flight_id" in data).toBe(false);
			expect("callsign" in data).toBe(false);
			expect(data.presence).toBe("live");
		} finally {
			liveSse.close();
		}

		first.proc.kill("SIGKILL");
		await first.proc.exited;

		const second = await startServer(home);
		const replay = await openSse(
			`${second.url}/api/v1/events?tower_id=${tower.id}&scope=session_presence_updated`,
			{ ...second.auth, "Last-Event-ID": "0" },
		);
		try {
			const frame = await replay.nextEvent();
			expect(frame.data).toEqual(liveEvent);
		} finally {
			replay.close();
		}
	});

	test("replayed lifecycle events match the full live stream across tower, flight, session, ticket, delivery, and plan", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const scope = "tower_created,flight_updated,session_presence_updated,ticket_created,delivery_created,plan_updated";
		const liveSse = await openSse(`${first.url}/api/v1/events?scope=${scope}`, first.auth);
		const live: ServerEvent[] = [];
		let tower: Tower;
		let flight: FlightRecord;
		let session: SessionView;
		try {
			tower = await createTower(first.url, first.auth, "lifecycle");
			live.push((await liveSse.nextEvent()).data!);
			flight = await putFlight(first.url, first.auth, tower.id, "merlin-4", "t4x1");
			live.push((await liveSse.nextEvent()).data!);
			session = await registerSession(first.url, first.auth, tower.id, { key: `${tower.id}/merlin-4@t4x1`, terminal: "t4x1" });
			live.push((await liveSse.nextEvent()).data!);
			const filed = await fetch(`${first.url}/api/v1/tickets`, {
				method: "POST",
				headers: { ...first.auth, "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/work/no-tower-place", place_label: "standalone", title: "Track lifecycle", body: "Replay check" }),
			});
			expect(filed.status).toBe(201);
			live.push((await liveSse.nextEvent()).data!);
			const mint = async (body: Record<string, unknown>) => {
				const res = await fetch(`${first.url}/api/v1/tokens`, {
					method: "POST",
					headers: { ...first.auth, "content-type": "application/json" },
					body: JSON.stringify(body),
				});
				expect(res.status).toBe(201);
				const minted = (await res.json()) as components["schemas"]["MintTokenResponse"];
				return { authorization: `Bearer ${fs.readFileSync(minted.token_file, "utf8").trim()}` };
			};
			const ctrlAuth = await mint({ role: "controller", tower_id: tower.id, terminal_key: `controller:${tower.id}` });
			const pilotAuth = await mint({ role: "pilot", tower_id: tower.id, flight_id: "merlin-4", terminal_key: "t4x1" });
			const delivery = await fetch(`${first.url}/api/v1/deliveries`, {
				method: "POST",
				headers: { ...ctrlAuth, "content-type": "application/json" },
				body: JSON.stringify({ tower_id: tower.id, terminal_key: "t4x1", kind: "direct", sender: "controller", payload: { text: "ping" } }),
			});
			expect(delivery.status).toBe(201);
			live.push((await liveSse.nextEvent()).data!);
			const plan = await fetch(`${first.url}/api/v1/plans/flight`, {
				method: "POST",
				headers: { ...pilotAuth, "content-type": "application/json" },
				body: JSON.stringify({
					flight_id: "merlin-4",
					base: "main",
					objectives: ["Replay plan"],
					tickets: [],
					steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
				}),
			});
			expect(plan.status).toBe(201);
			live.push((await liveSse.nextEvent()).data!);
			const del = await fetch(`${first.url}/api/v1/towers/${tower.id}/flights/merlin-4`, { method: "DELETE", headers: first.auth });
			expect(del.status).toBe(204);
			for (let i = 0; i < 3; i++) live.push((await liveSse.nextEvent()).data!);
		} finally {
			liveSse.close();
		}

		first.proc.kill("SIGKILL");
		await first.proc.exited;

		const second = await startServer(home);
		const replay = await openSse(`${second.url}/api/v1/events?scope=${scope}`, { ...second.auth, "Last-Event-ID": "0" });
		try {
			const replayed: ServerEvent[] = [];
			for (let i = 0; i < live.length; i++) replayed.push((await replay.nextEvent()).data!);
			expect(replayed).toEqual(live);
			expect(replayed.map(e => e.type)).toEqual([
				"tower_created",
				"flight_updated",
				"session_presence_updated",
				"ticket_created",
				"delivery_created",
				"plan_updated",
				"session_presence_updated",
				"plan_updated",
				"flight_updated",
			]);
			expect(replayed.map(e => e.tower_id)).toEqual([tower.id, tower.id, tower.id, null, tower.id, tower.id, tower.id, tower.id, tower.id]);
			expect(replayed[6]!.data as SessionPresenceEventData).toMatchObject({
				agent_id: flight.pilot_agent_id,
				session_id: session.id,
				flight_id: flight.id,
				callsign: "merlin-4",
				presence: "ended",
				ended_reason: "closed",
			});
			expect(replayed[8]!.data as FlightEventData).toMatchObject({ flight_id: flight.id, callsign: "merlin-4", removed: true });
		} finally {
			replay.close();
		}
	});
});
