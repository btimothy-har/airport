import { afterEach, describe, expect, test } from "bun:test";
import { AirportError, createClient, type FetchLike, type ResetControllerCheckoutResponse } from "../index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, recordFetch, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("machine client", () => {
	test("all machine calls send exact paths, queries, and JSON bodies to the real server and map errors", async () => {
		const srv = await startServer(mkHome());
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const tower = await admin.agents.createTower({ place_key: "/work/t1" });
		const flight = await admin.agents.createFlight(tower.id, {
			callsign: "falcon-10",
			title: "falcon-10",
			charter: "work",
			repo: { key: "/work/t1", label: "t1", main: "/work/t1", folder: null },
			effort: "med",
			terminal: "term-1",
			launched: Date.now(),
			copy: { kind: "full", path: "/work/wt-falcon-10", branch: "wt/falcon-10", base: "main" },
		});
		const ownCtrl = await mintTokenFile(srv, {
			role: "controller",
			tower_id: tower.id,
			flight_id: null,
		});
		const ownPilot = await mintTokenFile(srv, {
			role: "pilot",
			tower_id: tower.id,
			flight_id: flight.id,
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
		}> = [
			{
				name: "openTower",
				call: () => humanClient.machine.openTower({ folder: "/work/repo" }),
				method: "POST",
				path: "/api/v1/machine/towers/open",
				body: { folder: "/work/repo" },
			},
			{
				name: "startFlight",
				call: () => ctrlClient.machine.startFlight("t1", flight.id),
				method: "POST",
				path: `/api/v1/machine/towers/t1/flights/${flight.id}/start`,
				body: undefined,
			},
			{
				name: "closeFlight",
				call: () => ctrlClient.machine.closeFlight("t1", flight.id),
				method: "POST",
				path: `/api/v1/machine/towers/t1/flights/${flight.id}/close`,
				body: undefined,
			},
			{
				name: "parkFlight",
				call: () => pilotClient.machine.parkFlight("t1", flight.id),
				method: "POST",
				path: `/api/v1/machine/towers/t1/flights/${flight.id}/park`,
				body: undefined,
			},
			{
				name: "sendMessage",
				call: () => pilotClient.machine.sendMessage("t1", { to: "controller", text: "ready" }),
				method: "POST",
				path: "/api/v1/machine/towers/t1/messages",
				body: { to: "controller", text: "ready" },
			},
			{
				name: "assignFlight",
				call: () => ctrlClient.machine.assignFlight("t1", flight.id, { ticket: 7, text: "go" }),
				method: "POST",
				path: `/api/v1/machine/towers/t1/flights/${flight.id}/assign`,
				body: { ticket: 7, text: "go" },
			},
			{
				name: "answerPlan",
				call: () => ctrlClient.machine.answerPlan("t1", 7, { action: "approve", hold: 1, words: "ok" }),
				method: "POST",
				path: "/api/v1/machine/towers/t1/plans/7/answer",
				body: { action: "approve", hold: 1, words: "ok" },
			},
		];

		for (const item of cases) {
			rec.calls.length = 0;
			await expect(item.call(), item.name).rejects.toThrow(AirportError);
			expect(rec.calls[0], item.name).toMatchObject({
				method: item.method,
				url: `${srv.url}${item.path}`,
				body: item.body,
			});
		}

		// URL-encodes path segments with slashes (listSessions returns 404 for unknown tower).
		rec.calls.length = 0;
		await expect(humanClient.machine.listSessions("tw/1", { flightId: flight.id, limit: 5 })).rejects.toMatchObject({
			status: 404,
			code: "not_found",
		});
		expect(rec.calls[0]?.url).toBe(`${srv.url}/api/v1/machine/towers/tw%2F1/sessions?flight_id=${flight.id}&limit=5`);
		// Rejects callsign in flightId position with HTTP 400.
		await expect(ctrlClient.machine.startFlight(tower.id, "falcon-10")).rejects.toMatchObject({
			status: 400,
			code: "bad_request",
		});
		await expect(humanClient.machine.listSessions(tower.id, { flightId: "falcon-10" })).rejects.toMatchObject({
			status: 400,
			code: "bad_request",
		});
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
		await expect(client.machine.parkFlight("t1", "fl_0000000000000001")).rejects.toMatchObject({
			status: 0,
			code: "network_error",
			message: "server request timed out",
		});

		// Long-running machine calls override the short default with MACHINE_LONG_TIMEOUT_MS.
		await expect(client.machine.openTower({ folder: "/work/repo" })).resolves.toBeDefined();
		await expect(client.machine.newFlight("t1", { title: "T", charter: "C" })).resolves.toBeDefined();
		await expect(client.machine.startFlight("t1", "fl_0000000000000001")).resolves.toBeDefined();
		await expect(client.machine.closeFlight("t1", "fl_0000000000000001")).resolves.toBeDefined();
		await expect(client.machine.resetControllerCheckout("t1")).resolves.toBeDefined();
	});

	test("resetControllerCheckout posts with empty body, no signal, and no client timeout", async () => {
		const calls: Array<{ url: string; method?: string; body?: BodyInit | null; signal?: AbortSignal | null; timeout?: unknown }> = [];
		const body = {
			checkout_path: "/work/wt/controller-tw1",
			launch_dir: "/work/wt/controller-tw1",
			branch: "main",
			previous_head: "aaaa111",
			head: "bbbb222",
			discarded_tracked: 0,
			discarded_untracked: 0,
			discarded_commits: 0,
			text: "reset controller checkout to main (bbbb222); discarded 0 tracked, 0 untracked",
		} satisfies ResetControllerCheckoutResponse;
		const stubFetch: FetchLike = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			calls.push({
				url,
				method: init?.method,
				body: init?.body,
				signal: init?.signal,
				timeout: init && "timeout" in init ? init.timeout : undefined,
			});
			return new Response(JSON.stringify(body), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};
		const client = createClient({ baseUrl: "http://127.0.0.1:7420", token: "tok", timeoutMs: 15, fetch: stubFetch });
		expect(await client.machine.resetControllerCheckout("tw/1")).toEqual(body);
		expect(calls).toEqual([
			{
				url: "http://127.0.0.1:7420/api/v1/machine/towers/tw%2F1/checkout/reset",
				method: "POST",
				body: undefined,
				signal: undefined,
				timeout: false,
			},
		]);
	});
});
