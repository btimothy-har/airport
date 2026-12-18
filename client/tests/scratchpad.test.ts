import { describe, expect, test } from "bun:test";
import { type AirportClient, createClient, NotImplementedError } from "../index.ts";
import { mkHome, recordFetch, startServer } from "./helpers.ts";

describe("scratchpad client", () => {
	test.each<[string, string, string, (c: AirportClient) => Promise<unknown>, unknown]>([
		[
			"list with filters and comma-joined ids",
			"GET",
			"/api/v1/towers/t1/scratchpad?text=deploy&standing_rule=true&struck=false&limit=10&ids=3%2C5%2C8",
			c => c.scratchpad.list("t1", { text: "deploy", standing_rule: true, struck: false, limit: 10, ids: [3, 5, 8] }),
			undefined,
		],
		[
			"list omits empty ids array",
			"GET",
			"/api/v1/towers/t1/scratchpad?all=true",
			c => c.scratchpad.list("t1", { all: true, ids: [] }),
			undefined,
		],
		[
			"create",
			"POST",
			"/api/v1/towers/t1/scratchpad",
			c => c.scratchpad.create("t1", { text: "Always run checks", standing_rule: true, evidence: "user ruling" }),
			{ text: "Always run checks", standing_rule: true, evidence: "user ruling" },
		],
		[
			"strike",
			"POST",
			"/api/v1/towers/t1/scratchpad/9/strike",
			c => c.scratchpad.strike("t1", 9, "superseded"),
			{ reason: "superseded" },
		],
		[
			"takeUp",
			"POST",
			"/api/v1/towers/t1/scratchpad/take-up",
			c => c.scratchpad.takeUp("t1", "t0"),
			{ from_tower_id: "t0" },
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
});
