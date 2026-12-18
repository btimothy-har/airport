import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";

type AuthIdentity = components["schemas"]["AuthIdentity"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];
type TokenListResponse = components["schemas"]["TokenListResponse"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../server/target/debug/airport");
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
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-auth-"));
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
						const token = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, token };
					}
				} catch {
					// Wait for socket and bootstrap token file.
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

async function mint(url: string, adminTok: string, body: Record<string, unknown>) {
	const res = await fetch(`${url}/api/v1/tokens`, {
		method: "POST",
		headers: { ...bearer(adminTok), "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return { res, data: (await res.json()) as MintTokenResponse };
}

describe("server sign-in tokens and role auth", () => {
	test("bootstrap creates 0600 human-token under AIRPORT_SERVER_HOME even with AIRPORT_SERVER_DB_PATH override and authenticates /auth/me", async () => {
		const home = mkHome();
		const dbDir = mkHome();
		const dbPath = path.join(dbDir, "custom.db");
		const { url, proc, token } = await startServer(home, { AIRPORT_SERVER_DB_PATH: dbPath });
		expect(token).toMatch(/^[0-9a-f]{64}$/);
		expect(fs.statSync(path.join(home, "human-token")).mode & 0o777).toBe(0o600);
		expect(fs.existsSync(path.join(dbDir, "human-token"))).toBe(false);

		const me = await fetch(`${url}/api/v1/auth/me`, { headers: bearer(token) });
		expect(me.status).toBe(200);
		expect((await me.json()) as AuthIdentity).toEqual({
			role: "human",
			tower_id: null,
			flight_id: null,
			terminal_key: null,
		});

		for (const [method, p] of [
			["GET", "/api/v1/auth/me"],
			["GET", "/api/v1/towers"],
			["GET", "/api/v1/towers/t1"],
			["POST", "/api/v1/towers"],
			["GET", "/api/v1/events"],
		]) {
			expect((await fetch(`${url}${p}`, { method })).status, `${method} ${p}`).toBe(401);
		}
		// Bootstrap /auth link works once, refuses replay with 401, keeps Bearer valid, and invalid Bearer fails closed over cookie.
		const login = await fetch(`${url}/auth?t=${token}`, { redirect: "manual" });
		expect(login.status).toBe(302);
		expect((await fetch(`${url}/auth?t=${token}`, { redirect: "manual" })).status).toBe(401);
		expect((await fetch(`${url}/api/v1/auth/me`, { headers: bearer(token) })).status).toBe(200);
		const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
		const failClosed = await fetch(`${url}/api/v1/auth/me`, {
			headers: { authorization: "Bearer badtoken", cookie },
		});
		expect(failClosed.status).toBe(401);

		// Server restart preserves existing bootstrap token without overwriting human-token.
		proc.kill("SIGKILL");
		await proc.exited;
		const restarted = await startServer(home, { AIRPORT_SERVER_DB_PATH: dbPath });
		expect(restarted.token).toBe(token);
		expect((await fetch(`${restarted.url}/api/v1/auth/me`, { headers: bearer(token) })).status).toBe(200);
	});

	test("mint stores hash-only in SQLite, writes 0600 token file, lists non-session tokens, and revokes cleanly", async () => {
		const home = mkHome();
		const { url, token } = await startServer(home);

		const { res, data } = await mint(url, token, {
			role: "pilot",
			tower_id: "t1",
			flight_id: "f1",
			terminal_key: "t1/f1@p1",
		});
		expect(res.status).toBe(201);
		expect(data.token_file.startsWith(path.join(home, "tokens"))).toBe(true);
		expect(fs.statSync(path.join(home, "tokens")).mode & 0o777).toBe(0o700);
		expect(fs.statSync(data.token_file).mode & 0o777).toBe(0o600);
		const rawPilot = fs.readFileSync(data.token_file, "utf8").trim();
		expect(rawPilot).toMatch(/^[0-9a-f]{64}$/);
		expect(JSON.stringify(data)).not.toContain(rawPilot);

		const db = new Database(path.join(home, "airport.db"), { readonly: true });
		try {
			const dump = JSON.stringify(db.query("SELECT * FROM tokens").all());
			expect(dump).not.toContain(rawPilot);
			expect(dump).not.toContain(token);
		} finally {
			db.close();
		}

		const listRes = await fetch(`${url}/api/v1/tokens`, { headers: bearer(token) });
		expect(listRes.status).toBe(200);
		const listed = (await listRes.json()) as TokenListResponse;
		expect(listed.tokens.map((t) => t.token_id)).toContain(data.token_id);

		const pilotMe = await fetch(`${url}/api/v1/auth/me`, { headers: bearer(rawPilot) });
		expect(pilotMe.status).toBe(200);
		expect((await pilotMe.json()) as AuthIdentity).toEqual({
			role: "pilot",
			tower_id: "t1",
			flight_id: "f1",
			terminal_key: "t1/f1@p1",
		});

		const del = await fetch(`${url}/api/v1/tokens/${data.token_id}`, {
			method: "DELETE",
			headers: bearer(token),
		});
		expect(del.status).toBe(204);
		expect(fs.existsSync(data.token_file)).toBe(false);
		expect((await fetch(`${url}/api/v1/auth/me`, { headers: bearer(rawPilot) })).status).toBe(401);
		expect(
			(await fetch(`${url}/api/v1/tokens/${data.token_id}`, { method: "DELETE", headers: bearer(token) })).status,
		).toBe(404);

		// Bootstrap token cannot be deleted via API.
		const bootstrapId = listed.tokens.find((t) => t.role === "human")!.token_id;
		expect(
			(await fetch(`${url}/api/v1/tokens/${bootstrapId}`, { method: "DELETE", headers: bearer(token) })).status,
		).toBe(403);
	});

	test("mint rejects invalid role scope combinations with 400", async () => {
		const home = mkHome();
		const { url, token } = await startServer(home);
		const cases = [
			{ role: "pilot", tower_id: null, flight_id: null, terminal_key: null },
			{ role: "controller", tower_id: null, flight_id: null, terminal_key: "controller:t1" },
			{ role: "human", tower_id: "t1", flight_id: null, terminal_key: null },
		];
		for (const body of cases) {
			const { res } = await mint(url, token, body);
			expect(res.status, JSON.stringify(body)).toBe(400);
		}
	});

	test("one-time /auth link rejects HEAD, sets HttpOnly SameSite=Strict cookie, refuses replay, guards CSRF, and logs out", async () => {
		const home = mkHome();
		const { url, token } = await startServer(home);
		const { data: minted } = await mint(url, token, {
			role: "human",
			tower_id: null,
			flight_id: null,
			terminal_key: null,
		});
		const linkTok = fs.readFileSync(minted.token_file, "utf8").trim();

		// HEAD does not consume the one-time token.
		expect((await fetch(`${url}/auth?t=${linkTok}`, { method: "HEAD", redirect: "manual" })).status).toBe(405);

		const res = await fetch(`${url}/auth?t=${linkTok}`, { redirect: "manual" });
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe("/");
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(res.headers.get("referrer-policy")).toBe("no-referrer");
		const setCookie = res.headers.get("set-cookie") ?? "";
		expect(setCookie).toMatch(/^airport_session=[0-9a-f]{64};/);
		expect(setCookie).toContain("HttpOnly");
		expect(setCookie).toContain("SameSite=Strict");
		expect(setCookie).toContain("Path=/");
		const cookie = setCookie.split(";")[0]!;

		// Replaying the one-time link or using the consumed minted token as Bearer returns 401; file is removed.
		expect((await fetch(`${url}/auth?t=${linkTok}`, { redirect: "manual" })).status).toBe(401);
		expect((await fetch(`${url}/api/v1/auth/me`, { headers: bearer(linkTok) })).status).toBe(401);
		expect(fs.existsSync(minted.token_file)).toBe(false);

		// Missing, revoked, and non-human tokens are refused at /auth with 401.
		const { data: revokedHuman } = await mint(url, token, {
			role: "human",
			tower_id: null,
			flight_id: null,
			terminal_key: null,
		});
		const revokedTok = fs.readFileSync(revokedHuman.token_file, "utf8").trim();
		expect(
			(await fetch(`${url}/api/v1/tokens/${revokedHuman.token_id}`, { method: "DELETE", headers: bearer(token) }))
				.status,
		).toBe(204);
		const { data: pilotForAuth } = await mint(url, token, {
			role: "pilot",
			tower_id: "t1",
			flight_id: "f1",
			terminal_key: "t1/f1@p1",
		});
		const pilotAuthTok = fs.readFileSync(pilotForAuth.token_file, "utf8").trim();
		for (const badPath of ["/auth?t=", `/auth?t=${revokedTok}`, `/auth?t=${pilotAuthTok}`]) {
			expect((await fetch(`${url}${badPath}`, { redirect: "manual" })).status, badPath).toBe(401);
		}

		const me = await fetch(`${url}/api/v1/auth/me`, { headers: { cookie } });
		expect(me.status).toBe(200);
		expect((await me.json()) as AuthIdentity).toEqual({
			role: "human",
			tower_id: null,
			flight_id: null,
			terminal_key: null,
		});

		// Ephemeral browser cookie sessions are excluded from GET /api/v1/tokens.
		const listed = (await (await fetch(`${url}/api/v1/tokens`, { headers: bearer(token) })).json()) as TokenListResponse;
		expect(listed.tokens.filter((t) => t.role === "human").length).toBe(1);
		const csrfOrigin = await fetch(`${url}/api/v1/tokens`, {
			method: "POST",
			headers: { cookie, origin: "http://127.0.0.1:9999", "content-type": "application/json" },
			body: JSON.stringify({ role: "human", tower_id: null, flight_id: null, terminal_key: null }),
		});
		expect(csrfOrigin.status).toBe(403);
		const csrfFetchSite = await fetch(`${url}/api/v1/auth/logout`, {
			method: "POST",
			headers: { cookie, "sec-fetch-site": "cross-site" },
		});
		expect(csrfFetchSite.status).toBe(403);

		// Same-origin logout revokes the cookie session and clears the cookie.
		const logout = await fetch(`${url}/api/v1/auth/logout`, {
			method: "POST",
			headers: { cookie, origin: url, "sec-fetch-site": "same-origin" },
		});
		expect(logout.status).toBe(204);
		expect(logout.headers.get("set-cookie") ?? "").toContain("Max-Age=0");
		expect((await fetch(`${url}/api/v1/auth/me`, { headers: { cookie } })).status).toBe(401);
	});

	test("roles enforce 403 on tokens, tower creation, and SSE scope/isolation", async () => {
		const home = mkHome();
		const { url, token } = await startServer(home);
		const ctrlMint = await mint(url, token, {
			role: "controller",
			tower_id: "t1",
			flight_id: null,
			terminal_key: "controller:t1",
		});
		const pilotMint = await mint(url, token, {
			role: "pilot",
			tower_id: "t1",
			flight_id: "f1",
			terminal_key: "t1/f1@p1",
		});
		const ctrlTok = fs.readFileSync(ctrlMint.data.token_file, "utf8").trim();
		const pilotTok = fs.readFileSync(pilotMint.data.token_file, "utf8").trim();

		for (const roleTok of [ctrlTok, pilotTok]) {
			expect((await fetch(`${url}/api/v1/tokens`, { headers: bearer(roleTok) })).status).toBe(403);
			expect(
				(
					await fetch(`${url}/api/v1/tokens`, {
						method: "POST",
						headers: { ...bearer(roleTok), "content-type": "application/json" },
						body: JSON.stringify({ role: "human", tower_id: null, flight_id: null, terminal_key: null }),
					})
				).status,
			).toBe(403);
			expect(
				(
					await fetch(`${url}/api/v1/tokens/${pilotMint.data.token_id}`, {
						method: "DELETE",
						headers: bearer(roleTok),
					})
				).status,
			).toBe(403);
		}
		expect(
			(
				await fetch(`${url}/api/v1/towers`, {
					method: "POST",
					headers: { ...bearer(pilotTok), "content-type": "application/json" },
					body: JSON.stringify({ id: "t1", place_key: "r", place_path: "/tmp/r" }),
				})
			).status,
		).toBe(403);
		expect((await fetch(`${url}/api/v1/events?tower_id=t2`, { headers: bearer(ctrlTok) })).status).toBe(403);
		expect((await fetch(`${url}/api/v1/events?tower_id=t2`, { headers: bearer(pilotTok) })).status).toBe(403);

		// Controller SSE receives only its own tower's events; Pilot SSE receives no TowerCreated.
		const ctrlAc = new AbortController();
		const ctrlSse = await fetch(`${url}/api/v1/events`, { headers: bearer(ctrlTok), signal: ctrlAc.signal });
		expect(ctrlSse.status).toBe(200);
		const pilotAc = new AbortController();
		const pilotSse = await fetch(`${url}/api/v1/events`, { headers: bearer(pilotTok), signal: pilotAc.signal });
		expect(pilotSse.status).toBe(200);

		for (const id of ["t2", "t1"]) {
			const created = await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ id, place_key: `r-${id}`, place_path: `/tmp/${id}` }),
			});
			expect(created.status).toBe(201);
		}
		const ctrlChunk = new TextDecoder().decode((await ctrlSse.body!.getReader().read()).value ?? new Uint8Array());
		ctrlAc.abort();
		expect(ctrlChunk).toContain('"tower_id":"t1"');
		expect(ctrlChunk).not.toContain('"tower_id":"t2"');

		const pilotRead = await Promise.race([
			pilotSse.body!.getReader().read().then((r) => new TextDecoder().decode(r.value ?? new Uint8Array())),
			Bun.sleep(150).then(() => "timeout"), // Confirm no event arrives on pilot SSE stream.
		]);
		pilotAc.abort();
		expect(pilotRead).toBe("timeout");
	});

	test("server README documents the honest loopback threat model", () => {
		const readme = fs.readFileSync(path.resolve(import.meta.dir, "../../server/README.md"), "utf8");
		expect(readme).toContain("same Unix user");
		expect(readme).toContain("cross-origin");
	});
});
