import { afterEach, describe, expect, test } from "bun:test";
import { AirportError, createClient, type FetchLike, NotImplementedError } from "../index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, recordFetch, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("machine client", () => {
	test("all ten machine calls send exact paths, queries, and JSON bodies to the real server and map 501/403 errors", async () => {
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
		const rec = recordFetch();
		const humanClient = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile, fetch: rec.fetch });
		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ownCtrl.tokenFile, fetch: rec.fetch });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: ownPilot.tokenFile, fetch: rec.fetch });

		const cases: Array<{
			name: string;
			call: () => Promise<unknown>;
			method: string;
			path: string;
			body: unknown;
			error?: typeof AirportError;
		}> = [
			{
				name: "openTower",
				call: () => humanClient.machine.openTower({ folder: "/work/repo" }),
				method: "POST",
				path: "/api/v1/machine/towers/open",
				body: { folder: "/work/repo" },
			},
			{
				name: "reconcileTower (default empty body)",
				call: () => ctrlClient.machine.reconcileTower("t1"),
				method: "POST",
				path: "/api/v1/machine/towers/t1/reconcile",
				body: {},
			},
			{
				name: "reconcileTower (dry_run)",
				call: () => ctrlClient.machine.reconcileTower("t1", { dry_run: true }),
				method: "POST",
				path: "/api/v1/machine/towers/t1/reconcile",
				body: { dry_run: true },
			},
			{
				name: "newFlight",
				call: () => ctrlClient.machine.newFlight("t1", { title: "Build", charter: "Do the work" }),
				method: "POST",
				path: "/api/v1/machine/towers/t1/flights",
				body: { title: "Build", charter: "Do the work" },
			},
			{
				name: "startFlight",
				call: () => ctrlClient.machine.startFlight("t1", "falcon-10"),
				method: "POST",
				path: "/api/v1/machine/towers/t1/flights/falcon-10/start",
				body: undefined,
			},
			{
				name: "closeFlight",
				call: () => ctrlClient.machine.closeFlight("t1", "falcon-10"),
				method: "POST",
				path: "/api/v1/machine/towers/t1/flights/falcon-10/close",
				body: undefined,
			},
			{
				name: "parkFlight",
				call: () => pilotClient.machine.parkFlight("t1", "falcon-10"),
				method: "POST",
				path: "/api/v1/machine/towers/t1/flights/falcon-10/park",
				body: undefined,
			},
			{
				name: "listSessions",
				call: () => ctrlClient.machine.listSessions("t1", { flight: "falcon-10", limit: 10 }),
				method: "GET",
				path: "/api/v1/machine/towers/t1/sessions?flight=falcon-10&limit=10",
				body: undefined,
			},
			{
				name: "sendMessage",
				call: () => pilotClient.machine.sendMessage("t1", { to: "controller", text: "ready" }),
				method: "POST",
				path: "/api/v1/machine/towers/t1/messages",
				body: { to: "controller", text: "ready" },
				error: AirportError,
			},
			{
				name: "assignFlight",
				call: () => ctrlClient.machine.assignFlight("t1", "falcon-10", { ticket: 7, text: "go" }),
				method: "POST",
				path: "/api/v1/machine/towers/t1/flights/falcon-10/assign",
				body: { ticket: 7, text: "go" },
				error: AirportError,
			},
			{
				name: "answerPlan",
				call: () => ctrlClient.machine.answerPlan("t1", "falcon-10", { action: "approve", holds: 1, words: "ok" }),
				method: "POST",
				path: "/api/v1/machine/towers/t1/flights/falcon-10/plan-answer",
				body: { action: "approve", holds: 1, words: "ok" },
				error: AirportError,
			},
		];

		for (const item of cases) {
			rec.calls.length = 0;
			await expect(item.call(), item.name).rejects.toThrow(item.error ?? NotImplementedError);
			expect(rec.calls[0], item.name).toMatchObject({
				method: item.method,
				url: `${srv.url}${item.path}`,
				body: item.body,
			});
		}

		// URL-encodes path segments with slashes.
		rec.calls.length = 0;
		await expect(humanClient.machine.listSessions("tw/1", { flight: "falcon-10", limit: 5 })).rejects.toThrow(
			NotImplementedError,
		);
		expect(rec.calls[0]?.url).toBe(`${srv.url}/api/v1/machine/towers/tw%2F1/sessions?flight=falcon-10&limit=5`);

		// Maps 403 refusal to AirportError with status and code.
		let refused: unknown;
		try {
			await ctrlClient.machine.openTower({ folder: "/work/repo" });
		} catch (error) {
			refused = error;
		}
		expect(refused).toBeInstanceOf(AirportError);
		expect(refused).toMatchObject({ status: 403, code: "forbidden" });
	});

	test("openTower, newFlight, startFlight, and closeFlight apply MACHINE_LONG_TIMEOUT_MS over a short client default", async () => {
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
