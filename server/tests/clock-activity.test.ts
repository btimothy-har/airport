import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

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
		env: { ...process.env, AIRPORT_SERVER_HOME: home, AIRPORT_BIND: "127.0.0.1:0", ...extraEnv },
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
		await Bun.sleep(40);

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
		await Bun.sleep(40);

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
		expect(ctrlSse.events.some((e) => e.event === "inbox_unread_updated" && JSON.parse(e.data).data.conditions === 1)).toBe(
			true,
		);

		// Mark idle read -> staying idle does not re-announce.
		await req(`${url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ conditions: [{ flight_terminal: "f1@p1", condition: "idle" }] }),
		});
		await Bun.sleep(120);
		expect((await req<InboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toEqual([]);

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

	test("server restart preserves idle activity_changed_at and acknowledged idle marks across restart grace", async () => {
		const home = mkHome("airport-clock-restart-");
		const env = {
			AIRPORT_IDLE_MS: "250",
			AIRPORT_CLOCK_TICK_MS: "40",
			AIRPORT_RESTART_GRACE_MS: "600",
		};
		const first = await startServer(home, env);
		await createTower(first.url, first.humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(first.url, first.humanToken, "controller", "t1");
		const pilot1 = await mintToken(first.url, first.humanToken, "pilot", "t1", "f1", "p1");
		await putFlight(first.url, first.humanToken, "t1", "f1", "p1");
		await req(`${first.url}/api/v1/towers/t1/sessions`, first.humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r1" }),
		});
		const sse1 = await connectSse(
			first.url,
			pilot1,
			`?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`,
		);
		await Bun.sleep(40);

		const tkt = await req<{ id: number }>(`${first.url}/api/v1/tickets`, first.humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "hold", body: "b" }),
		});
		expect(tkt.status).toBe(201);
		expect(
			(
				await req(`${first.url}/api/v1/tickets/${tkt.body.id}/updates`, ctrl, {
					method: "POST",
					body: JSON.stringify({ state: "ready", text: "ready" }),
				})
			).status,
		).toBe(201);
		expect(
			(
				await req(`${first.url}/api/v1/tickets/${tkt.body.id}/assignment`, ctrl, {
					method: "PUT",
					body: JSON.stringify({ terminal_key: "p1" }),
				})
			).status,
		).toBe(200);

		const idleRes = await req<SessionView>(`${first.url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "idle", run_id: "r1" }),
		});
		const origChangedAt = idleRes.body.activity_changed_at!;

		// Wait for idle to fire and acknowledge it.
		await waitFor(async () => {
			const inbox = await req<InboxResponse>(`${first.url}/api/v1/towers/t1/inbox`, ctrl);
			return inbox.body.conditions.some((c) => c.condition === "idle");
		});
		await req(`${first.url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ conditions: [{ flight_terminal: "f1@p1", condition: "idle" }] }),
		});

		sse1.close();
		first.proc.kill("SIGTERM");
		await first.proc.exited;

		// Restart server and reconnect pilot1 within restart grace.
		const second = await startServer(home, env);
		await connectSse(second.url, pilot1, `?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`);
		await Bun.sleep(150);

		// Acknowledged idle mark was NOT cleared during restart grace -> still not re-announced.
		const inboxAfter = await req<InboxResponse>(`${second.url}/api/v1/towers/t1/inbox`, ctrl);
		expect(inboxAfter.body.conditions).toEqual([]);

		// Original activity_changed_at was preserved across restart.
		const sessions = await req<{ sessions: SessionView[] }>(
			`${second.url}/api/v1/towers/t1/sessions`,
			second.humanToken,
		);
		const s1 = sessions.body.sessions.find((s) => s.key === "t1/f1@p1")!;
		expect(s1.activity).toBe("idle");
		expect(s1.activity_changed_at).toBe(origChangedAt);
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
		await Bun.sleep(40);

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
});
