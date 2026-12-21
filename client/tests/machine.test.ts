import { afterEach, describe, expect, test } from "bun:test";
import { AirportError, createClient, type FetchLike, MACHINE_LONG_TIMEOUT_MS, NotImplementedError } from "../index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("machine client", () => {
	test("all ten machine calls hit the real server, surfacing NotImplementedError when permitted and AirportError 403 when refused", async () => {
		const srv = await startServer(mkHome());
		const ownCtrl = await mintTokenFile(srv, {
			role: "controller",
			tower_id: "t1",
			flight_id: null,
			terminal_key: "controller:t1",
		});
		const ownPilot = await mintTokenFile(srv, {
			role: "pilot",
			tower_id: "t1",
			flight_id: "falcon-10",
			terminal_key: "term-1",
		});
		const humanClient = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ownCtrl.tokenFile });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: ownPilot.tokenFile });

		const permitted: Array<[string, () => Promise<unknown>]> = [
			["openTower", () => humanClient.machine.openTower({ folder: "/work/repo" })],
			["reconcileTower", () => ctrlClient.machine.reconcileTower("t1", { dry_run: true })],
			["newFlight", () => ctrlClient.machine.newFlight("t1", { title: "Build", charter: "Do the work" })],
			["startFlight", () => ctrlClient.machine.startFlight("t1", "falcon-10")],
			["closeFlight", () => ctrlClient.machine.closeFlight("t1", "falcon-10")],
			["parkFlight", () => pilotClient.machine.parkFlight("t1", "falcon-10")],
			["listSessions", () => ctrlClient.machine.listSessions("t1", { flight: "falcon-10", limit: 10 })],
			["sendMessage", () => pilotClient.machine.sendMessage("t1", { to: "controller", text: "ready" })],
			["assignFlight", () => ctrlClient.machine.assignFlight("t1", "falcon-10", { ticket: 7, text: "go" })],
			[
				"answerPlan",
				() => ctrlClient.machine.answerPlan("t1", "falcon-10", { action: "approve", holds: 1, words: "ok" }),
			],
		];

		for (const [name, call] of permitted) {
			await expect(call(), name).rejects.toThrow(NotImplementedError);
		}

		await expect(ctrlClient.machine.openTower({ folder: "/work/repo" })).rejects.toThrow(AirportError);
		await expect(ctrlClient.machine.openTower({ folder: "/work/repo" })).rejects.toMatchObject({
			status: 403,
			code: "forbidden",
		});
		await expect(humanClient.machine.sendMessage("t1", { to: "falcon-10", text: "hi" })).rejects.toMatchObject({
			status: 403,
			code: "forbidden",
		});
		await expect(ctrlClient.machine.parkFlight("t1", "falcon-10")).rejects.toMatchObject({
			status: 403,
			code: "forbidden",
		});
	});

	test("reconcileTower sends a JSON body even when req is omitted, and listSessions encodes query parameters", async () => {
		const calls: Array<{ method?: string; url: string; headers: Headers; body?: unknown }> = [];
		const client = createClient({
			baseUrl: "http://127.0.0.1:7420",
			token: "tok",
			fetch: async (input, init) => {
				calls.push({
					method: init?.method,
					url: String(input),
					headers: new Headers(init?.headers),
					body: init?.body,
				});
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			},
		});

		await client.machine.reconcileTower("tw/1");
		await client.machine.listSessions("tw/1", { flight: "falcon-10", limit: 5 });

		expect(calls[0]).toMatchObject({
			method: "POST",
			url: "http://127.0.0.1:7420/api/v1/machine/towers/tw%2F1/reconcile",
			body: "{}",
		});
		expect(calls[0]!.headers.get("content-type")).toBe("application/json");
		expect(calls[1]).toMatchObject({
			method: "GET",
			url: "http://127.0.0.1:7420/api/v1/machine/towers/tw%2F1/sessions?flight=falcon-10&limit=5",
		});
	});

	test("openTower, newFlight, startFlight, and closeFlight apply MACHINE_LONG_TIMEOUT_MS over a short client default", async () => {
		expect(MACHINE_LONG_TIMEOUT_MS).toBe(120_000);
		// Genuine wall-clock delay exercises real AbortSignal.timeout deadlines.
		const delayedFetch: FetchLike = (_input, init) => {
			const { promise, resolve, reject } = Promise.withResolvers<Response>();
			const timer = setTimeout(() => {
				resolve(new Response(JSON.stringify({ text: "ok" }), { status: 200 }));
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

		// A regular machine call inherits the short 15 ms client default and times out.
		await expect(client.machine.parkFlight("t1", "falcon-10")).rejects.toMatchObject({
			status: 0,
			code: "network_error",
			message: "server request timed out",
		});

		// Long-running machine calls override the short default with MACHINE_LONG_TIMEOUT_MS.
		await expect(client.machine.openTower({ folder: "/work/repo" })).resolves.toBeDefined();
		await expect(client.machine.newFlight("t1", { title: "T", charter: "C" })).resolves.toBeDefined();
		await expect(client.machine.startFlight("t1", "falcon-10")).resolves.toBeDefined();
		await expect(client.machine.closeFlight("t1", "falcon-10")).resolves.toBeDefined();
	});
});
