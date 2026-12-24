import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import {
	type AirportClient,
	AirportError,
	ClientError,
	CONNECT_RETRY_WINDOW_MS,
	createClient,
	DeliveryError,
	type FetchLike,
	NotImplementedError,
	PlanError,
	readUrlFile,
	ScratchpadError,
	TicketError,
} from "../index.ts";
import { cleanupTestServers, mkHome, recordFetch, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

async function seedTowerAndFlight(human: AirportClient) {
	const tower = await human.agents.createTower({ place_key: "/work/t1", folder: "/work/t1" });
	const flight = await human.agents.createFlight(tower.id, {
		callsign: "f1",
		title: "f1",
		charter: "work",
		repo: { key: "/work/t1", label: "t1", main: "/work/t1", folder: null },
		effort: "med",
		terminal: "p1",
		launched: Date.now(),
		copy: { kind: "full", path: "/work/wt-f1", branch: "wt/f1", base: "main" },
	});
	return { tower, flight };
}

describe("http client", () => {
	test("health, authMe, token mint/list/revoke, and tokenFile reading work against the real server", async () => {
		const home = mkHome();
		const srv = await startServer(home);

		const human = createClient({
			baseUrl: readUrlFile(srv.urlFile),
			tokenFile: srv.humanTokenFile,
		});
		expect(await human.http.health()).toEqual({ status: "ok", commit: "unknown", api_version: 1 });

		const me = await human.http.authMe();
		expect(me.role).toBe("human");

		const { tower, flight } = await seedTowerAndFlight(human);
		const minted = await human.http.mintToken({
			role: "pilot",
			tower_id: tower.id,
			flight_id: flight.id,
		});
		const pilotToken = fs.readFileSync(minted.token_file, "utf8").trim();
		const pilot = createClient({ baseUrl: srv.url, tokenFile: minted.token_file });
		const pilotHeld = createClient({ baseUrl: srv.url, token: pilotToken });
		const pilotMe = await pilot.http.authMe();
		expect(pilotMe).toEqual({
			role: "pilot",
			agent_id: minted.agent_id,
			tower_id: tower.id,
			flight_id: flight.id,
			flight_callsign: "f1",
			terminal_key: "p1",
		});

		const listed = await human.http.listTokens();
		expect(listed.tokens.some(t => t.token_id === minted.token_id)).toBe(true);

		await human.http.revokeToken(minted.token_id);
		await expect(pilotHeld.http.authMe()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
	});

	test("explicit token takes precedence over tokenFile when both are provided", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const { tower, flight } = await seedTowerAndFlight(human);
		const ctrl = await human.http.mintToken({ role: "controller", tower_id: tower.id, flight_id: null });
		const pilot = await human.http.mintToken({ role: "pilot", tower_id: tower.id, flight_id: flight.id });

		const client = createClient({
			baseUrl: srv.url,
			token: fs.readFileSync(ctrl.token_file, "utf8").trim(),
			tokenFile: pilot.token_file,
		});
		expect((await client.http.authMe()).role).toBe("controller");
	});

	test("tokenFile is re-read on demand so token rotation takes effect without recreating the client", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, token: srv.humanToken });

		const { tower, flight } = await seedTowerAndFlight(human);
		const first = await human.http.mintToken({ role: "controller", tower_id: tower.id, flight_id: null });
		const second = await human.http.mintToken({ role: "pilot", tower_id: tower.id, flight_id: flight.id });

		const sharedTokenFile = path.join(home, "rotating-token");
		fs.writeFileSync(sharedTokenFile, fs.readFileSync(first.token_file, "utf8"));

		const client = createClient({ baseUrl: srv.url, tokenFile: sharedTokenFile });
		expect((await client.http.authMe()).role).toBe("controller");

		fs.writeFileSync(sharedTokenFile, fs.readFileSync(second.token_file, "utf8"));
		expect((await client.http.authMe()).role).toBe("pilot");
	});

	test("missing or empty tokenFile fails with token_unavailable without retrying", async () => {
		const home = mkHome();
		const srv = await startServer(home);

		let missingReads = 0;
		const missing = createClient({
			baseUrl: () => {
				missingReads++;
				return srv.url;
			},
			tokenFile: path.join(home, "does-not-exist"),
		});
		await expect(missing.http.authMe()).rejects.toMatchObject({ status: 0, code: "token_unavailable" });
		expect(missingReads).toBe(1);

		const emptyFile = path.join(home, "empty-token");
		fs.writeFileSync(emptyFile, "   \n");
		let emptyReads = 0;
		const empty = createClient({
			baseUrl: () => {
				emptyReads++;
				return srv.url;
			},
			tokenFile: emptyFile,
		});
		await expect(empty.http.authMe()).rejects.toMatchObject({ status: 0, code: "token_unavailable" });
		expect(emptyReads).toBe(1);
	});

	test("readUrlFile maps missing file to network_error (retried) and empty or unreadable file to url_unavailable without retrying", async () => {
		const home = mkHome();
		const readMissing = readUrlFile(path.join(home, "server.url"));
		let missingReads = 0;
		const missing = createClient({
			baseUrl: () => {
				missingReads++;
				return readMissing();
			},
		});
		await expect(missing.http.health()).rejects.toMatchObject({ status: 0, code: "network_error" });
		expect(missingReads).toBeGreaterThan(1);

		const emptyFile = path.join(home, "empty.url");
		fs.writeFileSync(emptyFile, "  \n");
		const readEmpty = readUrlFile(emptyFile);
		let emptyReads = 0;
		const empty = createClient({
			baseUrl: () => {
				emptyReads++;
				return readEmpty();
			},
		});
		await expect(empty.http.health()).rejects.toMatchObject({ status: 0, code: "url_unavailable" });
		expect(emptyReads).toBe(1);

		const dirPath = path.join(home, "url-dir");
		fs.mkdirSync(dirPath);
		const readDir = readUrlFile(dirPath);
		let dirReads = 0;
		const unreadable = createClient({
			baseUrl: () => {
				dirReads++;
				return readDir();
			},
		});
		await expect(unreadable.http.health()).rejects.toMatchObject({ status: 0, code: "url_unavailable" });
		expect(dirReads).toBe(1);
	}, 10_000);

	test("501 not_implemented responses throw NotImplementedError with method and path", async () => {
		const client = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () => Response.json({ error: "not_implemented", message: "not implemented in this stage" }, { status: 501 }),
		});

		let caught: unknown;
		try {
			await client.tickets.list();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(NotImplementedError);
		expect(caught).toBeInstanceOf(ClientError);
		const err = caught as NotImplementedError;
		expect(err.status).toBe(501);
		expect(err.code).toBe("not_implemented");
		expect(err.method).toBe("GET");
		expect(err.path).toBe("/api/v1/tickets");
	});

	test("non-JSON error responses and network failures map to ClientError", async () => {
		const badJson = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () => new Response("bad gateway", { status: 502, statusText: "Bad Gateway" }),
		});
		await expect(badJson.http.health()).rejects.toMatchObject({
			status: 502,
			code: "http_error",
			message: "bad gateway",
		});

		const networkFail = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () => {
				throw new TypeError("connection refused");
			},
		});
		await expect(networkFail.http.health()).rejects.toMatchObject({
			status: 0,
			code: "network_error",
			message: "connection refused",
		});
	});

	test.each([
		["agents -> AirportError", (c: AirportClient) => c.agents.listFlights("t1"), AirportError],
		["deliveries -> DeliveryError", (c: AirportClient) => c.deliveries.get(1), DeliveryError],
		["tickets -> TicketError", (c: AirportClient) => c.tickets.list(), TicketError],
		["scratchpad -> ScratchpadError", (c: AirportClient) => c.scratchpad.list("t1"), ScratchpadError],
		["plans -> PlanError", (c: AirportClient) => c.plans.getByFlight("fl_0000000000000001"), PlanError],
	])("maps non-501 errors to domain subclass (%s)", async (_name, call, ExpectedError) => {
		const client = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () =>
				new Response(JSON.stringify({ error: "conflict", message: "boom" }), {
					status: 409,
					headers: { "content-type": "application/json" },
				}),
		});
		await expect(call(client)).rejects.toThrow(ExpectedError);
		await expect(call(client)).rejects.toMatchObject({ status: 409, code: "conflict", message: "boom" });
	});

	test.each([
		["graceful stop (SIGTERM, missing server.url)", "SIGTERM"],
		["crash (SIGKILL, stale server.url)", "SIGKILL"],
	] as const)("retries across a quick server restart (%s) and re-reads server.url", async (_label, signal) => {
		const home = mkHome();
		const srv1 = await startServer(home);
		const readUrl = readUrlFile(srv1.urlFile);
		let urlReads = 0;
		const firstAttemptSeen = Promise.withResolvers<void>();
		const client = createClient({
			baseUrl: () => {
				urlReads++;
				if (urlReads === 1) firstAttemptSeen.resolve();
				return readUrl();
			},
			tokenFile: srv1.humanTokenFile,
		});

		await srv1.stop(signal);
		const pending = client.http.health();
		await firstAttemptSeen.promise;
		await startServer(home);

		expect(await pending).toEqual({ status: "ok", commit: "unknown", api_version: 1 });
		expect(urlReads).toBeGreaterThan(1);
	});

	test("fails with network_error after about the retry window when the server stays down", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		await srv.stop("SIGKILL");
		const attemptTimes: number[] = [];
		const client = createClient({
			baseUrl: readUrlFile(srv.urlFile),
			fetch: (input, init) => {
				attemptTimes.push(Date.now());
				return globalThis.fetch(input, init);
			},
		});

		const started = Date.now();
		let caught: unknown;
		try {
			await client.http.health();
		} catch (error) {
			caught = error;
		}
		const elapsed = Date.now() - started;

		expect(caught).toBeInstanceOf(ClientError);
		expect(caught).toMatchObject({ status: 0, code: "network_error" });
		expect(attemptTimes.length).toBeGreaterThanOrEqual(10);
		expect(attemptTimes.length).toBeLessThanOrEqual(20);
		const firstGap = attemptTimes[1] - attemptTimes[0];
		const steadyGap = attemptTimes[4] - attemptTimes[3];
		expect(firstGap).toBeGreaterThanOrEqual(30);
		expect(firstGap).toBeLessThan(150);
		expect(steadyGap).toBeGreaterThanOrEqual(200);
		expect(steadyGap).toBeLessThan(400);
		expect(steadyGap).toBeGreaterThan(firstGap * 2);
		expect(elapsed).toBeGreaterThanOrEqual(CONNECT_RETRY_WINDOW_MS - 500);
		expect(elapsed).toBeLessThan(CONNECT_RETRY_WINDOW_MS + 1500);
	}, 10_000);

	test("does not retry an HTTP error response from the server", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const recorded = recordFetch();
		const client = createClient({
			baseUrl: srv.url,
			token: "not-a-valid-token",
			fetch: recorded.fetch,
		});

		await expect(client.http.authMe()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
		expect(recorded.calls).toHaveLength(1);

		let serverErrorCalls = 0;
		const serverErrorClient = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () => {
				serverErrorCalls++;
				return Response.json({ error: "unavailable", message: "restarting" }, { status: 503 });
			},
		});
		await expect(serverErrorClient.http.health()).rejects.toMatchObject({ status: 503, code: "unavailable" });
		expect(serverErrorCalls).toBe(1);
	});

	test("does not retry a timed-out request and retries nested ECONNREFUSED causes", async () => {
		let timeoutCalls = 0;
		const timedOutClient = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () => {
				timeoutCalls++;
				throw new ClientError("server request timed out", 0, "network_error", {
					cause: new DOMException("The operation timed out.", "TimeoutError"),
				});
			},
		});
		await expect(timedOutClient.http.health()).rejects.toMatchObject({ status: 0, code: "network_error" });
		expect(timeoutCalls).toBe(1);

		let nestedCalls = 0;
		const nestedRefusedClient = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () => {
				nestedCalls++;
				if (nestedCalls === 1) {
					throw new TypeError("fetch failed", {
						cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
					});
				}
				return Response.json({ status: "ok", commit: "unknown", api_version: 1 });
			},
		});
		expect(await nestedRefusedClient.http.health()).toEqual({ status: "ok", commit: "unknown", api_version: 1 });
		expect(nestedCalls).toBe(2);
	});

	test("does not retry when the server drops the connection after accepting it", async () => {
		const sockets = new Set<net.Socket>();
		const server = net.createServer(socket => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			socket.once("data", () => socket.destroy());
		});
		const listening = Promise.withResolvers<void>();
		server.listen(0, "127.0.0.1", listening.resolve);
		await listening.promise;
		const port = (server.address() as net.AddressInfo).port;

		try {
			const recorded = recordFetch();
			const client = createClient({
				baseUrl: `http://127.0.0.1:${port}`,
				fetch: recorded.fetch,
			});
			await expect(client.http.health()).rejects.toMatchObject({ status: 0, code: "network_error" });
			expect(recorded.calls).toHaveLength(1);
		} finally {
			for (const socket of sockets) socket.destroy();
			server.close();
		}
	});

	test("stops retrying promptly with signal.reason when aborted during backoff", async () => {
		const home = mkHome();
		const readUrl = readUrlFile(path.join(home, "server.url"));
		let urlReads = 0;
		const cappedSleepReached = Promise.withResolvers<void>();
		const client = createClient({
			baseUrl: () => {
				urlReads++;
				if (urlReads === 4) cappedSleepReached.resolve();
				return readUrl();
			},
		});
		const ac = new AbortController();
		const reason = new Error("caller cancelled");

		const pending = client.http.request({ method: "GET", path: "/api/v1/health", auth: false, signal: ac.signal });
		await cappedSleepReached.promise;
		const abortedAt = Date.now();
		ac.abort(reason);

		let caught: unknown;
		try {
			await pending;
		} catch (error) {
			caught = error;
		}
		expect(caught).toBe(reason);
		expect(Date.now() - abortedAt).toBeLessThan(100);
		expect(urlReads).toBe(4);

		const preAborted = new AbortController();
		const preReason = new Error("already cancelled");
		preAborted.abort(preReason);
		let preCaught: unknown;
		try {
			await client.http.request({ method: "GET", path: "/api/v1/health", auth: false, signal: preAborted.signal });
		} catch (error) {
			preCaught = error;
		}
		expect(preCaught).toBe(preReason);
		expect(urlReads).toBe(4);
	});

	test("timeoutMs aborts slow non-SSE requests as network_error while allowing per-request overrides, caller aborts, and untimed SSE", async () => {
		// Genuine wall-clock delay exercises real AbortSignal.timeout deadlines.
		const delayedFetch: FetchLike = (_input, init) => {
			const { promise, resolve, reject } = Promise.withResolvers<Response>();
			const timer = setTimeout(() => {
				resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
			}, 50);
			init?.signal?.addEventListener(
				"abort",
				() => {
					clearTimeout(timer);
					reject(init.signal!.reason);
				},
				{ once: true },
			);
			return promise;
		};

		const client = createClient({
			baseUrl: "http://127.0.0.1:7420",
			token: "tok",
			timeoutMs: 15,
			fetch: delayedFetch,
		});

		await expect(client.http.request({ method: "GET", path: "/api/v1/health", auth: false })).rejects.toMatchObject({
			status: 0,
			code: "network_error",
			message: "server request timed out",
		});
		await expect(
			client.http.request({ method: "GET", path: "/api/v1/health", auth: false, timeoutMs: 250 }),
		).resolves.toEqual({ ok: true });

		// SSE requests ignore timeoutMs so long-lived streams are not cut off.
		const sseRes = await client.http.send({
			method: "GET",
			path: "/api/v1/events",
			headers: { accept: "text/event-stream" },
		});
		expect(sseRes.status).toBe(200);

		// Caller abort preserves the caller's AbortError rather than reporting a timeout.
		const ac = new AbortController();
		const pending = client.http.request({
			method: "GET",
			path: "/api/v1/health",
			auth: false,
			timeoutMs: 250,
			signal: ac.signal,
		});
		ac.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });

		// Timeout firing mid-body (during res.text()) also maps to server request timed out.
		const stallingBodyFetch: FetchLike = async (_input, init) => {
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason), { once: true });
				},
			});
			return new Response(stream, { status: 200 });
		};
		const bodyClient = createClient({
			baseUrl: "http://127.0.0.1:7420",
			token: "tok",
			timeoutMs: 15,
			fetch: stallingBodyFetch,
		});
		await expect(bodyClient.http.request({ method: "GET", path: "/api/v1/health", auth: false })).rejects.toMatchObject({
			status: 0,
			code: "network_error",
			message: "server request timed out",
		});
	});

	test("PlansClient.endStep disables the client default timeout while still honoring caller AbortSignal", async () => {
		// Exercises real AbortSignal.timeout(20) against the platform clock to prove endStep passes timeoutMs: null.
		const responsePayload = {
			plan: { id: 1, omp_session_id: "s1", flight_id: "a", state: "complete", base: "main", filed: 1000, holds: 0, objectives: ["Ship"], tickets: [], steps: [], log: [] },
			outcome: "completed",
			blocking: [],
			suggestions: [],
		};
		const slowFetch: FetchLike = (_input, init) => {
			const { promise, resolve, reject } = Promise.withResolvers<Response>();
			const timer = setTimeout(
				() => resolve(new Response(JSON.stringify(responsePayload), { status: 200, headers: { "content-type": "application/json" } })),
				60,
			);
			init?.signal?.addEventListener(
				"abort",
				() => {
					clearTimeout(timer);
					reject(init.signal!.reason);
				},
				{ once: true },
			);
			return promise;
		};

		const client = createClient({
			baseUrl: "http://127.0.0.1:7420",
			token: "tok",
			timeoutMs: 20,
			fetch: slowFetch,
		});

		await expect(client.plans.endStep(1, "build", { result: "done" })).resolves.toMatchObject({ outcome: "completed" });

		const ac = new AbortController();
		const pending = client.plans.endStep(1, "build", { result: "done" }, { signal: ac.signal });
		ac.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	});

	test("endStep still gets its answer once the runtime's own idle limit has cut another waiting request", async () => {
		// The idle limit is read when a process starts, so a child process runs with it lowered. The server
		// answers endStep only after the plain request beside it was cut, so the wait is known to pass the limit.
		const script = `
			import { createClient } from ${JSON.stringify(path.resolve(import.meta.dir, "../index.ts"))};
			const cut = Promise.withResolvers();
			const ended = Promise.withResolvers();
			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				idleTimeout: 0,
				async fetch(request) {
					if (!request.url.endsWith("/end")) return await new Promise(() => {});
					ended.resolve();
					await cut.promise;
					return Response.json({ outcome: "completed" });
				},
			});
			const client = createClient({ baseUrl: server.url.href, token: "tok" });
			const end = client.plans.endStep(1, "build", { result: "done" }).then(r => r.outcome, e => e.message);
			await ended.promise;
			const plain = await fetch(server.url).catch(e => e.name);
			cut.resolve();
			console.log(JSON.stringify({ plain, end: await end }));
			process.exit(0);
		`;
		const child = Bun.spawn([process.execPath, "-e", script], {
			env: { ...process.env, BUN_CONFIG_HTTP_IDLE_TIMEOUT: "1" },
			stdout: "pipe",
			stderr: "inherit",
		});

		expect(JSON.parse(await new Response(child.stdout).text())).toEqual({ plain: "TimeoutError", end: "completed" });
	}, 60_000);
});
