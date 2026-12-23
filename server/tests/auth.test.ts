import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, startServer as startSharedServer, testServerEnv } from "../../testing/server.ts";

type AuthIdentity = components["schemas"]["AuthIdentity"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];
type TokenListResponse = components["schemas"]["TokenListResponse"];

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
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-auth-"));
	temps.push(dir);
	return dir;
}

async function waitForServerUrl(home: string, proc: Bun.Subprocess): Promise<string> {
	const urlFile = path.join(home, "server.url");
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline && proc.exitCode === null) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (url) {
				try {
					if ((await fetch(`${url}/api/v1/health`)).ok) return url;
				} catch {
					// Retry while server finishes binding loopback socket.
				}
			}
		}
		// Subprocess startup poll until server.url and /api/v1/health respond.
		await Bun.sleep(20);
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

async function startServer(home: string, extraEnv: Record<string, string> = {}) {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
	const tokenFile = extraEnv.AIRPORT_ADMIN_TOKEN_FILE ?? path.join(home, "human-token");
	const proc = Bun.spawn([BIN, "serve"], {
		env: testServerEnv(home, { AIRPORT_ADMIN_TOKEN_FILE: tokenFile, ...extraEnv }),
		stdout: "pipe",
		stderr: "pipe",
	});
	procs.push(proc);
	const url = await waitForServerUrl(home, proc);
	const token = fs.readFileSync(tokenFile, "utf8").trim();
	return { url, proc, token };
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

async function seedFlight(url: string, adminTok: string, towerId: string, callsign: string, terminal: string) {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/flights/${callsign}`, {
		method: "PUT",
		headers: { ...bearer(adminTok), "content-type": "application/json" },
		body: JSON.stringify({
			callsign, title: `Flight ${callsign}`, charter: "Work", terminal, launched: 1000,
			repo: { key: `/work/${towerId}`, label: "repo", main: `/work/${towerId}` },
			copy: { kind: "full", path: `/work/${towerId}`, branch: `wt/${callsign}`, base: "main" },
		}),
	});
	expect(res.status).toBe(200);
	return (await res.json()) as { id: string; pilot_agent_id: string; callsign: string };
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
			role: "human", agent_id: null, tower_id: null, flight_id: null, flight_callsign: null, terminal_key: null,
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
		const t1Res = await fetch(`${url}/api/v1/towers`, {
			method: "POST", headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/r-mint", folder: "/tmp/mint" }),
		});
		expect(t1Res.status).toBe(201);
		const { id: t1 } = (await t1Res.json()) as { id: string };
		const fl = await seedFlight(url, token, t1, "kestrel-11", "p1");

		const { res, data } = await mint(url, token, { role: "pilot", tower_id: t1, flight_id: "kestrel-11" });
		expect(res.status).toBe(201);
		expect(data.agent_id).toBe(fl.pilot_agent_id);
		expect(data.terminal_key).toBe("p1");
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
			role: "pilot", agent_id: fl.pilot_agent_id, tower_id: t1, flight_id: fl.id, flight_callsign: "kestrel-11", terminal_key: "p1",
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
			{ role: "pilot", tower_id: null, flight_id: null },
			{ role: "controller", tower_id: null, flight_id: null },
			{ role: "human", tower_id: "t1", flight_id: null },
			{ role: "human", tower_id: null, flight_id: null, terminal_key: "p1" },
		];
		for (const body of cases) {
			const { res } = await mint(url, token, body);
			expect(res.status, JSON.stringify(body)).toBe(400);
		}
	});

	test("one-time /auth link rejects HEAD, sets HttpOnly SameSite=Strict cookie, refuses replay, guards CSRF, and logs out", async () => {
		const home = mkHome();
		const { url, token } = await startServer(home);
		const { data: minted } = await mint(url, token, { role: "human" });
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
		const { data: revokedHuman } = await mint(url, token, { role: "human" });
		const revokedTok = fs.readFileSync(revokedHuman.token_file, "utf8").trim();
		expect(
			(await fetch(`${url}/api/v1/tokens/${revokedHuman.token_id}`, { method: "DELETE", headers: bearer(token) }))
				.status,
		).toBe(204);
		const tAuthRes = await fetch(`${url}/api/v1/towers`, {
			method: "POST", headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/r-link", folder: "/tmp/link" }),
		});
		const { id: tAuth } = (await tAuthRes.json()) as { id: string };
		await seedFlight(url, token, tAuth, "hawk-12", "p1");
		const { data: pilotForAuth } = await mint(url, token, { role: "pilot", tower_id: tAuth, flight_id: "hawk-12" });
		const pilotAuthTok = fs.readFileSync(pilotForAuth.token_file, "utf8").trim();
		for (const badPath of ["/auth?t=", `/auth?t=${revokedTok}`, `/auth?t=${pilotAuthTok}`]) {
			expect((await fetch(`${url}${badPath}`, { redirect: "manual" })).status, badPath).toBe(401);
		}

		const me = await fetch(`${url}/api/v1/auth/me`, { headers: { cookie } });
		expect(me.status).toBe(200);
		expect((await me.json()) as AuthIdentity).toEqual({
			role: "human", agent_id: null, tower_id: null, flight_id: null, flight_callsign: null, terminal_key: null,
		});

		// Ephemeral browser cookie sessions are excluded from GET /api/v1/tokens.
		const listed = (await (await fetch(`${url}/api/v1/tokens`, { headers: bearer(token) })).json()) as TokenListResponse;
		expect(listed.tokens.filter((t) => t.role === "human").length).toBe(1);
		const csrfOrigin = await fetch(`${url}/api/v1/tokens`, {
			method: "POST",
			headers: { cookie, origin: "http://127.0.0.1:9999", "content-type": "application/json" },
			body: JSON.stringify({ role: "human" }),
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
		const t1Res = await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/r-t1", folder: "/tmp/t1" }),
		});
		expect(t1Res.status).toBe(201);
		const { id: t1 } = (await t1Res.json()) as { id: string };
		await seedFlight(url, token, t1, "f1", "p1");
		const ctrlMint = await mint(url, token, { role: "controller", tower_id: t1 });
		const pilotMint = await mint(url, token, { role: "pilot", tower_id: t1, flight_id: "f1" });
		const ctrlTok = fs.readFileSync(ctrlMint.data.token_file, "utf8").trim();
		const pilotTok = fs.readFileSync(pilotMint.data.token_file, "utf8").trim();

		for (const roleTok of [ctrlTok, pilotTok]) {
			expect((await fetch(`${url}/api/v1/tokens`, { headers: bearer(roleTok) })).status).toBe(403);
			expect(
				(
					await fetch(`${url}/api/v1/tokens`, {
						method: "POST",
						headers: { ...bearer(roleTok), "content-type": "application/json" },
						body: JSON.stringify({ role: "human" }),
					})
				).status,
			).toBe(403);
		}
		expect(
			(
				await fetch(`${url}/api/v1/tokens/${pilotMint.data.token_id}`, {
					method: "DELETE",
					headers: bearer(pilotTok),
				})
			).status,
		).toBe(403);
		expect(
			(
				await fetch(`${url}/api/v1/towers`, {
					method: "POST",
					headers: { ...bearer(pilotTok), "content-type": "application/json" },
					body: JSON.stringify({ place_key: "/work/r", folder: "/tmp/r" }),
				})
			).status,
		).toBe(403);
		expect((await fetch(`${url}/api/v1/events?tower_id=t2`, { headers: bearer(ctrlTok) })).status).toBe(403);
		expect((await fetch(`${url}/api/v1/events?tower_id=t2`, { headers: bearer(pilotTok) })).status).toBe(403);
		expect(
			(
				await fetch(`${url}/api/v1/towers/${t1}/flights/f1`, {
					method: "PUT",
					headers: { ...bearer(token), "content-type": "application/json" },
					body: JSON.stringify({
						callsign: "f1",
						title: "F1",
						charter: "Work",
						terminal: "p1",
						launched: 1,
						repo: { key: "/work/r", label: "r", main: "/work/r" },
						copy: { path: "/tmp/wt-f1", branch: "wt/f1", base: "main" },
					}),
				})
			).status,
		).toBe(200);

		// Controller SSE receives only its own tower's events; Pilot SSE receives no TowerCreated.
		const ctrlAc = new AbortController();
		const ctrlSse = await fetch(`${url}/api/v1/events`, { headers: bearer(ctrlTok), signal: ctrlAc.signal });
		expect(ctrlSse.status).toBe(200);
		const pilotAc = new AbortController();
		const pilotSse = await fetch(`${url}/api/v1/events`, { headers: bearer(pilotTok), signal: pilotAc.signal });
		expect(pilotSse.status).toBe(200);

		const t2Res = await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/r-t2", folder: "/tmp/t2" }),
		});
		expect(t2Res.status).toBe(201);
		const { id: t2 } = (await t2Res.json()) as { id: string };
		const sessRes = await fetch(`${url}/api/v1/towers/${t1}/sessions`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ key: `${t1}/f1@p1`, terminal: "p1" }),
		});
		expect(sessRes.status).toBe(201);
		const ctrlChunk = new TextDecoder().decode((await ctrlSse.body!.getReader().read()).value ?? new Uint8Array());
		ctrlAc.abort();
		expect(ctrlChunk).toContain(`"tower_id":"${t1}"`);
		expect(ctrlChunk).not.toContain(`"tower_id":"${t2}"`);

		const pilotRead = await Promise.race([
			pilotSse.body!.getReader().read().then((r) => new TextDecoder().decode(r.value ?? new Uint8Array())),
			Bun.sleep(150).then(() => "timeout"), // Confirm no event arrives on pilot SSE stream.
		]);
		pilotAc.abort();
		expect(pilotRead).toBe("timeout");
	});

	test("controller mints and revokes own-tower pilot tokens only, and revoke/logout close open SSE streams", async () => {
		const home = mkHome();
		const { url, token } = await startServer(home);
		const towerIds: string[] = [];
		for (const slug of ["t1", "t2"]) {
			const created = await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key: `/work/r-${slug}`, folder: `/work/p-${slug}` }),
			});
			expect(created.status).toBe(201);
			const { id } = (await created.json()) as { id: string };
			towerIds.push(id);
		}
		const [t1, t2] = towerIds as [string, string];
		await seedFlight(url, token, t1, "f1", "p1");
		await seedFlight(url, token, t2, "f2", "p2");
		const ctrl1Mint = await mint(url, token, { role: "controller", tower_id: t1 });
		const ctrl1Tok = fs.readFileSync(ctrl1Mint.data.token_file, "utf8").trim();
		const pilot2Mint = await mint(url, token, { role: "pilot", tower_id: t2, flight_id: "f2" });

		const minted = await mint(url, ctrl1Tok, { role: "pilot", tower_id: t1, flight_id: "f1" });
		expect(minted.res.status).toBe(201);
		const pilot1Tok = fs.readFileSync(minted.data.token_file, "utf8").trim();

		for (const [label, body, status] of [
			["controller mints human", { role: "human" }, 403],
			["controller mints controller", { role: "controller", tower_id: t1 }, 403],
			["controller mints other tower pilot", { role: "pilot", tower_id: t2, flight_id: "f2" }, 403],
			["controller mints pilot without tower_id", { role: "pilot", tower_id: null, flight_id: "f1" }, 403],
			["controller mints pilot without flight_id", { role: "pilot", tower_id: t1, flight_id: null }, 400],
		] as const) {
			const r = await mint(url, ctrl1Tok, body);
			expect(r.res.status, label).toBe(status);
		}
		expect((await mint(url, pilot1Tok, { role: "pilot", tower_id: t1, flight_id: "f9" })).res.status).toBe(403);

		const listed = (await (await fetch(`${url}/api/v1/tokens`, { headers: bearer(token) })).json()) as TokenListResponse;
		const bootstrapId = listed.tokens.find((t) => t.role === "human")!.token_id;
		for (const [label, id] of [
			["bootstrap human", bootstrapId],
			["own controller", ctrl1Mint.data.token_id],
			["other tower pilot", pilot2Mint.data.token_id],
		]) {
			expect(
				(await fetch(`${url}/api/v1/tokens/${id}`, { method: "DELETE", headers: bearer(ctrl1Tok) })).status,
				label,
			).toBe(403);
		}

		// Open two SSE streams for pilot1, then revoke pilot1 as ctrl1 -> both streams hit EOF immediately.
		const s1 = await fetch(`${url}/api/v1/events?tower_id=${t1}`, { headers: bearer(pilot1Tok) });
		const s2 = await fetch(`${url}/api/v1/events?tower_id=${t1}`, { headers: bearer(pilot1Tok) });
		expect(s1.status).toBe(200);
		expect(s2.status).toBe(200);
		const r1 = s1.body!.getReader();
		const r2 = s2.body!.getReader();

		const del = await fetch(`${url}/api/v1/tokens/${minted.data.token_id}`, {
			method: "DELETE",
			headers: bearer(ctrl1Tok),
		});
		expect(del.status).toBe(204);
		expect(
			(await fetch(`${url}/api/v1/tokens/${minted.data.token_id}`, { method: "DELETE", headers: bearer(ctrl1Tok) })).status,
		).toBe(404);

		const drain = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
			while (true) {
				const next = await Promise.race([
					reader.read(),
					Bun.sleep(1000).then(() => ({ done: false, value: undefined, timedOut: true })), // Guard against hung SSE stream.
				]);
				if ("timedOut" in next) return "timeout";
				if (next.done) return "eof";
			}
		};
		expect(await drain(r1)).toBe("eof");
		expect(await drain(r2)).toBe("eof");
		expect((await fetch(`${url}/api/v1/events?tower_id=${t1}`, { headers: bearer(pilot1Tok) })).status).toBe(401);

		// One-time link exchange revokes the link token and closes any bearer SSE stream opened with it;
		// cookie logout also closes open SSE streams immediately.
		const linkMint = await mint(url, token, { role: "human" });
		const linkTok = fs.readFileSync(linkMint.data.token_file, "utf8").trim();
		const linkSse = await fetch(`${url}/api/v1/events`, { headers: bearer(linkTok) });
		expect(linkSse.status).toBe(200);
		const lr = linkSse.body!.getReader();
		const login = await fetch(`${url}/auth?t=${linkTok}`, { redirect: "manual" });
		expect(login.status).toBe(302);
		expect(await drain(lr)).toBe("eof");
		const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
		const cookieSse = await fetch(`${url}/api/v1/events`, { headers: { cookie } });
		expect(cookieSse.status).toBe(200);
		const cr = cookieSse.body!.getReader();
		expect(
			(await fetch(`${url}/api/v1/auth/logout`, { method: "POST", headers: { cookie, "sec-fetch-site": "same-origin" } })).status,
		).toBe(204);
		expect(await drain(cr)).toBe("eof");
		expect((await fetch(`${url}/api/v1/events`, { headers: { cookie } })).status).toBe(401);
	});

	test("scopes tower reads for controller and pilot and protects workspace 501 stubs", async () => {
		const home = mkHome();
		const { url, token } = await startServer(home);
		const createdIds: string[] = [];
		for (const [slug, place_key] of [
			["t1-old", "/work/r-old"],
			["t1", "/work/r-same"],
			["t2", "/work/r-other"],
		]) {
			const created = await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key, folder: `/work/p-${slug}` }),
			});
			expect(created.status).toBe(201);
			const { id } = (await created.json()) as { id: string };
			createdIds.push(id);
		}
		const [t1Old, t1, t2] = createdIds as [string, string, string];
		expect(
			(
				await fetch(`${url}/api/v1/towers/${t1Old}`, {
					method: "PATCH",
					headers: { ...bearer(token), "content-type": "application/json" },
					body: JSON.stringify({ reports_enabled: true }),
				})
			).status,
		).toBe(200);

		await seedFlight(url, token, t1, "f1", "p1");
		const ctrl1 = fs.readFileSync(
			(await mint(url, token, { role: "controller", tower_id: t1 })).data.token_file,
			"utf8",
		).trim();
		const pilot1 = fs.readFileSync(
			(await mint(url, token, { role: "pilot", tower_id: t1, flight_id: "f1" })).data.token_file,
			"utf8",
		).trim();
		const humanList = (await (await fetch(`${url}/api/v1/towers`, { headers: bearer(token) })).json()) as { towers: { id: string }[] };
		const ctrlList = (await (await fetch(`${url}/api/v1/towers`, { headers: bearer(ctrl1) })).json()) as { towers: { id: string }[] };
		const pilotList = (await (await fetch(`${url}/api/v1/towers`, { headers: bearer(pilot1) })).json()) as { towers: { id: string }[] };
		expect(humanList.towers.map((t) => t.id).sort()).toEqual([t1Old, t1, t2].sort());
		expect(ctrlList.towers.map((t) => t.id)).toEqual([t1]);
		expect(pilotList.towers.map((t) => t.id)).toEqual([t1]);

		expect((await fetch(`${url}/api/v1/towers/${t2}`, { headers: bearer(token) })).status).toBe(200);
		expect((await fetch(`${url}/api/v1/towers/${t1}`, { headers: bearer(ctrl1) })).status).toBe(200);
		expect((await fetch(`${url}/api/v1/towers/${t2}`, { headers: bearer(ctrl1) })).status).toBe(403);
		expect((await fetch(`${url}/api/v1/towers/${t1}`, { headers: bearer(pilot1) })).status).toBe(200);
		expect((await fetch(`${url}/api/v1/towers/${t2}`, { headers: bearer(pilot1) })).status).toBe(403);

		for (const [method, p] of [
			["PATCH", `/api/v1/towers/${t1}/workspace/channels/1`],
			["POST", `/api/v1/towers/${t1}/workspace/channels/1/archive`],
			["POST", `/api/v1/towers/${t1}/workspace/messages/1/move`],
		] as const) {
			expect((await fetch(`${url}${p}`, { method })).status, `unauth ${method} ${p}`).toBe(401);
			expect((await fetch(`${url}${p}`, { method, headers: bearer(pilot1) })).status, `pilot ${method} ${p}`).toBe(403);
			expect((await fetch(`${url}${p}`, { method, headers: bearer(ctrl1) })).status, `ctrl ${method} ${p}`).toBe(501);
			expect((await fetch(`${url}${p}`, { method, headers: bearer(token) })).status, `human ${method} ${p}`).toBe(501);
		}
	});

	test("bootstraps 0600 human-token in 0700 XDG_CONFIG_HOME/airport without touching server home", async () => {
		const home = mkHome();
		const cfgDir = mkHome();
		const env = testServerEnv(home, {
			XDG_CONFIG_HOME: cfgDir,
			AIRPORT_ADMIN_TOKEN_FILE: undefined,
		});
		const proc = Bun.spawn([BIN, "serve"], { env, stdout: "pipe", stderr: "pipe" });
		procs.push(proc);
		const url = await waitForServerUrl(home, proc);
		const tokenDir = path.join(cfgDir, "airport");
		const tokenFile = path.join(tokenDir, "human-token");
		expect(fs.existsSync(path.join(home, "human-token"))).toBe(false);
		expect(fs.existsSync(tokenFile)).toBe(true);
		expect(fs.statSync(tokenDir).mode & 0o777).toBe(0o700);
		expect(fs.statSync(tokenFile).mode & 0o777).toBe(0o600);
		const tok = fs.readFileSync(tokenFile, "utf8").trim();
		expect(tok).toMatch(/^[0-9a-f]{64}$/);
		const me = await fetch(`${url}/api/v1/auth/me`, { headers: bearer(tok) });
		expect(me.status).toBe(200);
		expect((await me.json()) as AuthIdentity).toEqual({
			role: "human", agent_id: null, tower_id: null, flight_id: null, flight_callsign: null, terminal_key: null,
		});
	});

	test.each([
		["custom AIRPORT_SERVER_HOME", (home: string) => ({ AIRPORT_SERVER_HOME: home })],
		["custom XDG_STATE_HOME", (home: string) => ({ XDG_STATE_HOME: home })],
	])("refuses to start with %s when neither AIRPORT_ADMIN_TOKEN_FILE nor XDG_CONFIG_HOME is set", async (_label, makeHomeEnv) => {
		const home = mkHome();
		const fakeHome = mkHome();
		const env = testServerEnv(fakeHome, {
			AIRPORT_ADMIN_TOKEN_FILE: undefined,
			XDG_CONFIG_HOME: undefined,
			AIRPORT_SERVER_HOME: undefined,
			XDG_STATE_HOME: undefined,
			...makeHomeEnv(home),
		});
		const proc = Bun.spawn([BIN, "serve"], { env, stdout: "pipe", stderr: "pipe" });
		procs.push(proc);
		const code = await proc.exited;
		const stderr = await new Response(proc.stderr as ReadableStream).text();
		expect(code).not.toBe(0);
		expect(stderr).toContain("AIRPORT_ADMIN_TOKEN_FILE");
		expect(stderr).toContain("XDG_CONFIG_HOME");
		expect(fs.existsSync(path.join(fakeHome, ".config", "airport", "human-token"))).toBe(false);
	});

	test("refuses to overwrite an existing human-token file when bootstrapping a fresh database", async () => {
		const home = mkHome();
		const cfgDir = mkHome();
		const tokenFile = path.join(cfgDir, "human-token");
		fs.writeFileSync(tokenFile, "existing-secret\n", { mode: 0o600 });
		const proc = Bun.spawn([BIN, "serve"], {
			env: testServerEnv(home, { AIRPORT_ADMIN_TOKEN_FILE: tokenFile }),
			stdout: "pipe",
			stderr: "pipe",
		});
		procs.push(proc);
		const code = await proc.exited;
		const stderr = await new Response(proc.stderr as ReadableStream).text();
		expect(code).not.toBe(0);
		expect(stderr).toContain("a person token already exists at");
		expect(stderr).toContain("AIRPORT_ADMIN_TOKEN_FILE");
		expect(fs.readFileSync(tokenFile, "utf8")).toBe("existing-secret\n");
		expect(fs.existsSync(path.join(home, "airport.db"))).toBe(false);
	});

	test("does not mint a second person token when database has a bootstrap row and target file is missing", async () => {
		const home = mkHome();
		const cfgDir = mkHome();
		const origFile = path.join(home, "human-token");
		const missingFile = path.join(cfgDir, "airport", "human-token");
		const first = await startServer(home, { AIRPORT_ADMIN_TOKEN_FILE: origFile });
		const firstToken = first.token;
		first.proc.kill("SIGKILL");
		await first.proc.exited;
		expect(fs.existsSync(origFile)).toBe(true);
		expect(fs.existsSync(missingFile)).toBe(false);

		// Restart pointing at a missing target path; must not mint a second bootstrap token.
		fs.rmSync(path.join(home, "server.url"), { force: true });
		const proc = Bun.spawn([BIN, "serve"], {
			env: testServerEnv(home, { AIRPORT_ADMIN_TOKEN_FILE: missingFile }),
			stdout: "pipe",
			stderr: "pipe",
		});
		procs.push(proc);
		const url = await waitForServerUrl(home, proc);
		expect(fs.existsSync(missingFile)).toBe(false);
		// Existing token still works and only one human bootstrap token exists.
		const listed = await fetch(`${url}/api/v1/tokens`, { headers: bearer(firstToken) });
		expect(listed.status).toBe(200);
		const body: { tokens: { role: string }[] } = await listed.json();
		expect(body.tokens.filter((t) => t.role === "human").length).toBe(1);
		proc.kill("SIGTERM");
		await proc.exited;
	});

	test("writes bootstrap human-token to $HOME/.config/airport/human-token when using the default server home", async () => {
		const fakeHome = mkHome();
		const defaultHome = path.join(fakeHome, ".local", "state", "airport-server");
		const env = testServerEnv(fakeHome, {
			AIRPORT_SERVER_HOME: undefined,
			XDG_STATE_HOME: undefined,
			XDG_CONFIG_HOME: undefined,
			AIRPORT_ADMIN_TOKEN_FILE: undefined,
		});
		const proc = Bun.spawn([BIN, "serve"], { env, stdout: "pipe", stderr: "pipe" });
		procs.push(proc);
		const url = await waitForServerUrl(defaultHome, proc);
		const tokenDir = path.join(fakeHome, ".config", "airport");
		const tokenFile = path.join(tokenDir, "human-token");
		expect(fs.existsSync(tokenFile)).toBe(true);
		expect(fs.existsSync(path.join(defaultHome, "human-token"))).toBe(false);
		expect(fs.statSync(tokenDir).mode & 0o777).toBe(0o700);
		expect(fs.statSync(tokenFile).mode & 0o777).toBe(0o600);
		const token = fs.readFileSync(tokenFile, "utf8").trim();
		const me = await fetch(`${url}/api/v1/auth/me`, { headers: bearer(token) });
		expect(me.status).toBe(200);
		proc.kill("SIGTERM");
		await proc.exited;
	});

	test("does not chmod an existing parent directory of explicit AIRPORT_ADMIN_TOKEN_FILE", async () => {
		const home = mkHome();
		const parent = mkHome();
		fs.chmodSync(parent, 0o755);
		const tokenFile = path.join(parent, "my-token");
		const srv = await startServer(home, { AIRPORT_ADMIN_TOKEN_FILE: tokenFile });
		expect(fs.statSync(parent).mode & 0o777).toBe(0o755);
		expect(fs.statSync(tokenFile).mode & 0o777).toBe(0o600);
		srv.proc.kill("SIGTERM");
		await srv.proc.exited;
	});

	test("testServerEnv isolates HOME and XDG_CONFIG_HOME from caller shell", async () => {
		const sentinelXdg = mkHome();
		const prevXdg = process.env.XDG_CONFIG_HOME;
		process.env.XDG_CONFIG_HOME = sentinelXdg;
		try {
			const home = mkHome();
			try {
				const srv = await startSharedServer(home);
				expect(fs.existsSync(path.join(sentinelXdg, "airport"))).toBe(false);
				expect(fs.existsSync(path.join(home, "human-token"))).toBe(true);
				await srv.stop();
			} finally {
				await cleanupTestServers();
			}
		} finally {
			if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = prevXdg;
		}
	});
});
