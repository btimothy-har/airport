import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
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
	| "otherTowerPilot"
	| "flightlessPilot";

interface RouteCase {
	name: string;
	method: "GET" | "POST";
	path: string;
	allowed: Caller[];
}

const ROUTES: RouteCase[] = [
	{
		name: "open tower",
		method: "POST",
		path: "/api/v1/machine/towers/open",
		allowed: ["human"],
	},
	{
		name: "reconcile tower",
		method: "POST",
		path: "/api/v1/machine/towers/t1/reconcile",
		allowed: ["human", "ownController"],
	},
	{
		name: "new flight",
		method: "POST",
		path: "/api/v1/machine/towers/t1/flights",
		allowed: ["human", "ownController"],
	},
	{
		name: "start flight",
		method: "POST",
		path: "/api/v1/machine/towers/t1/flights/falcon-10/start",
		allowed: ["human", "ownController"],
	},
	{
		name: "close flight",
		method: "POST",
		path: "/api/v1/machine/towers/t1/flights/falcon-10/close",
		allowed: ["human", "ownController"],
	},
	{
		name: "park flight",
		method: "POST",
		path: "/api/v1/machine/towers/t1/flights/falcon-10/park",
		allowed: ["human", "ownPilot"],
	},
	{
		name: "list sessions",
		method: "GET",
		path: "/api/v1/machine/towers/t1/sessions",
		allowed: ["human", "ownController"],
	},
	{
		name: "send message",
		method: "POST",
		path: "/api/v1/machine/towers/t1/messages",
		allowed: ["ownController", "ownPilot", "otherFlightPilot"],
	},
	{
		name: "assign flight",
		method: "POST",
		path: "/api/v1/machine/towers/t1/flights/falcon-10/assign",
		allowed: ["human", "ownController"],
	},
	{
		name: "answer plan",
		method: "POST",
		path: "/api/v1/machine/towers/t1/flights/falcon-10/plan-answer",
		allowed: ["human", "ownController"],
	},
];

const ALL_CALLERS: Caller[] = [
	"unauth",
	"human",
	"ownController",
	"otherController",
	"ownPilot",
	"otherFlightPilot",
	"otherTowerPilot",
	"flightlessPilot",
];

describe("machine routes authorization and 501 stubs", () => {
	test("each machine route enforces caller authorization before returning 501 not_implemented", async () => {
		const srv = await startServer(mkHome());
		const tokens: Record<Exclude<Caller, "unauth">, string> = {
			human: fs.readFileSync(srv.humanTokenFile, "utf8").trim(),
			ownController: (
				await mintTokenFile(srv, {
					role: "controller",
					tower_id: "t1",
					flight_id: null,
					terminal_key: "controller:t1",
				})
			).token,
			otherController: (
				await mintTokenFile(srv, {
					role: "controller",
					tower_id: "t2",
					flight_id: null,
					terminal_key: "controller:t2",
				})
			).token,
			ownPilot: (
				await mintTokenFile(srv, {
					role: "pilot",
					tower_id: "t1",
					flight_id: "falcon-10",
					terminal_key: "term-1",
				})
			).token,
			otherFlightPilot: (
				await mintTokenFile(srv, {
					role: "pilot",
					tower_id: "t1",
					flight_id: "wren-20",
					terminal_key: "term-2",
				})
			).token,
			otherTowerPilot: (
				await mintTokenFile(srv, {
					role: "pilot",
					tower_id: "t2",
					flight_id: "falcon-10",
					terminal_key: "term-3",
				})
			).token,
			flightlessPilot: (
				await mintTokenFile(srv, {
					role: "pilot",
					tower_id: "t1",
					flight_id: null,
					terminal_key: "term-4",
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
		const human = fs.readFileSync(srv.humanTokenFile, "utf8").trim();
		const res = await fetch(`${srv.url}/api/v1/machine/towers/t1/end`, {
			method: "POST",
			headers: { authorization: `Bearer ${human}` },
		});
		expect(res.status).toBe(404);
	});
});
