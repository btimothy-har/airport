import { afterEach, describe, expect, test } from "bun:test";
import { type AirportClient, createClient, NotImplementedError } from "../index.ts";
import { cleanupTestServers, mkHome, recordFetch, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("tickets client", () => {
	test.each<[string, string, string, (c: AirportClient) => Promise<unknown>, unknown]>([
		[
			"list with multi-value place/state and open filter",
			"GET",
			"/api/v1/tickets?place=repo-a&place=repo-b&tower_id=t1&state=ready&state=blocked&open=true&holder=f1&assigned_to=f2&label=bug",
			c =>
				c.tickets.list({
					place: ["repo-a", "repo-b"],
					tower_id: "t1",
					state: ["ready", "blocked"],
					open: true,
					holder: "f1",
					assigned_to: "f2",
					label: "bug",
				}),
			undefined,
		],
		[
			"create",
			"POST",
			"/api/v1/tickets",
			c =>
				c.tickets.create({
					place_key: "repo-a",
					place_label: "airport",
					title: "Add client",
					body: "HTTP client for tickets",
					labels: ["client"],
				}),
			{
				place_key: "repo-a",
				place_label: "airport",
				title: "Add client",
				body: "HTTP client for tickets",
				labels: ["client"],
			},
		],
		[
			"get",
			"GET",
			"/api/v1/tickets/42",
			c => c.tickets.get(42),
			undefined,
		],
		[
			"postUpdate",
			"POST",
			"/api/v1/tickets/42/updates",
			c => c.tickets.postUpdate(42, { state: "claimed", text: "starting work", branch: "feat/x" }),
			{ state: "claimed", text: "starting work", branch: "feat/x" },
		],
		[
			"updateMetadata",
			"PATCH",
			"/api/v1/tickets/42/metadata",
			c => c.tickets.updateMetadata(42, { labels: ["bug", "urgent"], waits_for: [10], clear_parent: true }),
			{ labels: ["bug", "urgent"], waits_for: [10], clear_parent: true },
		],
		[
			"assign with wait=true",
			"PUT",
			"/api/v1/tickets/42/assignment?wait=true",
			c => c.tickets.assign(42, { terminal_key: "t1/f1@p1", text: "please take this" }, { wait: true }),
			{ terminal_key: "t1/f1@p1", text: "please take this" },
		],
		[
			"withdrawAssignment",
			"DELETE",
			"/api/v1/tickets/42/assignment",
			c => c.tickets.withdrawAssignment(42),
			undefined,
		],
		[
			"releaseAll",
			"POST",
			"/api/v1/tickets/release-all",
			c => c.tickets.releaseAll({ holder: "t1/f1@p1", reason: "flight closed" }),
			{ holder: "t1/f1@p1", reason: "flight closed" },
		],
		[
			"listPlaces",
			"GET",
			"/api/v1/tickets/places?filed_by=controller%3At1",
			c => c.tickets.listPlaces("controller:t1"),
			undefined,
		],
		[
			"listLabels",
			"GET",
			"/api/v1/labels?place=repo-a",
			c => c.tickets.listLabels("repo-a"),
			undefined,
		],
		[
			"updateLabelColour encodes label name",
			"PATCH",
			"/api/v1/labels/needs%20design%2Fui",
			c => c.tickets.updateLabelColour("needs design/ui", "cyan"),
			{ colour: "cyan" },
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
