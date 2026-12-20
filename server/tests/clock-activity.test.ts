import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";

interface SessionView {
	key: string;
	terminal: string;
	run_id: string;
	presence: "live" | "out_of_contact" | "ended";
	activity: "working" | "idle" | "blocked" | "error" | null;
	activity_changed_at: number | null;
}

interface InboxResponse {
	counts: { total: number; updates: number; messages: number; conditions: number };
	conditions: Array<{ flight_terminal: string; condition: string; hold_number?: number }>;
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

function mkHome(prefix = "airport-clock-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

async function startServer(home: string, extraEnv: Record<string, string> = {}) {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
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
					// Not listening yet.
				}
			}
		}
		if (proc.exitCode !== null) {
			const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
			throw new Error(`airport-server exited ${proc.exitCode}: ${stderr}`);
		}
		await Bun.sleep(25);
	}
	throw new Error("airport-server did not become ready");
}

async function req<T>(url: string, token: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
	const res = await fetch(url, {
		...init,
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
	});
	const text = await res.text();
	return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

async function createTower(baseUrl: string, humanToken: string, id: string, place_key: string) {
	expect(
		(
			await req(`${baseUrl}/api/v1/towers`, humanToken, {
				method: "POST",
				body: JSON.stringify({ id, place_key, place_path: place_key }),
			})
		).status,
	).toBe(201);
}

async function mintToken(
	baseUrl: string,
	humanToken: string,
	role: "controller" | "pilot",
	tower_id: string,
	flight_id?: string,
	terminal_key?: string,
): Promise<string> {
	const res = await req<{ token_file: string }>(`${baseUrl}/api/v1/tokens`, humanToken, {
		method: "POST",
		body: JSON.stringify({
			role,
			tower_id,
			flight_id: flight_id ?? null,
			terminal_key: terminal_key ?? (role === "controller" ? `controller:${tower_id}` : "p1"),
		}),
	});
	expect(res.status).toBe(201);
	return fs.readFileSync(res.body.token_file, "utf8").trim();
}

async function putFlight(
	baseUrl: string,
	token: string,
	towerId: string,
	id: string,
	terminal: string,
	launched = Date.now(),
) {
	const res = await req(`${baseUrl}/api/v1/towers/${towerId}/flights/${id}`, token, {
		method: "PUT",
		body: JSON.stringify({
			id,
			title: `flight ${id}`,
			charter: "c",
			repo: { key: "/work/p1/.git", label: "p1", main: "/work/p1", folder: null },
			effort: "med",
			terminal,
			launched,
			copy: { kind: "full", path: `/work/wt/${id}`, branch: `feat/${id}`, base: "refs/remotes/origin/main", custom: null },
		}),
	});
	expect(res.status).toBe(200);
}

async function connectSse(baseUrl: string, token: string, query: string) {
	const ac = new AbortController();
	aborters.push(ac);
	const res = await fetch(`${baseUrl}/api/v1/events${query}`, {
		headers: { Authorization: `Bearer ${token}` },
		signal: ac.signal,
	});
	expect(res.status).toBe(200);
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	const events: Array<{ event?: string; data: string }> = [];
	let buf = "";
	(async () => {
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				let idx: number;
				while ((idx = buf.indexOf("\n\n")) !== -1) {
					const block = buf.slice(0, idx);
					buf = buf.slice(idx + 2);
					let event: string | undefined;
					const dataLines: string[] = [];
					for (const line of block.split("\n")) {
						if (line.startsWith("event:")) event = line.slice(6).trim();
						else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
					}
					if (dataLines.length > 0) events.push({ event, data: dataLines.join("\n") });
				}
			}
		} catch {
			// Aborted.
		}
	})();
	return { events, close: () => ac.abort() };
}

async function waitFor<T>(fn: () => Promise<T | false | undefined>, timeoutMs = 2500): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const v = await fn();
		if (v) return v;
		await Bun.sleep(25);
	}
	throw new Error("timed out waiting for condition");
}

async function waitForPresence(
	baseUrl: string,
	token: string,
	towerId: string,
	key: string,
	expected: SessionView["presence"],
) {
	await waitFor(async () => {
		const res = await req<{ sessions: SessionView[] }>(
			`${baseUrl}/api/v1/towers/${encodeURIComponent(towerId)}/sessions`,
			token,
		);
		return res.status === 200 && res.body.sessions.find((s) => s.key === key)?.presence === expected;
	});
}

