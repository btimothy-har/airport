import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];

afterEach(async () => {
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Best-effort cleanup: process may already have exited.
		}
	}
	while (temps.length) {
		fs.rmSync(temps.pop()!, { recursive: true, force: true });
	}
});

function mkHome(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-log-"));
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
					const r = await fetch(`${url}/api/v1/health`);
					if (r.ok) {
						const token = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, token, auth: { authorization: `Bearer ${token}` } };
					}
				} catch {
					// Server socket not accepting connections yet; retry until deadline.
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20); // Poll subprocess startup until server.url and /health respond.
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

async function stopServer(proc: Bun.Subprocess): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	proc.kill("SIGTERM");
	const exitCode = await proc.exited;
	const stdout = await new Response(proc.stdout as ReadableStream).text();
	const stderr = await new Response(proc.stderr as ReadableStream).text();
	return { exitCode, stdout, stderr };
}

const DAILY_LOG_RE = /^requests\.log\.\d{4}-\d{2}-\d{2}$/;

function dailyLogFiles(home: string): string[] {
	if (!fs.existsSync(home)) return [];
	return fs
		.readdirSync(home)
		.filter((name) => DAILY_LOG_RE.test(name))
		.sort();
}

function readLogLines(home: string): string[] {
	return dailyLogFiles(home)
		.flatMap((name) => fs.readFileSync(path.join(home, name), "utf8").split("\n"))
		.filter((line) => line.length > 0);
}
async function mintToken(url: string, auth: Record<string, string>, payload: Record<string, unknown>): Promise<string> {
	const reqPayload = { ...payload };
	if (reqPayload.role === "pilot" && typeof reqPayload.tower_id === "string" && typeof reqPayload.flight_id === "string") {
		const fl = await fetch(`${url}/api/v1/towers/${reqPayload.tower_id}/flights/${reqPayload.flight_id}`, {
			method: "PUT",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({
				callsign: reqPayload.flight_id, title: reqPayload.flight_id, charter: "c", terminal: `flight:${reqPayload.flight_id}`, launched: 1000,
				repo: { key: "/work/repo", label: "repo", main: "/work/repo" },
				copy: { kind: "full", path: `/tmp/wt/${reqPayload.flight_id}`, branch: `wt/${reqPayload.flight_id}`, base: "main" },
			}),
		});
		expect(fl.status).toBe(200);
		const flBody = (await fl.json()) as { id: string };
		reqPayload.flight_id = flBody.id;
	}
	const res = await fetch(`${url}/api/v1/tokens`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify(reqPayload),
	});
	expect(res.status).toBe(201);
	const body = (await res.json()) as { token_file: string };
	return fs.readFileSync(body.token_file, "utf8").trim();
}


const UTC_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /;

