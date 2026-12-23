import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { api, bearer, createTicketHarness, mkTower } from "./tickets-fixture.ts";

type TowerViewListResponse = components["schemas"]["TowerViewListResponse"];
type FlightRecord = components["schemas"]["FlightRecord"];
type FlightViewListResponse = components["schemas"]["FlightViewListResponse"];

const { startServer, cleanup } = createTicketHarness("airport-tie-");
afterEach(cleanup);

async function readFirstSseEvent(url: string, token: string, trigger: () => Promise<void>): Promise<{ tower_id: string }> {
	const ac = new AbortController();
	const res = await fetch(`${url}/api/v1/events?scope=ticket_created`, {
		headers: bearer(token),
		signal: ac.signal,
	});
	expect(res.status).toBe(200);
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	await trigger();
	let buf = "";
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) throw new Error("SSE closed before event");
			buf += dec.decode(value, { stream: true });
			for (const line of buf.split("\n")) {
				if (line.startsWith("data:")) {
					return JSON.parse(line.slice(5).trim()) as { tower_id: string };
				}
			}
		}
	} finally {
		ac.abort();
	}
}

describe("same-millisecond tie-breaking by insertion rowid", () => {
	test.each([
		[
			"GET /api/v1/towers lists same-millisecond towers in insertion order",
			async (ctx: { home: string; url: string; humanToken: string }) => {
				const created: string[] = [];
				let pair: [string, string] | undefined;
				for (let i = 0; i < 32 && !pair; i++) {
					const id = await mkTower(ctx.url, ctx.humanToken, `/repo/tie-${i}`);
					const earlier = created.find(prev => prev > id);
					if (earlier) pair = [earlier, id];
					created.push(id);
				}
				expect(pair).toBeDefined();
				const [first, second] = pair!;
				const db = new Database(path.join(ctx.home, "airport.db"));
				db.run("UPDATE towers SET created_at = 1000 WHERE id IN (?, ?)", [first, second]);
				db.close(true);

				const list = await api<TowerViewListResponse>(ctx.url, "/api/v1/towers", "GET", bearer(ctx.humanToken));
				expect(list.status).toBe(200);
				const ids = list.body.towers.map(t => t.id).filter(id => id === first || id === second);
				expect(ids).toEqual([first, second]);
			},
		],
		[
			"GET /api/v1/towers/{id}/flights?include_closed=true orders same-millisecond callsign reuse by insertion order",
			async (ctx: { home: string; url: string; humanToken: string }) => {
				const towerId = await mkTower(ctx.url, ctx.humanToken, "/repo/tie-flights");
				let pair: [FlightRecord, FlightRecord] | undefined;
				for (let i = 0; i < 32 && !pair; i++) {
					const callsign = `tern-${10 + i}`;
					const body = (terminal: string) => ({
						callsign,
						title: "Tie flight",
						charter: "Check tie order",
						repo: { key: "/repo/tie-flights", label: "tie", main: "/repo/tie-flights" },
						terminal,
						launched: 1000,
						copy: { kind: "full", path: `/wt/${callsign}`, branch: `wt/${callsign}`, base: "main" },
					});
					const f1 = await api<FlightRecord>(
						ctx.url,
						`/api/v1/towers/${towerId}/flights/${callsign}?expected_terminal=none`,
						"PUT",
						bearer(ctx.humanToken),
						body(`t-${i}-a`),
					);
					expect(f1.status).toBe(200);
					const del = await api(ctx.url, `/api/v1/towers/${towerId}/flights/${callsign}`, "DELETE", bearer(ctx.humanToken));
					expect(del.status).toBe(204);
					const f2 = await api<FlightRecord>(
						ctx.url,
						`/api/v1/towers/${towerId}/flights/${callsign}?expected_terminal=none`,
						"PUT",
						bearer(ctx.humanToken),
						body(`t-${i}-b`),
					);
					expect(f2.status).toBe(200);
					if (f1.body.id > f2.body.id) pair = [f1.body, f2.body];
				}
				expect(pair).toBeDefined();
				const [first, second] = pair!;

				const list = await api<FlightViewListResponse>(
					ctx.url,
					`/api/v1/towers/${towerId}/flights?include_closed=true`,
					"GET",
					bearer(ctx.humanToken),
				);
				expect(list.status).toBe(200);
				const ids = list.body.flights.map(f => f.id).filter(id => id === first.id || id === second.id);
				expect(ids).toEqual([first.id, second.id]);
			},
		],
		[
			"POST /api/v1/tickets attributes a human filing to the newest tower by rowid on same-millisecond tie",
			async (ctx: { home: string; url: string; humanToken: string }) => {
				const placeKey = "/repo/tie-event-tower";
				let pair: [string, string] | undefined;
				let prev = await mkTower(ctx.url, ctx.humanToken, placeKey);
				for (let i = 0; i < 32 && !pair; i++) {
					expect((await api(ctx.url, `/api/v1/towers/${prev}/end`, "POST", bearer(ctx.humanToken))).status).toBe(200);
					const next = await mkTower(ctx.url, ctx.humanToken, placeKey);
					if (prev > next) pair = [prev, next];
					prev = next;
				}
				expect(pair).toBeDefined();
				const [first, second] = pair!;
				const db = new Database(path.join(ctx.home, "airport.db"));
				db.run("UPDATE towers SET created_at = 1000 WHERE id IN (?, ?)", [first, second]);
				db.run("UPDATE towers SET created_at = 500 WHERE place_key = ? AND id NOT IN (?, ?)", [placeKey, first, second]);
				db.close(true);

				const ev = await readFirstSseEvent(ctx.url, ctx.humanToken, async () => {
					const res = await api(ctx.url, "/api/v1/tickets", "POST", bearer(ctx.humanToken), {
						place_key: placeKey,
						place_label: "tie",
						title: "Tie ticket",
						body: "body",
					});
					expect(res.status).toBe(201);
				});
				expect(ev.tower_id).toBe(second);
			},
		],
	])("%s", async (_name, run) => {
		const ctx = await startServer();
		await run(ctx);
	});
});
