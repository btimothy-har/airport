import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";

interface SessionView {
	key: string;
	terminal: string;
	worktree: string | null;
	omp_session_id: string | null;
	run_id: string;
	presence: "live" | "out_of_contact" | "ended";
	presence_changed_at: number | null;
	grace_until: number | null;
	ended_reason: "goodbye" | "process_gone" | null;
}

interface MintResp {
	token_id: string;
	token_file: string;
}

interface PresenceEvent {
	session_key: string;
	run_id: string;
	presence: "live" | "out_of_contact" | "ended";
	grace_until: number | null;
	ended_reason: "goodbye" | "process_gone" | null;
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

function mkHome(prefix = "airport-pres-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

async function startServer(home: string, extraEnv: Record<string, string> = {}) {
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

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });
const jsonBearer = (tok: string) => ({ "content-type": "application/json", authorization: `Bearer ${tok}` });

async function mkTower(url: string, tok: string, id: string, controllerTerminalKey?: string) {
	const res = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: jsonBearer(tok),
		body: JSON.stringify({
			id,
			place_key: `/work/r-${id}`,
			place_path: `/work/p-${id}`,
			controller_terminal_key: controllerTerminalKey ?? `controller:${id}`,
		}),
	});
	expect(res.status).toBe(201);
}

async function mint(url: string, tok: string, body: Record<string, unknown>) {
	const res = await fetch(`${url}/api/v1/tokens`, {
		method: "POST",
		headers: jsonBearer(tok),
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(201);
	const data = (await res.json()) as MintResp;
	return { tokenId: data.token_id, raw: fs.readFileSync(data.token_file, "utf8").trim() };
}

async function registerSession(url: string, tok: string, towerId: string, body: Record<string, unknown>) {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
		method: "POST",
		headers: jsonBearer(tok),
		body: JSON.stringify(body),
	});
	return { status: res.status, body: (await res.json()) as SessionView & { error?: string; message?: string } };
}

