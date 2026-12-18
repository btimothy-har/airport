import { afterEach, describe, expect, test } from "bun:test";
import { type AirportClient, createClient, NotImplementedError, PlanError } from "../index.ts";
import { cleanupTestServers, mkHome, recordFetch, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("plans client", () => {
	test.each<[string, string, string, (c: AirportClient) => Promise<unknown>, unknown]>([
		[
			"create",
			"POST",
			"/api/v1/plans",
			c =>
				c.plans.create({
					omp_session_id: "sess-1",
					base: "main",
					objectives: ["Ship client"],
					tickets: [1],
					steps: [
						{ id: "build", kind: "build", goal: "Build it", criteria: ["tests pass"] },
						{ id: "review", kind: "review", goal: "Review it", criteria: [] },
					],
				}),
			{
				omp_session_id: "sess-1",
				base: "main",
				objectives: ["Ship client"],
				tickets: [1],
				steps: [
					{ id: "build", kind: "build", goal: "Build it", criteria: ["tests pass"] },
					{ id: "review", kind: "review", goal: "Review it", criteria: [] },
				],
			},
		],
		[
			"get",
			"GET",
			"/api/v1/plans/15",
			c => c.plans.get(15),
			undefined,
		],
		[
			"getBySession encodes session id",
			"GET",
			"/api/v1/plans/by-session/sess%2F1%3Aa",
			c => c.plans.getBySession("sess/1:a"),
			undefined,
		],
		[
			"act",
			"POST",
			"/api/v1/plans/15/act",
			c => c.plans.act(15, { by: "pilot", act: { op: "start", id: "build" } }),
			{ by: "pilot", act: { op: "start", id: "build" } },
		],
	])("route %s sends expected request and throws NotImplementedError on 501", async (_name, method, pathWithQuery, call, expectedBody) => {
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

	test("getBySession returns undefined only on 404 not_found and throws PlanError on other errors", async () => {
		const notFound = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () =>
				new Response(JSON.stringify({ error: "not_found", message: "no plan" }), {
					status: 404,
					headers: { "content-type": "application/json" },
				}),
		});
		expect(await notFound.plans.getBySession("sess-none")).toBeUndefined();

		const unmatchedRoute = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () => new Response("Not Found", { status: 404, statusText: "Not Found" }),
		});
		await expect(unmatchedRoute.plans.getBySession("sess-bad-url")).rejects.toThrow(PlanError);
		await expect(unmatchedRoute.plans.getBySession("sess-bad-url")).rejects.toMatchObject({ status: 404, code: "http_error" });

		const conflict = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () =>
				new Response(JSON.stringify({ error: "conflict", message: "bad state" }), {
					status: 409,
					headers: { "content-type": "application/json" },
				}),
		});
		await expect(conflict.plans.getBySession("sess-err")).rejects.toThrow(PlanError);
		await expect(conflict.plans.getBySession("sess-err")).rejects.toMatchObject({ status: 409, code: "conflict" });
	});
});