describe("airport-server request log", () => {
	test("logs start, anonymous health request, and graceful stop in mode 0600 requests.log without touching server.log", async () => {
		const home = mkHome();
		const s1 = await startServer(home);
		// Send a burst right before SIGTERM so graceful shutdown must flush queued lines before exiting.
		const burst = await Promise.all(Array.from({ length: 80 }, () => fetch(`${s1.url}/api/v1/health`)));
		for (const r of burst) {
			expect(r.status).toBe(200);
		}
		const stopped1 = await stopServer(s1.proc);

		expect(stopped1.exitCode).toBe(0);
		expect(stopped1.stdout).toContain(`airport-server serve: created new empty database in ${home}`);
		expect(fs.existsSync(path.join(home, "server.log"))).toBe(false);

		const files = dailyLogFiles(home);
		expect(files).toHaveLength(1);
		expect(fs.statSync(path.join(home, files[0]!)).mode & 0o777).toBe(0o600);

		const lines1 = readLogLines(home);
		expect(lines1.every((l) => UTC_TS.test(l))).toBe(true);
		const port1 = new URL(s1.url).port;
		expect(lines1[0]).toMatch(new RegExp(` start addr=127\\.0\\.0\\.1:${port1} db=created$`));
		const healthLines = lines1.filter((l) => / request method=GET path=\/api\/v1\/health status=200 ms=\d+ role=anonymous$/.test(l));
		expect(healthLines.length).toBeGreaterThanOrEqual(80);
		expect(lines1[lines1.length - 1]).toMatch(/ stop reason=graceful$/);

		const s2 = await startServer(home);
		await stopServer(s2.proc);
		const lines2 = readLogLines(home);
		const port2 = new URL(s2.url).port;
		expect(lines2.some((l) => new RegExp(` start addr=127\\.0\\.0\\.1:${port2} db=opened$`).test(l))).toBe(true);
	});

	test("logs caller role, tower, and flight for human, controller, and pilot requests", async () => {
		const home = mkHome();
		const { url, proc, auth } = await startServer(home);

		const towerRes = await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/repo", folder: "/tmp/repo" }),
		});
		expect(towerRes.status).toBe(201);
		const { id: towerId } = (await towerRes.json()) as { id: string };

		const ctrlTok = await mintToken(url, auth, { role: "controller", tower_id: towerId });
		const pilotTok = await mintToken(url, auth, {
			role: "pilot",
			tower_id: towerId,
			flight_id: "avocet-24",
		});

		const ctrlRes = await fetch(`${url}/api/v1/tickets`, {
			headers: { authorization: `Bearer ${ctrlTok}` },
		});
		expect(ctrlRes.status).toBe(200);

		const pilotRes = await fetch(`${url}/api/v1/tickets`, {
			headers: { authorization: `Bearer ${pilotTok}` },
		});
		expect(pilotRes.status).toBe(200);

		await stopServer(proc);
		const lines = readLogLines(home);
		expect(lines.some((l) => / request method=POST path=\/api\/v1\/towers status=201 ms=\d+ role=human$/.test(l))).toBe(true);
		expect(lines.some((l) => new RegExp(` request method=GET path=/api/v1/tickets status=200 ms=\\d+ role=controller tower=${towerId}$`).test(l))).toBe(true);
		expect(
			lines.some((l) => new RegExp(` request method=GET path=/api/v1/tickets status=200 ms=\\d+ role=pilot tower=${towerId} flight=avocet-24$`).test(l)),
		).toBe(true);
	});

	test("logs refused requests (401, 403 role, 403 non-loopback host, and 404 unknown route) without reason", async () => {
		const home = mkHome();
		const { url, proc, auth } = await startServer(home);

		const unauthRes = await fetch(`${url}/api/v1/tickets`);
		expect(unauthRes.status).toBe(401);

		const towerRes = await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/repo", folder: "/tmp/repo" }),
		});
		expect(towerRes.status).toBe(201);
		const { id: towerId } = (await towerRes.json()) as { id: string };

		const pilotTok = await mintToken(url, auth, {
			role: "pilot",
			tower_id: towerId,
			flight_id: "avocet-24",
		});

		const forbiddenRes = await fetch(`${url}/api/v1/tokens`, {
			method: "POST",
			headers: { authorization: `Bearer ${pilotTok}`, "content-type": "application/json" },
			body: JSON.stringify({ role: "human" }),
		});
		expect(forbiddenRes.status).toBe(403);

		const hostRes = await fetch(`${url}/api/v1/health`, {
			headers: { host: "evil.example" },
		});
		expect(hostRes.status).toBe(403);

		const notFoundRes = await fetch(`${url}/api/v1/does-not-exist`);
		expect(notFoundRes.status).toBe(404);

		await stopServer(proc);
		const lines = readLogLines(home);
		expect(lines.some((l) => / request method=GET path=\/api\/v1\/tickets status=401 ms=\d+ role=anonymous$/.test(l))).toBe(true);
		expect(
			lines.some((l) => new RegExp(` request method=POST path=/api/v1/tokens status=403 ms=\\d+ role=pilot tower=${towerId} flight=avocet-24$`).test(l)),
		).toBe(true);
		expect(lines.some((l) => / request method=GET path=\/api\/v1\/health status=403 ms=\d+ role=anonymous$/.test(l))).toBe(true);
		expect(lines.some((l) => / request method=GET path=\/api\/v1\/does-not-exist status=404 ms=\d+ role=anonymous$/.test(l))).toBe(true);
	});

	test("logs 500 server error with a safe category only and never leaks stored or error text", async () => {
		const home = mkHome();
		const { url, proc, auth } = await startServer(home);

		const db = new Database(path.join(home, "airport.db"));
		db.run("CREATE TRIGGER fail_tickets BEFORE INSERT ON tickets BEGIN SELECT RAISE(ABORT, 'SECRET_STORED_TEXT_999'); END;");
		db.close();

		const triggerRes = await fetch(`${url}/api/v1/tickets`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({
				place_key: "/work/repo",
				place_label: "repo",
				title: "Should fail",
				body: "Trigger 500",
			}),
		});
		expect(triggerRes.status).toBe(500);

		const db2 = new Database(path.join(home, "airport.db"));
		db2.run("DROP TABLE tickets;");
		db2.close();

		const missingTableRes = await fetch(`${url}/api/v1/tickets`, { headers: auth });
		expect(missingTableRes.status).toBe(500);

		await stopServer(proc);
		const lines = readLogLines(home);
		expect(
			lines.some((l) => / request method=POST path=\/api\/v1\/tickets status=500 ms=\d+ role=human reason="internal_error"$/.test(l)),
		).toBe(true);
		expect(
			lines.some((l) => / request method=GET path=\/api\/v1\/tickets status=500 ms=\d+ role=human reason="sqlite_error"$/.test(l)),
		).toBe(true);
		const joined = lines.join("\n");
		expect(joined).not.toContain("SECRET_STORED_TEXT_999");
		expect(joined).not.toContain("no such table");
	});

	test("logs SSE stream once on open and once on close (not per event), and logs refused SSE as request", async () => {
		const home = mkHome();
		const { url, proc, auth } = await startServer(home);

		const refusedSse = await fetch(`${url}/api/v1/events`);
		expect(refusedSse.status).toBe(401);

		const ac = new AbortController();
		const sseRes = await fetch(`${url}/api/v1/events`, { headers: auth, signal: ac.signal });
		expect(sseRes.status).toBe(200);
		const reader = sseRes.body!.getReader();
		const dec = new TextDecoder();

		// Trigger two live events while the SSE stream is open.
		const towerIds: string[] = [];
		for (const slug of ["t-a", "t-b"]) {
			const r = await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify({ place_key: `/work/${slug}`, folder: `/tmp/${slug}` }),
			});
			expect(r.status).toBe(201);
			const { id } = (await r.json()) as { id: string };
			towerIds.push(id);
		}

		// Read until both events have arrived on the stream.
		let received = "";
		while (!received.includes(JSON.stringify(towerIds[1]))) {
			const { value, done } = await reader.read();
			if (done) break;
			received += dec.decode(value, { stream: true });
		}
		ac.abort();
		await reader.cancel().catch(() => {
			// Best-effort cancel: AbortController already terminated the stream.
		});

		// Wait for sse_close to be written on client disconnect, before sending SIGTERM.
		const closeDeadline = Date.now() + 2000;
		while (Date.now() < closeDeadline) {
			if (readLogLines(home).some((l) => / sse_close path=\/api\/v1\/events ms=\d+ role=human$/.test(l))) {
				break;
			}
			await Bun.sleep(20); // Poll log file for async writer flush after client abort.
		}

		await stopServer(proc);
		const lines = readLogLines(home);
		const sseOpens = lines.filter((l) => / sse_open method=GET path=\/api\/v1\/events status=200 ms=\d+ role=human$/.test(l));
		const sseCloses = lines.filter((l) => / sse_close path=\/api\/v1\/events ms=\d+ role=human$/.test(l));
		const sseRequests = lines.filter((l) => l.includes(" request ") && l.includes("path=/api/v1/events "));
		expect(sseOpens).toHaveLength(1);
		expect(sseCloses).toHaveLength(1);
		expect(sseRequests).toHaveLength(1);
		expect(sseRequests[0]).toMatch(/ status=401 ms=\d+ role=anonymous$/);
	});

	test("never logs query secrets, tokens, cookies, Authorization headers, or user/agent free text", async () => {
		const home = mkHome();
		const { url, proc, token, auth } = await startServer(home);

		const linkTok = await mintToken(url, auth, { role: "human" });
		const authRes = await fetch(`${url}/auth?t=${encodeURIComponent(linkTok)}`, { redirect: "manual" });
		expect(authRes.status).toBe(302);
		const setCookie = authRes.headers.get("set-cookie") ?? "";
		const sessionCookie = setCookie.split(";")[0] ?? "";
		expect(sessionCookie).toStartWith("airport_session=");
		const sessionSecret = sessionCookie.slice("airport_session=".length);

		const ticketTitle = "SENTINEL_TITLE_987654";
		const ticketBody = "SENTINEL_BODY_123456";
		const createRes = await fetch(`${url}/api/v1/tickets`, {
			method: "POST",
			headers: { cookie: sessionCookie, "content-type": "application/json" },
			body: JSON.stringify({
				place_key: "/work/repo",
				place_label: "repo",
				title: ticketTitle,
				body: ticketBody,
			}),
		});
		expect(createRes.status).toBe(201);

		await stopServer(proc);
		const logFiles = fs
			.readdirSync(home)
			.filter((name) => name === "requests.log" || name.startsWith("requests.log."))
			.map((name) => fs.readFileSync(path.join(home, name), "utf8"))
			.join("\n");

		expect(logFiles).toMatch(/ request method=GET path=\/auth status=302 ms=\d+ role=anonymous/);
		expect(logFiles).toMatch(/ request method=POST path=\/api\/v1\/tickets status=201 ms=\d+ role=human/);
		for (const forbidden of [token, linkTok, sessionSecret, "Authorization", "airport_session", "?t=", ticketTitle, ticketBody]) {
			expect(logFiles).not.toContain(forbidden);
		}
	});

	test("keeps only the newest AIRPORT_LOG_MAX_DAYS daily log files and leaves server.log alone", async () => {
		const home = mkHome();
		for (const date of ["2020-01-01", "2020-01-02", "2020-01-03", "2020-01-04"]) {
			fs.writeFileSync(path.join(home, `requests.log.${date}`), `old ${date}\n`);
		}
		const serverLogPath = path.join(home, "server.log");
		fs.writeFileSync(serverLogPath, "launchd start line\n");

		const { url, proc } = await startServer(home, { AIRPORT_LOG_MAX_DAYS: "2" });
		const r = await fetch(`${url}/api/v1/health`);
		expect(r.status).toBe(200);
		await stopServer(proc);

		const remaining = dailyLogFiles(home);
		expect(remaining).toHaveLength(2);
		expect(fs.statSync(path.join(home, remaining[1]!)).mode & 0o777).toBe(0o600);
		expect(fs.readFileSync(serverLogPath, "utf8")).toBe("launchd start line\n");
	});

	test("logs scheduled restart lifecycle line alongside stderr before graceful stop", async () => {
		const home = mkHome();
		const { proc } = await startServer(home, {
			AIRPORT_SERVER_MANAGED: "1",
			AIRPORT_RESTART_INTERVAL_SECS: "1",
		});

		const exitCode = await proc.exited;
		const stderr = await new Response(proc.stderr as ReadableStream).text();
		expect(exitCode).toBe(0);
		expect(stderr).toContain("airport-server serve: restarting on schedule");

		const lines = readLogLines(home);
		const restartIdx = lines.findIndex((l) => / scheduled_restart detail="restarting on schedule"$/.test(l));
		const stopIdx = lines.findIndex((l) => / stop reason=graceful$/.test(l));
		expect(restartIdx).toBeGreaterThan(0);
		expect(stopIdx).toBeGreaterThan(restartIdx);
	});
});