async function getSession(url: string, tok: string, towerId: string, key: string): Promise<SessionView | undefined> {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/sessions?prefix=${encodeURIComponent(key)}`, {
		headers: bearer(tok),
	});
	expect(res.status).toBe(200);
	const data = (await res.json()) as { sessions: SessionView[] };
	return data.sessions.find((s) => s.key === key);
}

async function waitForSession(
	url: string,
	tok: string,
	towerId: string,
	key: string,
	pred: (s: SessionView) => boolean,
	timeoutMs = 2000,
): Promise<SessionView> {
	const deadline = Date.now() + timeoutMs;
	let last: SessionView | undefined;
	while (Date.now() < deadline) {
		last = await getSession(url, tok, towerId, key);
		if (last && pred(last)) return last;
		await Bun.sleep(20); // Poll subprocess HTTP state until async presence transition completes.
	}
	throw new Error(`timed out waiting for session ${key}; last=${JSON.stringify(last)}`);
}

async function openSse(url: string, tok: string, query = "") {
	const ac = new AbortController();
	aborters.push(ac);
	const res = await fetch(`${url}/api/v1/events${query}`, { headers: bearer(tok), signal: ac.signal });
	return { res, close: () => ac.abort() };
}

async function waitEof(res: Response, timeoutMs = 1500) {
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

function collectPresenceEvents(res: Response): PresenceEvent[] {
	const events: PresenceEvent[] = [];
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	let buf = "";
	void (async () => {
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				let idx = buf.indexOf("\n\n");
				while (idx !== -1) {
					const frame = buf.slice(0, idx);
					buf = buf.slice(idx + 2);
					const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
					if (dataLine) {
						const parsed = JSON.parse(dataLine.slice(6)) as { type?: string; data?: PresenceEvent };
						if (parsed.type === "session_presence_updated" && parsed.data) {
							events.push(parsed.data);
						}
					}
					idx = buf.indexOf("\n\n");
				}
			}
		} catch {
			// Stream aborted on cleanup.
		}
	})();
	return events;
}

async function waitForEvent(
	events: PresenceEvent[],
	pred: (e: PresenceEvent) => boolean,
	timeoutMs = 2000,
): Promise<PresenceEvent> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const hit = events.find(pred);
		if (hit) return hit;
		await Bun.sleep(20); // Poll collected SSE events until expected presence frame arrives.
	}
	throw new Error(`timed out waiting for presence event; saw=${JSON.stringify(events)}`);
}

describe("server session presence", () => {
	test("tracks live, disconnect wait, stale-stream non-extension, reconnect during wait, expiry, two connections, and presence events", async () => {
		const home = mkHome();
		const { url, humanToken } = await startServer(home, { AIRPORT_PRESENCE_GRACE_MS: "250" });
		await mkTower(url, humanToken, "t1");
		const ctrl = await mint(url, humanToken, {
			role: "controller",
			tower_id: "t1",
			flight_id: null,
			terminal_key: "controller:t1",
		});
		const pilot = await mint(url, humanToken, {
			role: "pilot",
			tower_id: "t1",
			flight_id: "falcon-10",
			terminal_key: "p1",
		});

		const reg = await registerSession(url, pilot.raw, "t1", {
			key: "t1/falcon-10@p1",
			terminal: "p1",
			run_id: "r1",
		});
		expect(reg.status).toBe(201);
		expect(reg.body.presence).toBe("out_of_contact");
		expect(reg.body.grace_until).toBeNull();
		expect(reg.body.run_id).toBe("r1");

		// Controller cannot bind a flight's session_key on /events (403).
		expect((await openSse(url, ctrl.raw, "?tower_id=t1&session_key=t1/falcon-10@p1")).res.status).toBe(403);
		expect((await getSession(url, ctrl.raw, "t1", "t1/falcon-10@p1"))!.presence).toBe("out_of_contact");

		// Subscribe controller SSE to observe session_presence_updated events.
		const watchSse = await openSse(url, ctrl.raw, "?tower_id=t1&scope=session_presence_updated");
		expect(watchSse.res.status).toBe(200);
		const presenceEvents = collectPresenceEvents(watchSse.res);

		// Two connections keep session live when one drops.
		const s1 = await openSse(url, pilot.raw, "?tower_id=t1&run_id=r1");
		const s2 = await openSse(url, pilot.raw, "?tower_id=t1&run_id=r1");
		expect(s1.res.status).toBe(200);
		expect(s2.res.status).toBe(200);
		const live = await waitForSession(url, ctrl.raw, "t1", "t1/falcon-10@p1", (s) => s.presence === "live");
		expect(live.grace_until).toBeNull();
		const liveEv = await waitForEvent(presenceEvents, (e) => e.session_key === "t1/falcon-10@p1" && e.presence === "live");
		expect(liveEv.run_id).toBe("r1");
		expect(liveEv.grace_until).toBeNull();

		// Close s1 while s2 stays open -> stays live with grace_until === null past the grace window.
		s1.close();
		await Bun.sleep(300); // Deliberately exceed AIRPORT_PRESENCE_GRACE_MS=250 to verify s2 holds session live.
		const stillLive = await getSession(url, ctrl.raw, "t1", "t1/falcon-10@p1");
		expect(stillLive!.presence).toBe("live");
		expect(stillLive!.grace_until).toBeNull();

		// Close s2 -> enters disconnect wait; a refused stale-run stream must NOT push back grace_until.
		s2.close();
		const waiting = await waitForSession(
			url,
			ctrl.raw,
			"t1",
			"t1/falcon-10@p1",
			(s) => s.presence === "live" && s.grace_until !== null,
		);
		const firstDeadline = waiting.grace_until!;
		await Bun.sleep(80); // Advance part-way into the 250ms disconnect wait before probing a stale stream.
		expect((await openSse(url, pilot.raw, "?tower_id=t1&run_id=stale-run")).res.status).toBe(409);
		const afterStale = await getSession(url, ctrl.raw, "t1", "t1/falcon-10@p1");
		expect(afterStale!.grace_until).toBe(firstDeadline);

		// Reconnect within wait cancels timer and emits NO out_of_contact event.
		const s3 = await openSse(url, pilot.raw, "?tower_id=t1&run_id=r1");
		expect(s3.res.status).toBe(200);
		const reconnected = await waitForSession(
			url,
			ctrl.raw,
			"t1",
			"t1/falcon-10@p1",
			(s) => s.presence === "live" && s.grace_until === null,
		);
		expect(reconnected.presence).toBe("live");
		await Bun.sleep(300); // Verify cancelled timer does not fire after reconnect.
		expect((await getSession(url, ctrl.raw, "t1", "t1/falcon-10@p1"))!.presence).toBe("live");
		expect(presenceEvents.filter((e) => e.session_key === "t1/falcon-10@p1" && e.presence === "out_of_contact")).toEqual([]);

		// Drop s3 and let grace expire -> transitions to out_of_contact and emits event.
		s3.close();
		const ooc = await waitForSession(url, ctrl.raw, "t1", "t1/falcon-10@p1", (s) => s.presence === "out_of_contact");
		expect(ooc.grace_until).toBeNull();
		expect(ooc.ended_reason).toBeNull();
		const oocEv = await waitForEvent(
			presenceEvents,
			(e) => e.session_key === "t1/falcon-10@p1" && e.presence === "out_of_contact",
		);
		expect(oocEv.grace_until).toBeNull();
		expect(oocEv.ended_reason).toBeNull();
		watchSse.close();

		// Reconnecting after out_of_contact returns to live; revoking token closes SSE and transitions after grace.
		const s4 = await openSse(url, pilot.raw, "?tower_id=t1&run_id=r1");
		expect(s4.res.status).toBe(200);
		await waitForSession(url, ctrl.raw, "t1", "t1/falcon-10@p1", (s) => s.presence === "live");
		expect((await fetch(`${url}/api/v1/tokens/${pilot.tokenId}`, { method: "DELETE", headers: bearer(ctrl.raw) })).status).toBe(204);
		expect(await waitEof(s4.res)).toBe("eof");
		const afterRevokeOoc = await waitForSession(
			url,
			ctrl.raw,
			"t1",
			"t1/falcon-10@p1",
			(s) => s.presence === "out_of_contact",
		);
		expect(afterRevokeOoc.grace_until).toBeNull();
	});

	test("server restart (SIGKILL and SIGTERM) starts live sessions out_of_contact with fresh wait and keeps ended final", async () => {
		const home = mkHome();
		const first = await startServer(home, { AIRPORT_PRESENCE_GRACE_MS: "2000", AIRPORT_RESTART_GRACE_MS: "400" });
		await mkTower(first.url, first.humanToken, "t1");
		const p1 = await mint(first.url, first.humanToken, { role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "p1" });
		const p2 = await mint(first.url, first.humanToken, { role: "pilot", tower_id: "t1", flight_id: "f2", terminal_key: "p2" });
		const p2b = await mint(first.url, first.humanToken, { role: "pilot", tower_id: "t1", flight_id: "f2b", terminal_key: "p2b" });
		const p3 = await mint(first.url, first.humanToken, { role: "pilot", tower_id: "t1", flight_id: "f3", terminal_key: "p3" });

		await registerSession(first.url, p1.raw, "t1", { key: "t1/f1@p1", terminal: "p1", run_id: "r1" });
		await registerSession(first.url, p2.raw, "t1", { key: "t1/f2@p2", terminal: "p2", run_id: "r2" });
		await registerSession(first.url, p2b.raw, "t1", { key: "t1/f2b@p2b", terminal: "p2b", run_id: "r2b" });
		await registerSession(first.url, p3.raw, "t1", { key: "t1/f3@p3", terminal: "p3", run_id: "r3" });
		const s1 = await openSse(first.url, p1.raw, "?tower_id=t1&run_id=r1");
		const s2b = await openSse(first.url, p2b.raw, "?tower_id=t1&run_id=r2b");
		expect(s1.res.status).toBe(200);
		expect(s2b.res.status).toBe(200);
		await waitForSession(first.url, first.humanToken, "t1", "t1/f1@p1", (s) => s.presence === "live");
		await waitForSession(first.url, first.humanToken, "t1", "t1/f2b@p2b", (s) => s.presence === "live");
		expect(
			(
				await fetch(`${first.url}/api/v1/towers/t1/sessions/${encodeURIComponent("t1/f3@p3")}/goodbye`, {
					method: "POST",
					headers: jsonBearer(p3.raw),
					body: JSON.stringify({ run_id: "r3" }),
				})
			).status,
		).toBe(200);

		first.proc.kill("SIGTERM");
		await first.proc.exited;
		s1.close();
		s2b.close();

		const second = await startServer(home, { AIRPORT_PRESENCE_GRACE_MS: "2000", AIRPORT_RESTART_GRACE_MS: "1500" });
		const b1 = await getSession(second.url, second.humanToken, "t1", "t1/f1@p1");
		const b2 = await getSession(second.url, second.humanToken, "t1", "t1/f2@p2");
		const b2b = await getSession(second.url, second.humanToken, "t1", "t1/f2b@p2b");
		const b3 = await getSession(second.url, second.humanToken, "t1", "t1/f3@p3");
		expect(b1!.presence).toBe("out_of_contact");
		expect(b1!.grace_until).not.toBeNull();
		expect(b2!.presence).toBe("out_of_contact");
		expect(b2!.grace_until).toBeNull();
		expect(b2b!.presence).toBe("out_of_contact");
		expect(b2b!.grace_until).not.toBeNull();
		expect(b3!.presence).toBe("ended");
		expect(b3!.grace_until).toBeNull();

		const s1b = await openSse(second.url, p1.raw, "?tower_id=t1&run_id=r1");
		expect(s1b.res.status).toBe(200);
		await waitForSession(second.url, second.humanToken, "t1", "t1/f1@p1", (s) => s.presence === "live" && s.grace_until === null);

		second.proc.kill("SIGKILL");
		await second.proc.exited;
		s1b.close();

		const third = await startServer(home, { AIRPORT_PRESENCE_GRACE_MS: "2000", AIRPORT_RESTART_GRACE_MS: "250" });
		const c1 = await getSession(third.url, third.humanToken, "t1", "t1/f1@p1");
		const c2b = await getSession(third.url, third.humanToken, "t1", "t1/f2b@p2b");
		expect(c1!.presence).toBe("out_of_contact");
		expect(c1!.grace_until).not.toBeNull();
		expect(c2b!.presence).toBe("out_of_contact");
		expect(c2b!.grace_until).toBe(b2b!.grace_until);
		const cleared = await waitForSession(
			third.url,
			third.humanToken,
			"t1",
			"t1/f1@p1",
			(s) => s.presence === "out_of_contact" && s.grace_until === null,
		);
		expect(cleared.grace_until).toBeNull();
	});

	test("goodbye, ended, run finality, restart in place, omitted run_id preservation, late goodbye/ended no-ops, forget_sessions, and no side effects", async () => {
		const home = mkHome();
		const { url, humanToken } = await startServer(home, { AIRPORT_PRESENCE_GRACE_MS: "100" });
		await mkTower(url, humanToken, "t1");
		const ctrl = await mint(url, humanToken, { role: "controller", tower_id: "t1", flight_id: null, terminal_key: "controller:t1" });
		const pilot = await mint(url, humanToken, { role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "p1" });

		const ticketRes = await fetch(`${url}/api/v1/tickets`, {
			method: "POST",
			headers: jsonBearer(ctrl.raw),
			body: JSON.stringify({ place_key: "/work/r-t1", place_label: "r", title: "Stay claimed", body: "Body" }),
		});
		const ticket = (await ticketRes.json()) as { id: number };
		expect(
			(
				await fetch(`${url}/api/v1/tickets/${ticket.id}/updates`, {
					method: "POST",
					headers: jsonBearer(ctrl.raw),
					body: JSON.stringify({ state: "ready", text: "ready" }),
				})
			).status,
		).toBe(201);
		expect(
			(
				await fetch(`${url}/api/v1/tickets/${ticket.id}/updates`, {
					method: "POST",
					headers: jsonBearer(pilot.raw),
					body: JSON.stringify({ state: "claimed", text: "working" }),
				})
			).status,
		).toBe(201);

		const key = "t1/f1@p1";
		const enc = encodeURIComponent(key);
		expect((await registerSession(url, pilot.raw, "t1", { key, terminal: "p1", run_id: "r1" })).status).toBe(201);
		const sse1 = await openSse(url, pilot.raw, "?tower_id=t1&run_id=r1");
		expect(sse1.res.status).toBe(200);
		await waitForSession(url, ctrl.raw, "t1", key, (s) => s.presence === "live");

		// Omitted run_id on live key keeps current run and does not close open connection.
		const rereg = await registerSession(url, pilot.raw, "t1", { key, terminal: "p1" });
		expect(rereg.status).toBe(201);
		expect(rereg.body.run_id).toBe("r1");
		expect(rereg.body.presence).toBe("live");

		// Pilot cannot call /ended (403); pilot can call /goodbye on own session.
		expect(
			(await fetch(`${url}/api/v1/towers/t1/sessions/${enc}/ended`, { method: "POST", headers: bearer(pilot.raw) })).status,
		).toBe(403);
		const bye = await fetch(`${url}/api/v1/towers/t1/sessions/${enc}/goodbye`, {
			method: "POST",
			headers: jsonBearer(pilot.raw),
			body: JSON.stringify({ run_id: "r1" }),
		});
		expect(bye.status).toBe(200);
		const byeBody = (await bye.json()) as SessionView;
		expect(byeBody.presence).toBe("ended");
		expect(byeBody.ended_reason).toBe("goodbye");
		expect(await waitEof(sse1.res)).toBe("eof");

		// Repeat /ended on same run is idempotent 200 preserving original ended_reason & presence_changed_at.
		const repeatEnded = await fetch(`${url}/api/v1/towers/t1/sessions/${enc}/ended`, {
			method: "POST",
			headers: jsonBearer(ctrl.raw),
			body: JSON.stringify({ run_id: "r1" }),
		});
		expect(repeatEnded.status).toBe(200);
		const repeatBody = (await repeatEnded.json()) as SessionView;
		expect(repeatBody.ended_reason).toBe("goodbye");
		expect(repeatBody.presence_changed_at).toBe(byeBody.presence_changed_at);

		// Ended run refuses SSE (409) and same-run re-register (409).
		expect((await openSse(url, pilot.raw, "?tower_id=t1&run_id=r1")).res.status).toBe(409);
		expect((await registerSession(url, pilot.raw, "t1", { key, terminal: "p1", run_id: "r1" })).status).toBe(409);

		// Restart in place on ended key with new run_id succeeds and connects.
		const r2 = await registerSession(url, pilot.raw, "t1", { key, terminal: "p1", run_id: "r2" });
		expect(r2.status).toBe(201);
		expect(r2.body.run_id).toBe("r2");
		expect(r2.body.presence).toBe("out_of_contact");
		expect(r2.body.ended_reason).toBeNull();
		const sse2 = await openSse(url, pilot.raw, "?tower_id=t1&run_id=r2");
		expect(sse2.res.status).toBe(200);
		await waitForSession(url, ctrl.raw, "t1", key, (s) => s.presence === "live");

		// Late goodbye and stale ended for r1 are 200 no-ops and leave r2 live.
		for (const ep of ["goodbye", "ended"]) {
			const res = await fetch(`${url}/api/v1/towers/t1/sessions/${enc}/${ep}`, {
				method: "POST",
				headers: jsonBearer(ctrl.raw),
				body: JSON.stringify({ run_id: "r1" }),
			});
			expect(res.status, ep).toBe(200);
			const body = (await res.json()) as SessionView;
			expect(body.run_id).toBe("r2");
			expect(body.presence).toBe("live");
		}
		expect((await openSse(url, pilot.raw, "?tower_id=t1&run_id=r1")).res.status).toBe(409);

		// New run_id on live key replaces run, resets to out_of_contact, closes r2's SSE, and rejects stale r2 SSE with 409.
		const r3 = await registerSession(url, pilot.raw, "t1", { key, terminal: "p1", run_id: "r3" });
		expect(r3.status).toBe(201);
		expect(r3.body.run_id).toBe("r3");
		expect(r3.body.presence).toBe("out_of_contact");
		expect(await waitEof(sse2.res)).toBe("eof");
		expect((await openSse(url, pilot.raw, "?tower_id=t1&run_id=r2")).res.status).toBe(409);

		// Connect r3, then controller /ended sets ended + process_gone + grace_until null and closes SSE.
		const sse3 = await openSse(url, pilot.raw, "?tower_id=t1&run_id=r3");
		expect(sse3.res.status).toBe(200);
		await waitForSession(url, ctrl.raw, "t1", key, (s) => s.presence === "live");
		const endedRes = await fetch(`${url}/api/v1/towers/t1/sessions/${enc}/ended`, {
			method: "POST",
			headers: jsonBearer(ctrl.raw),
			body: JSON.stringify({ run_id: "r3" }),
		});
		expect(endedRes.status).toBe(200);
		const endedBody = (await endedRes.json()) as SessionView;
		expect(endedBody.presence).toBe("ended");
		expect(endedBody.ended_reason).toBe("process_gone");
		expect(endedBody.grace_until).toBeNull();
		expect(await waitEof(sse3.res)).toBe("eof");

		// Re-registering an ended key with run_id omitted generates a fresh run_<hex>, then forget_sessions closes its SSE.
		const r4 = await registerSession(url, pilot.raw, "t1", { key, terminal: "p1" });
		expect(r4.status).toBe(201);
		expect(r4.body.run_id).toMatch(/^run_[0-9a-f]{16}$/);
		expect(r4.body.presence).toBe("out_of_contact");
		expect(r4.body.ended_reason).toBeNull();
		const sse4 = await openSse(url, pilot.raw, `?tower_id=t1&run_id=${r4.body.run_id}`);
		expect(sse4.res.status).toBe(200);
		await waitForSession(url, ctrl.raw, "t1", key, (s) => s.presence === "live");
		expect(
			(await fetch(`${url}/api/v1/towers/t1/sessions?prefix=${encodeURIComponent("t1/f1@")}`, { method: "DELETE", headers: bearer(ctrl.raw) }))
				.status,
		).toBe(204);
		expect(await waitEof(sse4.res)).toBe("eof");

		// Ticket claim and pilot token remain untouched.
		const ticketAfter = (await (await fetch(`${url}/api/v1/tickets/${ticket.id}`, { headers: bearer(ctrl.raw) })).json()) as {
			ticket: { state: string; holder: string | null };
		};
		expect(ticketAfter.ticket.state).toBe("claimed");
		expect(ticketAfter.ticket.holder).toBe("t1/f1@p1");
		expect((await fetch(`${url}/api/v1/auth/me`, { headers: bearer(pilot.raw) })).status).toBe(200);
	});

	test("upgrades a schema v13 database copy to v14 preserving rows with default out_of_contact presence and non-null run_id", async () => {
		const home = mkHome("airport-v13-");
		const dbPath = path.join(home, "airport.db");
		const seed = await startServer(home);
		await mkTower(seed.url, seed.humanToken, "t1");
		const pilot = await mint(seed.url, seed.humanToken, { role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "p1" });
		expect((await registerSession(seed.url, pilot.raw, "t1", { key: "t1/f1@p1", terminal: "p1" })).status).toBe(201);
		seed.proc.kill("SIGTERM");
		await seed.proc.exited;

		const copyHome = mkHome("airport-v13-copy-");
		const copyDb = path.join(copyHome, "airport.db");
		const srcDb = new Database(dbPath);
		try {
			srcDb.exec(`VACUUM INTO '${copyDb.replaceAll("'", "''")}'`);
		} finally {
			srcDb.close();
		}
		fs.copyFileSync(path.join(home, "human-token"), path.join(copyHome, "human-token"));

		const db = new Database(copyDb);
		try {
			db.run("PRAGMA foreign_keys = OFF");
			db.run("ALTER TABLE towers DROP COLUMN created_log_cursor");
			db.run("CREATE TABLE sessions_v13 (tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE, key TEXT NOT NULL, terminal TEXT NOT NULL, worktree TEXT, omp_session_id TEXT, PRIMARY KEY (tower_id, key))");
			db.run("INSERT INTO sessions_v13 SELECT tower_id, key, terminal, worktree, omp_session_id FROM sessions");
			db.run("DROP TABLE sessions");
			db.run("ALTER TABLE sessions_v13 RENAME TO sessions");
			db.run("CREATE UNIQUE INDEX idx_sessions_omp_session_id ON sessions (omp_session_id) WHERE omp_session_id IS NOT NULL");
			db.run("PRAGMA user_version = 13");
		} finally {
			db.close();
		}

		const upgraded = await startServer(copyHome);
		const checkDb = new Database(copyDb, { readonly: true });
		try {
			const ver = checkDb.query("PRAGMA user_version").get() as { user_version: number };
			expect(ver.user_version).toBeGreaterThanOrEqual(14);
		} finally {
			checkDb.close();
		}
		const row = await getSession(upgraded.url, upgraded.humanToken, "t1", "t1/f1@p1");
		expect(row).toBeDefined();
		expect(row!.presence).toBe("out_of_contact");
		expect(row!.run_id).toMatch(/^migrated-\d+$/);
		expect(row!.ended_reason).toBeNull();
		expect(row!.grace_until).toBeNull();
	});

	test("exposes derived session presence on flights and towers and omits fields when absent", async () => {
		const home = mkHome("airport-views-");
		const { url, humanToken } = await startServer(home);
		await mkTower(url, humanToken, "t1");
		const ctrl = await mint(url, humanToken, {
			role: "controller",
			tower_id: "t1",
			flight_id: null,
			terminal_key: "controller:t1",
		});
		const pilot = await mint(url, humanToken, {
			role: "pilot",
			tower_id: "t1",
			flight_id: "falcon-10",
			terminal_key: "p1",
		});

		const putRes = await fetch(`${url}/api/v1/towers/t1/flights/falcon-10`, {
			method: "PUT",
			headers: jsonBearer(ctrl.raw),
			body: JSON.stringify({
				id: "falcon-10",
				title: "Presence views",
				charter: "Test views",
				repo: { key: "/work/r-t1", label: "r", main: "/work/p-t1" },
				effort: "med",
				terminal: "p1",
				launched: 1000,
				copy: { kind: "full", path: "/work/wt-falcon", branch: "b1", base: "main" },
			}),
		});
		expect(putRes.status).toBe(200);
		const flightBefore = (await putRes.json()) as Record<string, unknown>;
		expect("presence" in flightBefore).toBe(false);
		const towerBefore = (await (await fetch(`${url}/api/v1/towers/t1`, { headers: bearer(humanToken) })).json()) as Record<string, unknown>;
		expect("controller_presence" in towerBefore).toBe(false);

		expect((await registerSession(url, pilot.raw, "t1", { key: "t1/falcon-10@p1", terminal: "p1", run_id: "r1" })).status).toBe(201);
		const pilotSse = await openSse(url, pilot.raw, "?tower_id=t1&run_id=r1");
		expect(pilotSse.res.status).toBe(200);
		await waitForSession(url, ctrl.raw, "t1", "t1/falcon-10@p1", (s) => s.presence === "live");
		const flightsAfter = (await (await fetch(`${url}/api/v1/towers/t1/flights`, { headers: bearer(ctrl.raw) })).json()) as {
			flights: Array<{ presence?: string; run_id?: string }>;
		};
		expect(flightsAfter.flights[0]!.presence).toBe("live");
		expect(flightsAfter.flights[0]!.run_id).toBe("r1");

		expect((await registerSession(url, ctrl.raw, "t1", { key: "controller:t1", terminal: "controller:t1", run_id: "cr1" })).status).toBe(201);
		const ctrlSse = await openSse(url, ctrl.raw, "?tower_id=t1&run_id=cr1");
		expect(ctrlSse.res.status).toBe(200);
		await waitForSession(url, humanToken, "t1", "controller:t1", (s) => s.presence === "live");
		const towerAfter = (await (await fetch(`${url}/api/v1/towers/t1`, { headers: bearer(humanToken) })).json()) as {
			controller_presence?: string;
		};
		expect(towerAfter.controller_presence).toBe("live");
	});

	test("refuses another flight holding the same working copy or omp_session_id, while allowing same flight and ended runs", async () => {
		const home = mkHome("airport-conflict-");
		const { url, humanToken } = await startServer(home);
		await mkTower(url, humanToken, "t1");
		await mkTower(url, humanToken, "t2");
		const p1 = await mint(url, humanToken, { role: "pilot", tower_id: "t1", flight_id: "falcon-10", terminal_key: "p1" });
		const p1New = await mint(url, humanToken, { role: "pilot", tower_id: "t1", flight_id: "falcon-10", terminal_key: "p1b" });
		const p2 = await mint(url, humanToken, { role: "pilot", tower_id: "t2", flight_id: "heron-20", terminal_key: "p2" });

		expect(
			(await registerSession(url, p1.raw, "t1", { key: "t1/falcon-10@p1", terminal: "p1", run_id: "r1", worktree: "/work/wt-shared" })).status,
		).toBe(201);
		expect(
			(
				await fetch(`${url}/api/v1/towers/t1/sessions/${encodeURIComponent("t1/falcon-10@p1")}`, {
					method: "PATCH",
					headers: jsonBearer(p1.raw),
					body: JSON.stringify({ terminal: "p1", omp_session_id: "omp-10001" }),
				})
			).status,
		).toBe(200);

		// Cross-tower conflict names the flight without leaking the other tower's session key.
		const conflictPost = await registerSession(url, p2.raw, "t2", {
			key: "t2/heron-20@p2",
			terminal: "p2",
			run_id: "r2",
			worktree: "/work/wt-shared",
		});
		expect(conflictPost.status).toBe(409);
		expect(conflictPost.body.message).toBe("working copy already held by flight falcon-10");

		expect((await registerSession(url, p2.raw, "t2", { key: "t2/heron-20@p2", terminal: "p2", run_id: "r2" })).status).toBe(201);
		const conflictPatchWt = await fetch(`${url}/api/v1/towers/t2/sessions/${encodeURIComponent("t2/heron-20@p2")}`, {
			method: "PATCH",
			headers: jsonBearer(p2.raw),
			body: JSON.stringify({ terminal: "p2", worktree: "/work/wt-shared" }),
		});
		expect(conflictPatchWt.status).toBe(409);
		expect(((await conflictPatchWt.json()) as { message: string }).message).toBe("working copy already held by flight falcon-10");

		const conflictPatchOmp = await fetch(`${url}/api/v1/towers/t2/sessions/${encodeURIComponent("t2/heron-20@p2")}`, {
			method: "PATCH",
			headers: jsonBearer(p2.raw),
			body: JSON.stringify({ terminal: "p2", omp_session_id: "omp-10001" }),
		});
		expect(conflictPatchOmp.status).toBe(409);
		expect(((await conflictPatchOmp.json()) as { message: string }).message).toBe("omp session id already held by flight falcon-10");

		// Same flight registering a new terminal in its own working copy and continuing its omp_session_id is allowed.
		expect(
			(
				await registerSession(url, p1New.raw, "t1", {
					key: "t1/falcon-10@p1b",
					terminal: "p1b",
					run_id: "r1b",
					worktree: "/work/wt-shared",
					omp_session_id: "omp-10001",
				})
			).status,
		).toBe(201);

		// Ending falcon-10 releases BOTH its working copy and its omp_session_id so heron-20 can claim both.
		for (const k of ["t1/falcon-10@p1", "t1/falcon-10@p1b"]) {
			expect(
				(
					await fetch(`${url}/api/v1/towers/t1/sessions/${encodeURIComponent(k)}/ended`, {
						method: "POST",
						headers: bearer(humanToken),
					})
				).status,
			).toBe(200);
		}
		const afterEnd = await fetch(`${url}/api/v1/towers/t2/sessions/${encodeURIComponent("t2/heron-20@p2")}`, {
			method: "PATCH",
			headers: jsonBearer(p2.raw),
			body: JSON.stringify({ terminal: "p2", worktree: "/work/wt-shared", omp_session_id: "omp-10001" }),
		});
		expect(afterEnd.status).toBe(200);
	});
});
