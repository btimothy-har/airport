import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

type ErrorResponse = components["schemas"]["ErrorResponse"];

afterEach(cleanupTestServers);

type Caller =
	| "unauth"
	| "human"
	| "ownController"
	| "otherController"
	| "ownPilot"
	| "otherFlightPilot"
	| "otherTowerPilot";
interface RouteCase {
	name: string;
	method: "GET" | "POST";
	path: string;
	allowed: Caller[];
}

const ROUTES: RouteCase[] = [
];

const ALL_CALLERS: Caller[] = [
	"unauth",
	"human",
	"ownController",
	"otherController",
	"ownPilot",
	"otherFlightPilot",
	"otherTowerPilot",
];

describe("machine routes authorization and 501 stubs", () => {
	test("each machine route enforces caller authorization before returning 501 not_implemented", async () => {
		const srv = await startServer(mkHome());
		const mkTower = async (slug: string) => {
			const r = await fetch(`${srv.url}/api/v1/towers`, {
				method: "POST",
				headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
				body: JSON.stringify({ place_key: `/work/${slug}`, folder: `/work/${slug}` }),
			});
			expect(r.status).toBe(201);
			return ((await r.json()) as { id: string }).id;
		};
		const mkFlight = async (towerId: string, callsign: string, terminal: string) => {
			const r = await fetch(`${srv.url}/api/v1/towers/${towerId}/flights/${callsign}`, {
				method: "PUT",
				headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
				body: JSON.stringify({
					callsign, title: callsign, charter: "c", terminal, launched: 1000,
					repo: { key: `/work/${towerId}`, label: "repo", main: `/work/${towerId}` },
					copy: { kind: "full", path: `/work/${towerId}/wt-${callsign}`, branch: `wt/${callsign}`, base: "main" },
				}),
			});
			expect(r.status).toBe(200);
			const body = (await r.json()) as { id: string };
			return body.id;
		};
		const t1 = await mkTower("t1");
		const t2 = await mkTower("t2");
		const [fl1, fl2, fl3] = await Promise.all([
			mkFlight(t1, "falcon-10", "term-1"),
			mkFlight(t1, "wren-20", "term-2"),
			mkFlight(t2, "falcon-10", "term-3"),
		]);
		const tokens: Record<Exclude<Caller, "unauth">, string> = {
			human: srv.humanToken,
			ownController: (
				await mintTokenFile(srv, {
					role: "controller",
					tower_id: t1,
					flight_id: null,
				})
			).token,
			otherController: (
				await mintTokenFile(srv, {
					role: "controller",
					tower_id: t2,
					flight_id: null,
				})
			).token,
			ownPilot: (
				await mintTokenFile(srv, {
					role: "pilot",
					tower_id: t1,
					flight_id: fl1,
				})
			).token,
			otherFlightPilot: (
				await mintTokenFile(srv, {
					role: "pilot",
					tower_id: t1,
					flight_id: fl2,
				})
			).token,
			otherTowerPilot: (
				await mintTokenFile(srv, {
					role: "pilot",
					tower_id: t2,
					flight_id: fl3,
				})
			).token,
		};

		for (const route of ROUTES) {
			for (const caller of ALL_CALLERS) {
				const headers: Record<string, string> = {};
				if (caller !== "unauth") {
					headers.authorization = `Bearer ${tokens[caller]}`;
				}
				const res = await fetch(`${srv.url}${route.path}`, {
					method: route.method,
					headers,
				});
				const body = (await res.json()) as ErrorResponse;
				if (caller === "unauth") {
					expect(res.status, `${route.name} (${caller})`).toBe(401);
					expect(body.error, `${route.name} (${caller})`).toBe("unauthorized");
				} else if (route.allowed.includes(caller)) {
					expect(res.status, `${route.name} (${caller})`).toBe(501);
					expect(body, `${route.name} (${caller})`).toEqual({
						error: "not_implemented",
						message: "not implemented in this stage",
					});
				} else {
					expect(res.status, `${route.name} (${caller})`).toBe(403);
					expect(body.error, `${route.name} (${caller})`).toBe("forbidden");
				}
			}
		}
	});

	test("tower-end route is not mounted under /api/v1/machine/", async () => {
		const srv = await startServer(mkHome());
		const res = await fetch(`${srv.url}/api/v1/machine/towers/t1/end`, {
			method: "POST",
			headers: { authorization: `Bearer ${srv.humanToken}` },
		});
		expect(res.status).toBe(404);
	});
});