describe("session activity report and server clock", () => {
	test("activity report enforces auth, idempotency, stale run_id 200 no-op, ended 409, and null default", async () => {
		const home = mkHome();
		const { url, humanToken } = await startServer(home);
		await createTower(url, humanToken, "t1", "/work/p1");
		const pilot1 = await mintToken(url, humanToken, "pilot", "t1", "f1", "p1");
		const pilot2 = await mintToken(url, humanToken, "pilot", "t1", "f2", "p2");

		const reg = await req<SessionView>(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r1" }),
		});
		expect(reg.status).toBe(201);
		expect(reg.body.activity).toBeNull();
		expect(reg.body.activity_changed_at).toBeNull();

		await connectSse(url, pilot1, `?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`);
		await waitForPresence(url, humanToken, "t1", "t1/f1@p1", "live");

		// Pilot reports idle -> 200 with timestamp.
		const rIdle1 = await req<SessionView>(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "idle", run_id: "r1" }),
		});
		expect(rIdle1.status).toBe(200);
		expect(rIdle1.body.activity).toBe("idle");
		expect(typeof rIdle1.body.activity_changed_at).toBe("number");
		const t1 = rIdle1.body.activity_changed_at!;

		// Repeated idle is idempotent and preserves activity_changed_at.
		await Bun.sleep(30);
		const rIdle2 = await req<SessionView>(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "idle", run_id: "r1" }),
		});
		expect(rIdle2.status).toBe(200);
		expect(rIdle2.body.activity_changed_at).toBe(t1);

		// Other pilot gets 403.
		const forbidden = await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot2, {
			method: "POST",
			body: JSON.stringify({ activity: "working", run_id: "r1" }),
		});
		expect(forbidden.status).toBe(403);

		// End current run -> stale run_id still returns 200 no-op; matching/omitted returns 409.
		expect(
			(
				await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/goodbye`, pilot1, {
					method: "POST",
					body: JSON.stringify({ run_id: "r1" }),
				})
			).status,
		).toBe(200);

		const stale = await req<SessionView>(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "working", run_id: "r0" }),
		});
		expect(stale.status).toBe(200);
		expect(stale.body.presence).toBe("ended");

		const endedMatch = await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "working", run_id: "r1" }),
		});
		expect(endedMatch.status).toBe(409);

		const endedOmit = await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "working" }),
		});
		expect(endedOmit.status).toBe(409);
	});

	test("server clock fires idle once per spell for claimed/assigned tickets and never for ticketless flights", async () => {
		const home = mkHome();
		const { url, humanToken } = await startServer(home, {
			AIRPORT_IDLE_MS: "200",
			AIRPORT_CLOCK_TICK_MS: "40",
		});
		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");
		const pilot1 = await mintToken(url, humanToken, "pilot", "t1", "f1", "p1");
		const pilot2 = await mintToken(url, humanToken, "pilot", "t1", "f2", "p2");

		await putFlight(url, humanToken, "t1", "f1", "p1");
		await putFlight(url, humanToken, "t1", "f2", "p2");
		await req(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r1" }),
		});
		await req(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f2@p2", terminal: "p2", run_id: "r2" }),
		});
		await connectSse(url, pilot1, `?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`);
		await connectSse(url, pilot2, `?tower_id=t1&session_key=${encodeURIComponent("t1/f2@p2")}&run_id=r2`);
		const ctrlSse = await connectSse(url, ctrl, "?tower_id=t1&scope=inbox_unread_updated");
		await waitForPresence(url, humanToken, "t1", "t1/f1@p1", "live");
		await waitForPresence(url, humanToken, "t1", "t1/f2@p2", "live");

		// Create a ready ticket and assign it to f1 (unclaimed assignment qualifies for idle).
		// Create a ticket, mark it ready, and assign it to f1 (unclaimed assignment qualifies for idle).
		const tkt = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "work", body: "b" }),
		});
		expect(tkt.status).toBe(201);
		expect(
			(
				await req(`${url}/api/v1/tickets/${tkt.body.id}/updates`, ctrl, {
					method: "POST",
					body: JSON.stringify({ state: "ready", text: "ready" }),
				})
			).status,
		).toBe(201);
		expect(
			(
				await req(`${url}/api/v1/tickets/${tkt.body.id}/assignment`, ctrl, {
					method: "PUT",
					body: JSON.stringify({ terminal_key: "p1" }),
				})
			).status,
		).toBe(200);

		// Both f1 (has assigned ticket) and f2 (ticketless) report idle.
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "idle", run_id: "r1" }),
		});
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff2%40p2/activity`, pilot2, {
			method: "POST",
			body: JSON.stringify({ activity: "idle", run_id: "r2" }),
		});

		// Clock tick crosses 200ms -> f1 gets idle (pushed via SSE), f2 never gets idle.
		await waitFor(async () => {
			const inbox = await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
			return inbox.body.conditions.some((c) => c.flight_terminal === "f1@p1" && c.condition === "idle");
		});
		const inbox1 = await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
		expect(inbox1.body.conditions).toEqual([{ flight_terminal: "f1@p1", condition: "idle" }]);
		expect(inbox1.body.conditions.some((c) => c.flight_terminal === "f2@p2")).toBe(false);
		await waitFor(async () =>
			ctrlSse.events.some((e) => e.event === "inbox_unread_updated" && JSON.parse(e.data).data.conditions === 1),
		);

		// Mark idle read -> pushes conditions: 0 and staying idle does not re-announce.
		const eventsBeforeRead = ctrlSse.events.length;
		await req(`${url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ conditions: [{ flight_terminal: "f1@p1", condition: "idle" }] }),
		});
		await waitFor(async () =>
			ctrlSse.events
				.slice(eventsBeforeRead)
				.some((e) => e.event === "inbox_unread_updated" && JSON.parse(e.data).data.conditions === 0),
		);
		await Bun.sleep(100);
		expect((await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toEqual([]);

		// Claimed ticket also qualifies for idle (f2 claims a ticket while already idle -> crosses threshold).
		const tkt2 = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "claim work", body: "b" }),
		});
		await req(`${url}/api/v1/tickets/${tkt2.body.id}/updates`, ctrl, {
			method: "POST",
			body: JSON.stringify({ state: "ready", text: "ready" }),
		});
		expect(
			(
				await req(`${url}/api/v1/tickets/${tkt2.body.id}/updates`, pilot2, {
					method: "POST",
					body: JSON.stringify({ state: "claimed", text: "claiming" }),
				})
			).status,
		).toBe(201);
		await waitFor(async () => {
			const inbox = await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
			return inbox.body.conditions.some((c) => c.flight_terminal === "f2@p2" && c.condition === "idle");
		});
		// Reporting working clears the idle mark synchronously -> a second idle spell >= 200ms announces again.
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "working", run_id: "r1" }),
		});
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "idle", run_id: "r1" }),
		});
		await waitFor(async () => {
			const inbox = await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
			return inbox.body.conditions.some((c) => c.flight_terminal === "f1@p1" && c.condition === "idle");
		});
	});

	test("server restart preserves idle activity_changed_at, acknowledged marks, and in-flight idle window for a second flight", async () => {
		const home = mkHome("airport-clock-restart-");
		const env = {
			AIRPORT_IDLE_MS: "300",
			AIRPORT_CLOCK_TICK_MS: "40",
			AIRPORT_RESTART_GRACE_MS: "700",
		};
		const first = await startServer(home, env);
		await createTower(first.url, first.humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(first.url, first.humanToken, "controller", "t1");
		const pilot1 = await mintToken(first.url, first.humanToken, "pilot", "t1", "f1", "p1");
		const pilot2 = await mintToken(first.url, first.humanToken, "pilot", "t1", "f2", "p2");
		await putFlight(first.url, first.humanToken, "t1", "f1", "p1");
		await putFlight(first.url, first.humanToken, "t1", "f2", "p2");
		await req(`${first.url}/api/v1/towers/t1/sessions`, first.humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r1" }),
		});
		await req(`${first.url}/api/v1/towers/t1/sessions`, first.humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f2@p2", terminal: "p2", run_id: "r2" }),
		});
		const sse1 = await connectSse(
			first.url,
			pilot1,
			`?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`,
		);
		const sse2 = await connectSse(
			first.url,
			pilot2,
			`?tower_id=t1&session_key=${encodeURIComponent("t1/f2@p2")}&run_id=r2`,
		);
		await waitForPresence(first.url, first.humanToken, "t1", "t1/f1@p1", "live");
		await waitForPresence(first.url, first.humanToken, "t1", "t1/f2@p2", "live");

		for (const [title, term] of [
			["hold-1", "p1"],
			["hold-2", "p2"],
		] as const) {
			const tkt = await req<{ id: number }>(`${first.url}/api/v1/tickets`, first.humanToken, {
				method: "POST",
				body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title, body: "b" }),
			});
			await req(`${first.url}/api/v1/tickets/${tkt.body.id}/updates`, ctrl, {
				method: "POST",
				body: JSON.stringify({ state: "ready", text: "ready" }),
			});
			await req(`${first.url}/api/v1/tickets/${tkt.body.id}/assignment`, ctrl, {
				method: "PUT",
				body: JSON.stringify({ terminal_key: term }),
			});
		}

		// f1 goes idle, crosses 300ms, and is acknowledged before restart.
		const idle1 = await req<SessionView>(`${first.url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "idle", run_id: "r1" }),
		});
		const origChangedAt1 = idle1.body.activity_changed_at!;
		await waitFor(async () => {
			const inbox = await req<InboxResponse>(`${first.url}/api/v1/towers/t1/inbox`, ctrl);
			return inbox.body.conditions.some((c) => c.flight_terminal === "f1@p1" && c.condition === "idle");
		});
		await req(`${first.url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ conditions: [{ flight_terminal: "f1@p1", condition: "idle" }] }),
		});

		// f2 goes idle shortly before restart (below 300ms) and must cross 300ms after reconnect without resetting.
		const idle2 = await req<SessionView>(`${first.url}/api/v1/towers/t1/sessions/t1%2Ff2%40p2/activity`, pilot2, {
			method: "POST",
			body: JSON.stringify({ activity: "idle", run_id: "r2" }),
		});
		const origChangedAt2 = idle2.body.activity_changed_at!;
		await Bun.sleep(100);

		sse1.close();
		sse2.close();
		first.proc.kill("SIGTERM");
		await first.proc.exited;

		// Restart server and reconnect both pilots within restart grace.
		const second = await startServer(home, env);
		await connectSse(second.url, pilot1, `?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`);
		await connectSse(second.url, pilot2, `?tower_id=t1&session_key=${encodeURIComponent("t1/f2@p2")}&run_id=r2`);

		// f2 crosses the 300ms threshold using its preserved pre-restart timestamp, while f1 stays acknowledged.
		await waitFor(async () => {
			const inbox = await req<InboxResponse>(`${second.url}/api/v1/towers/t1/inbox`, ctrl);
			return inbox.body.conditions.some((c) => c.flight_terminal === "f2@p2" && c.condition === "idle");
		});
		const inboxAfter = await req<InboxResponse>(`${second.url}/api/v1/towers/t1/inbox`, ctrl);
		expect(inboxAfter.body.conditions).toEqual([{ flight_terminal: "f2@p2", condition: "idle" }]);

		const sessions = await req<{ sessions: SessionView[] }>(
			`${second.url}/api/v1/towers/t1/sessions`,
			second.humanToken,
		);
		expect(sessions.body.sessions.find((s) => s.key === "t1/f1@p1")!.activity_changed_at).toBe(origChangedAt1);
		expect(sessions.body.sessions.find((s) => s.key === "t1/f2@p2")!.activity_changed_at).toBe(origChangedAt2);
	});

	test("evaluates unregistered, blocked, error, and precedence correctly", async () => {
		const home = mkHome("airport-cond-");
		const { url, humanToken } = await startServer(home, {
			AIRPORT_UNREGISTERED_MS: "150",
			AIRPORT_CLOCK_TICK_MS: "40",
		});
		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");
		const pilot1 = await mintToken(url, humanToken, "pilot", "t1", "f1", "p1");

		// Unregistered flight launched > 150ms ago -> unregistered condition.
		await putFlight(url, humanToken, "t1", "f-unreg", "p9", Date.now() - 500);
		await putFlight(url, humanToken, "t1", "f1", "p1");
		await req(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r1" }),
		});
		await connectSse(url, pilot1, `?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`);
		await waitForPresence(url, humanToken, "t1", "t1/f1@p1", "live");

		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "blocked", run_id: "r1" }),
		});

		const inbox1 = await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
		expect(inbox1.body.conditions).toContainEqual({ flight_terminal: "f-unreg@p9", condition: "unregistered" });
		expect(inbox1.body.conditions).toContainEqual({ flight_terminal: "f1@p1", condition: "blocked" });

		// Switching to error replaces blocked.
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "error", run_id: "r1" }),
		});
		const inbox2 = await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
		expect(inbox2.body.conditions).toContainEqual({ flight_terminal: "f1@p1", condition: "error" });

		// Ending session takes precedence over error.
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/goodbye`, pilot1, {
			method: "POST",
			body: JSON.stringify({ run_id: "r1" }),
		});
		const inbox3 = await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
		expect(inbox3.body.conditions).toContainEqual({ flight_terminal: "f1@p1", condition: "ended" });
	});

	test("out_of_contact pushes on disconnect expiry, skips startup window, and clears synchronously on reconnect for a second spell", async () => {
		const home = mkHome("airport-e13-");
		const { url, humanToken } = await startServer(home, {
			AIRPORT_PRESENCE_GRACE_MS: "120",
			AIRPORT_CLOCK_TICK_MS: "40",
		});
		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");
		const pilot = await mintToken(url, humanToken, "pilot", "t1", "f1", "p1");
		await putFlight(url, humanToken, "t1", "f1", "p1");
		const ctrlSse = await connectSse(url, ctrl, "?tower_id=t1&scope=inbox_unread_updated");

		// Fresh registration must not flash out_of_contact during startup window.
		await req(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r1" }),
		});
		expect((await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toEqual([]);

		// First spell: connect SSE, drop SSE, wait for grace expiry -> out_of_contact in inbox & pushed.
		const sse1 = await connectSse(url, pilot, `?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`);
		await waitForPresence(url, humanToken, "t1", "t1/f1@p1", "live");
		sse1.close();
		await waitFor(async () => {
			const inbox = await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
			return inbox.body.conditions.some((c) => c.flight_terminal === "f1@p1" && c.condition === "out_of_contact");
		});
		await waitFor(async () =>
			ctrlSse.events.some((e) => e.event === "inbox_unread_updated" && JSON.parse(e.data).data.conditions === 1),
		);

		// Acknowledge out_of_contact, then reconnect -> on_sse_connect clears the mark synchronously.
		await req(`${url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ conditions: [{ flight_terminal: "f1@p1", condition: "out_of_contact" }] }),
		});
		const sse2 = await connectSse(url, pilot, `?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`);
		await waitForPresence(url, humanToken, "t1", "t1/f1@p1", "live");
		sse2.close();

		// Second spell must announce again (fails if on_sse_connect mark clearing is reverted).
		await waitFor(async () => {
			const inbox = await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
			return inbox.body.conditions.some((c) => c.flight_terminal === "f1@p1" && c.condition === "out_of_contact");
		});
	});

	test("recovery clears marks on new run, plan resume, and delete_flight while preserving unplaced and shared marks", async () => {
		const home = mkHome("airport-recovery-");
		const { url, humanToken } = await startServer(home, {
			AIRPORT_IDLE_MS: "100",
			AIRPORT_UNREGISTERED_MS: "180",
			AIRPORT_CLOCK_TICK_MS: "40",
		});
		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");
		const pilot1 = await mintToken(url, humanToken, "pilot", "t1", "f1", "p1");

		// Unregistered is absent before threshold and appears after AIRPORT_UNREGISTERED_MS.
		await putFlight(url, humanToken, "t1", "f-wait", "p9", Date.now());
		expect(
			(await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions.some(
				(c) => c.flight_terminal === "f-wait@p9",
			),
		).toBe(false);
		await waitFor(async () => {
			const inbox = await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
			return inbox.body.conditions.some((c) => c.flight_terminal === "f-wait@p9" && c.condition === "unregistered");
		});

		// Register f1@p1 with omp_session_id, create a held plan -> held with hold_number: 1, beats idle, loses to blocked.
		await putFlight(url, humanToken, "t1", "f1", "p1");
		await req(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r1" }),
		});
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1`, humanToken, {
			method: "PATCH",
			body: JSON.stringify({ terminal: "p1", omp_session_id: "omp-f1" }),
		});
		await connectSse(url, pilot1, `?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`);
		await waitForPresence(url, humanToken, "t1", "t1/f1@p1", "live");

		const planRes = await req<{ id: number }>(`${url}/api/v1/plans`, pilot1, {
			method: "POST",
			body: JSON.stringify({
				omp_session_id: "omp-f1",
				base: "main",
				objectives: ["obj"],
				tickets: [],
				steps: [
					{ id: "build", kind: "build", goal: "Build it", criteria: ["tests pass"] },
					{ id: "review", kind: "review", goal: "Review it", criteria: [] },
				],
			}),
		});
		expect(planRes.status).toBe(201);
		expect(
			(
				await req(`${url}/api/v1/plans/${planRes.body.id}/act`, pilot1, {
					method: "POST",
					body: JSON.stringify({ by: "pilot", act: { op: "start", id: "build" } }),
				})
			).status,
		).toBe(200);
		expect(
			(
				await req(`${url}/api/v1/plans/${planRes.body.id}/act`, pilot1, {
					method: "POST",
					body: JSON.stringify({ by: "pilot", act: { op: "drop", id: "build", reason: "need ok" } }),
				})
			).status,
		).toBe(200);

		// Held beats idle (f1 reports idle and holds an assigned ticket, yet inbox shows held with hold_number: 1).
		const tkt = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "held-t", body: "b" }),
		});
		await req(`${url}/api/v1/tickets/${tkt.body.id}/updates`, ctrl, {
			method: "POST",
			body: JSON.stringify({ state: "ready", text: "ready" }),
		});
		await req(`${url}/api/v1/tickets/${tkt.body.id}/assignment`, ctrl, {
			method: "PUT",
			body: JSON.stringify({ terminal_key: "p1" }),
		});
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "idle", run_id: "r1" }),
		});
		await Bun.sleep(130);
		expect((await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toContainEqual({
			flight_terminal: "f1@p1",
			condition: "held",
			hold_number: 1,
		});

		// Blocked beats held.
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "blocked", run_id: "r1" }),
		});
		expect((await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toContainEqual({
			flight_terminal: "f1@p1",
			condition: "blocked",
		});
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "working", run_id: "r1" }),
		});

		// Mark held read, then act_on_plan leaves held -> held mark is removed from flight_conditions synchronously.
		await req(`${url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ conditions: [{ flight_terminal: "f1@p1", condition: "held", hold_number: 1 }] }),
		});
		expect(
			(
				await req(`${url}/api/v1/plans/${planRes.body.id}/act`, ctrl, {
					method: "POST",
					body: JSON.stringify({ by: "controller", act: { op: "answer", action: "refuse", words: "keep", holds: 1 } }),
				})
			).status,
		).toBe(200);
		const ctrlStateAfterResume = await req<{ conditions: Array<{ flight_terminal: string; condition: string }> }>(
			`${url}/api/v1/towers/t1/controller`,
			ctrl,
		);
		expect(ctrlStateAfterResume.body.conditions.some((c) => c.flight_terminal === "f1@p1" && c.condition === "held")).toBe(
			false,
		);

		// End r1, mark ended read, register new run r2 -> ended mark cleared synchronously, so ending r2 announces again.
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/goodbye`, pilot1, {
			method: "POST",
			body: JSON.stringify({ run_id: "r1" }),
		});
		await req(`${url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ conditions: [{ flight_terminal: "f1@p1", condition: "ended" }] }),
		});
		await req(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r2" }),
		});
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/goodbye`, pilot1, {
			method: "POST",
			body: JSON.stringify({ run_id: "r2" }),
		});
		expect((await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toContainEqual({
			flight_terminal: "f1@p1",
			condition: "ended",
		});

		// delete_flight removes server-owned ended mark on f1@p1 while preserving machine-only shared mark on f-wait@p9.
		await req(`${url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ conditions: [{ flight_terminal: "f1@p1", condition: "ended" }] }),
		});
		await req(`${url}/api/v1/towers/t1/controller/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ cursor: 0, conditions: [{ flight_terminal: "f-wait@p9", condition: "shared" }] }),
		});
		expect((await req(`${url}/api/v1/towers/t1/flights/f1?terminal=p1`, humanToken, { method: "DELETE" })).status).toBe(204);
		expect((await req(`${url}/api/v1/towers/t1/flights/f-wait?terminal=p9`, humanToken, { method: "DELETE" })).status).toBe(
			204,
		);
		const stateAfterDel = await req<{ conditions: Array<{ flight_terminal: string; condition: string }> }>(
			`${url}/api/v1/towers/t1/controller`,
			ctrl,
		);
		expect(stateAfterDel.body.conditions.some((c) => c.flight_terminal === "f1@p1")).toBe(false);
		expect(stateAfterDel.body.conditions).toContainEqual({ flight_terminal: "f-wait@p9", condition: "shared" });
	});

	test("second spells announce again for out_of_contact, held with new hold number, and error->idle->error while preserving unplaced", async () => {
		const home = mkHome("airport-clock-second-spell-");
		const { url, humanToken } = await startServer(home, {
			AIRPORT_IDLE_MS: "250",
			AIRPORT_CLOCK_TICK_MS: "40",
			AIRPORT_PRESENCE_GRACE_MS: "80",
		});
		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");
		const pilot1 = await mintToken(url, humanToken, "pilot", "t1", "f1");
		await putFlight(url, humanToken, "t1", "f1", "p1");
		await req(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r1" }),
		});

		// out_of_contact spell 1: connect -> drop -> wait for out_of_contact -> mark read.
		const sse1 = await connectSse(url, pilot1, `?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`);
		await waitForPresence(url, humanToken, "t1", "t1/f1@p1", "live");
		sse1.close();
		await waitFor(async () => {
			const inbox = await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
			return inbox.body.conditions.some((c) => c.flight_terminal === "f1@p1" && c.condition === "out_of_contact");
		});
		await req(`${url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ conditions: [{ flight_terminal: "f1@p1", condition: "out_of_contact" }] }),
		});
		expect((await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toEqual([]);

		// Recover (reconnect clears out_of_contact mark) -> drop again -> out_of_contact spell 2 MUST announce again.
		const sse2 = await connectSse(url, pilot1, `?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`);
		await waitForPresence(url, humanToken, "t1", "t1/f1@p1", "live");
		sse2.close();
		await waitFor(async () => {
			const inbox = await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
			return inbox.body.conditions.some((c) => c.flight_terminal === "f1@p1" && c.condition === "out_of_contact");
		});

		// Reconnect and stay live for held & activity spell tests.
		await connectSse(url, pilot1, `?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`);
		await waitForPresence(url, humanToken, "t1", "t1/f1@p1", "live");

		// Record a machine-only unplaced mark on f1@p1 via /controller/read.
		expect(
			(
				await req(`${url}/api/v1/towers/t1/controller/read`, ctrl, {
					method: "POST",
					body: JSON.stringify({ cursor: 0, conditions: [{ flight_terminal: "f1@p1", condition: "unplaced" }] }),
				})
			).status,
		).toBe(204);

		// Activity spell 1: error -> ack -> unplaced mark survives alongside error mark.
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ run_id: "r1", activity: "error" }),
		});
		expect((await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toContainEqual({
			flight_terminal: "f1@p1",
			condition: "error",
		});
		await req(`${url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ conditions: [{ flight_terminal: "f1@p1", condition: "error" }] }),
		});
		const ctrlState = await req<{ conditions: Array<{ flight_terminal: string; condition: string }> }>(
			`${url}/api/v1/towers/t1/controller`,
			ctrl,
		);
		expect(ctrlState.body.conditions).toContainEqual({ flight_terminal: "f1@p1", condition: "unplaced" });

		// Transition error -> idle -> error (without working): second error spell MUST be announced.
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ run_id: "r1", activity: "idle" }),
		});
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ run_id: "r1", activity: "error" }),
		});
		expect((await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toContainEqual({
			flight_terminal: "f1@p1",
			condition: "error",
		});
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ run_id: "r1", activity: "working" }),
		});

		// Held with hold 1 -> mark -> resume -> hold 2 MUST announce again with hold_number: 2.
		expect(
			(
				await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1`, humanToken, {
					method: "PATCH",
					body: JSON.stringify({ terminal: "p1", omp_session_id: "omp-spell" }),
				})
			).status,
		).toBe(200);
		const plan = await req<{ id: number }>(`${url}/api/v1/plans`, pilot1, {
			method: "POST",
			body: JSON.stringify({
				omp_session_id: "omp-spell",
				base: "main",
				objectives: ["test holds"],
				tickets: [],
				steps: [
					{ id: "build", kind: "build", goal: "g", criteria: ["ok"] },
					{ id: "review", kind: "review", goal: "r", criteria: [] },
				],
			}),
		});
		await req(`${url}/api/v1/plans/${plan.body.id}/act`, pilot1, {
			method: "POST",
			body: JSON.stringify({ by: "pilot", act: { op: "start", id: "build" } }),
		});
		// Trigger hold 1, mark read, resume, then trigger hold 2 -> announced again with hold_number: 2.
		expect(
			(
				await req(`${url}/api/v1/plans/${plan.body.id}/act`, pilot1, {
					method: "POST",
					body: JSON.stringify({ by: "pilot", act: { op: "drop", id: "build", reason: "hold 1" } }),
				})
			).status,
		).toBe(200);
		expect((await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toContainEqual({
			flight_terminal: "f1@p1",
			condition: "held",
			hold_number: 1,
		});
		await req(`${url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ conditions: [{ flight_terminal: "f1@p1", condition: "held", hold_number: 1 }] }),
		});
		expect((await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toEqual([]);

		expect(
			(
				await req(`${url}/api/v1/plans/${plan.body.id}/act`, ctrl, {
					method: "POST",
					body: JSON.stringify({ by: "controller", act: { op: "answer", action: "refuse", words: "keep", holds: 1 } }),
				})
			).status,
		).toBe(200);
		expect(
			(
				await req(`${url}/api/v1/plans/${plan.body.id}/act`, pilot1, {
					method: "POST",
					body: JSON.stringify({ by: "pilot", act: { op: "drop", id: "build", reason: "hold 2" } }),
				})
			).status,
		).toBe(200);
		expect((await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toContainEqual({
			flight_terminal: "f1@p1",
			condition: "held",
			hold_number: 2,
		});
	});

	test("assigning work to a long-idle flight starts the idle clock from when work arrived", async () => {
		const home = mkHome("airport-clock-worksince-");
		const { url, humanToken } = await startServer(home, {
			AIRPORT_IDLE_MS: "250",
			AIRPORT_CLOCK_TICK_MS: "40",
		});
		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");
		const pilot1 = await mintToken(url, humanToken, "pilot", "t1", "f1");
		await putFlight(url, humanToken, "t1", "f1", "p1");
		await req(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r1" }),
		});
		await connectSse(url, pilot1, `?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`);
		await waitForPresence(url, humanToken, "t1", "t1/f1@p1", "live");

		// Flight goes idle with NO work and waits past idle_ms (320ms > 250ms).
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ run_id: "r1", activity: "idle" }),
		});
		await Bun.sleep(320);
		expect((await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toEqual([]);

		// Assign a ready ticket: must NOT fire idle immediately (0ms < 250ms since work arrived).
		const ticket = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "new work", body: "b" }),
		});
		await req(`${url}/api/v1/tickets/${ticket.body.id}/updates`, ctrl, {
			method: "POST",
			body: JSON.stringify({ state: "ready", text: "r" }),
		});
		await req(`${url}/api/v1/tickets/${ticket.body.id}/assignment`, ctrl, {
			method: "PUT",
			body: JSON.stringify({ terminal_key: "p1" }),
		});
		expect((await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toEqual([]);

		// After idle_ms elapses while assigned, idle fires.
		await waitFor(async () => {
			const inbox = await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
			return inbox.body.conditions.some((c) => c.flight_terminal === "f1@p1" && c.condition === "idle");
		});
	});

	test("old-style controller/read replaces prior flight condition row without a clear while inbox/read stays keyed per condition", async () => {
		const home = mkHome("airport-clock-oldread-");
		const { url, humanToken } = await startServer(home);
		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");

		// Old-style caller marks blocked, then marks ended with no cleared_conditions.
		expect(
			(
				await req(`${url}/api/v1/towers/t1/controller/read`, ctrl, {
					method: "POST",
					body: JSON.stringify({ cursor: 0, conditions: [{ flight_terminal: "f1@p1", condition: "blocked" }] }),
				})
			).status,
		).toBe(204);
		expect(
			(
				await req(`${url}/api/v1/towers/t1/controller/read`, ctrl, {
					method: "POST",
					body: JSON.stringify({ cursor: 0, conditions: [{ flight_terminal: "f1@p1", condition: "ended" }] }),
				})
			).status,
		).toBe(204);

		// Earlier read returns one row (ended), not both blocked and ended.
		const ctrlState = await req<{ conditions: Array<{ flight_terminal: string; condition: string }> }>(
			`${url}/api/v1/towers/t1/controller`,
			ctrl,
		);
		expect(ctrlState.status).toBe(200);
		expect(ctrlState.body.conditions).toEqual([{ flight_terminal: "f1@p1", condition: "ended" }]);
	});
});
