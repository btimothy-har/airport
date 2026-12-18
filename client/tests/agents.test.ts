import { afterEach, describe, expect, test } from "bun:test";
import { type AirportClient, AirportError, createClient, NotImplementedError } from "../index.ts";
import { cleanupTestServers, mkHome, recordFetch, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("agents client", () => {
	test("towers create, list, get, and 404/409 AirportError mapping work against the real server", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const client = createClient({ baseUrl: srv.url, token: srv.humanToken });

		const created = await client.agents.createTower({
			id: "t1",
			place_key: "repo-t1",
			place_path: "/tmp/t1",
			repo_label: "airport",
		});
		expect(created.id).toBe("t1");
		expect(created.place_key).toBe("repo-t1");

		const listed = await client.agents.listTowers();
		expect(listed.map(t => t.id)).toEqual(["t1"]);

		const fetched = await client.agents.getTower("t1");
		expect(fetched).toEqual(created);

		await expect(client.agents.getTower("missing")).rejects.toThrow(AirportError);
		await expect(client.agents.getTower("missing")).rejects.toMatchObject({
			status: 404,
			code: "not_found",
			kind: "not_found",
		});

		await expect(
			client.agents.createTower({ id: "t1", place_key: "repo-t1", place_path: "/tmp/t1" }),
		).rejects.toMatchObject({ status: 409, code: "conflict", kind: "conflict" });
	});

	test.each<[string, string, string, (c: AirportClient) => Promise<unknown>, unknown]>([
		[
			"updateTower",
			"PATCH",
			"/api/v1/towers/t1",
			c => c.agents.updateTower("t1", { label: "renamed", reports_enabled: true }),
			{ label: "renamed", reports_enabled: true },
		],
		[
			"listFlights",
			"GET",
			"/api/v1/towers/t1/flights",
			c => c.agents.listFlights("t1"),
			undefined,
		],
		[
			"upsertFlight",
			"PUT",
			"/api/v1/towers/t1/flights/f1",
			c =>
				c.agents.upsertFlight("t1", "f1", {
					id: "f1",
					title: "Test flight",
					charter: "Build client",
					repo: { key: "repo-t1", label: "airport", main: "/tmp/t1" },
					terminal: "t1m1",
					launched: 1000,
					copy: { path: "/tmp/wt", branch: "feat/x", base: "refs/heads/main" },
				}),
			{
				id: "f1",
				title: "Test flight",
				charter: "Build client",
				repo: { key: "repo-t1", label: "airport", main: "/tmp/t1" },
				terminal: "t1m1",
				launched: 1000,
				copy: { path: "/tmp/wt", branch: "feat/x", base: "refs/heads/main" },
			},
		],
		[
			"deleteFlight",
			"DELETE",
			"/api/v1/towers/t1/flights/f1",
			c => c.agents.deleteFlight("t1", "f1"),
			undefined,
		],
		[
			"listSessions with prefix",
			"GET",
			"/api/v1/towers/t1/sessions?prefix=t1%2Ff1",
			c => c.agents.listSessions("t1", "t1/f1"),
			undefined,
		],
		[
			"listSessions omits undefined prefix",
			"GET",
			"/api/v1/towers/t1/sessions",
			c => c.agents.listSessions("t1"),
			undefined,
		],
		[
			"registerSession",
			"POST",
			"/api/v1/towers/t1/sessions",
			c => c.agents.registerSession("t1", { key: "t1/f1@p1", terminal: "p1" }),
			{ key: "t1/f1@p1", terminal: "p1" },
		],
		[
			"updateSession encodes sessionKey",
			"PATCH",
			"/api/v1/towers/t1/sessions/t1%2Ff1%40p1",
			c => c.agents.updateSession("t1", "t1/f1@p1", { terminal: "p1", omp_session_id: "omp-1" }),
			{ terminal: "p1", omp_session_id: "omp-1" },
		],
		[
			"forgetSessions",
			"DELETE",
			"/api/v1/towers/t1/sessions?prefix=t1%2Ff1",
			c => c.agents.forgetSessions("t1", "t1/f1"),
			undefined,
		],
		[
			"getControllerState",
			"GET",
			"/api/v1/towers/t1/controller",
			c => c.agents.getControllerState("t1"),
			undefined,
		],
		[
			"updateControllerState",
			"PATCH",
			"/api/v1/towers/t1/controller",
			c => c.agents.updateControllerState("t1", { watch_seconds: 30 }),
			{ watch_seconds: 30 },
		],
		[
			"getControllerNews",
			"GET",
			"/api/v1/towers/t1/controller/news?place=repo-t1",
			c => c.agents.getControllerNews("t1", "repo-t1"),
			undefined,
		],
		[
			"markControllerRead",
			"POST",
			"/api/v1/towers/t1/controller/read",
			c => c.agents.markControllerRead("t1", { cursor: 42 }),
			{ cursor: 42 },
		],
		[
			"takeUpController",
			"POST",
			"/api/v1/towers/t1/controller/take-up",
			c => c.agents.takeUpController("t1", "t0"),
			{ from_tower_id: "t0" },
		],
		[
			"getScrubContext",
			"GET",
			"/api/v1/towers/t1/scrub-context",
			c => c.agents.getScrubContext("t1"),
			undefined,
		],
	])("stubbed route %s sends expected request and throws NotImplementedError on 501", async (_name, method, pathWithQuery, call, expectedBody) => {
		const home = mkHome();
		const srv = await startServer(home);
		const rec = recordFetch();
		const client = createClient({ baseUrl: srv.url, token: srv.humanToken, fetch: rec.fetch });

		await expect(call(client)).rejects.toThrow(NotImplementedError);
		expect(rec.calls).toHaveLength(1);
		expect(rec.calls[0]!.method).toBe(method);
		expect(rec.calls[0]!.url).toBe(`${srv.url}${pathWithQuery}`);
		expect(rec.calls[0]!.authorization).toBe(`Bearer ${srv.humanToken}`);
		expect(rec.calls[0]!.body).toEqual(expectedBody);
	});
});
