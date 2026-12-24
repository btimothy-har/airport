import { afterEach, expect, test } from "bun:test";
import * as path from "node:path";
import { createClient, type SessionView } from "../../client/index.ts";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

afterEach(cleanupTestServers);

async function setup() {
	const home = mkHome();
	const srv = await startServer(home);
	const client = createClient({ baseUrl: srv.url, token: srv.humanToken });
	const repo = path.join(home, "repo");
	const tower = await client.agents.createTower({ place_key: repo, label: "repo" });
	const towerUrl = `${srv.url}/api/v1/towers/${tower.id}`;
	const sessionsUrl = `${towerUrl}/sessions`;
	const createFlight = (callsign = "owl-1", terminal = "t1") => client.agents.createFlight(tower.id, {
		callsign,
		title: "Work",
		charter: "scope",
		repo: { key: repo, label: "repo", main: repo },
		terminal,
		launched: 1_734_700_000_000,
		copy: { kind: "full", path: path.join(home, callsign), branch: `wt/${callsign}`, base: "main" },
	});
	const post = (body: unknown, token = srv.humanToken) => fetch(sessionsUrl, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return { srv, client, tower, towerUrl, sessionsUrl, createFlight, post };
}

test.each([
	["a display key even with a valid agent_id", (agent: string, tower: string) => ({ key: `${tower}/owl-1@t1`, agent_id: agent })],
	["a missing agent_id", () => ({})],
	["a callsign as agent_id", () => ({ agent_id: "owl-1" })],
] as const)("human session registration rejects %s", async (_label, body) => {
	const { client, tower, createFlight, post } = await setup();
	const flight = await createFlight();
	const res = await post({ terminal: "t1", ...body(flight.pilot_agent_id, tower.id) });
	expect(res.status).toBe(400);
	expect(await res.json()).toMatchObject({ error: "bad_request" });
	expect(await client.agents.listSessions(tower.id)).toEqual([]);
});

test("a human registers a session against an opaque agent id", async () => {
	const { client, tower, createFlight, post } = await setup();
	const flight = await createFlight();
	const res = await post({ agent_id: flight.pilot_agent_id, terminal: "t1" });
	expect(res.status).toBe(201);
	const row = (await res.json()) as SessionView;
	expect(row).toMatchObject({ agent_id: flight.pilot_agent_id, key: `${tower.id}/owl-1@t1` });
	expect((await client.agents.listSessions(tower.id)).map(s => s.id)).toEqual([row.id]);
});

test("a pilot registers without providing agent_id or terminal", async () => {
	const { srv, tower, createFlight, post } = await setup();
	const flight = await createFlight();
	const { token } = await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: flight.id });
	const res = await post({}, token);
	expect(res.status).toBe(201);
	expect(await res.json()).toMatchObject({ agent_id: flight.pilot_agent_id, terminal: "t1" });
});

test.each(["agent_id", "terminal"] as const)("a pilot cannot override the token's %s", async field => {
	const { srv, client, tower, createFlight, post } = await setup();
	const flight = await createFlight();
	const other = await createFlight("jay-1", "t2");
	const { token } = await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: flight.id });
	const res = await post({ [field]: field === "agent_id" ? other.pilot_agent_id : "t-other" }, token);
	expect(res.status).toBe(403);
	expect(await client.agents.listSessions(tower.id)).toEqual([]);
});

test("a controller registers against its token's agent without providing agent_id", async () => {
	const { srv, tower, towerUrl, post } = await setup();
	const { token } = await mintTokenFile(srv, { role: "controller", tower_id: tower.id, flight_id: null });
	const agentsRes = await fetch(`${towerUrl}/agents`, { headers: { authorization: `Bearer ${srv.humanToken}` } });
	expect(agentsRes.status).toBe(200);
	const { agents } = (await agentsRes.json()) as components["schemas"]["AgentListResponse"];
	const res = await post({}, token);
	expect(res.status).toBe(201);
	expect(await res.json()).toMatchObject({ agent_id: agents.find(a => a.kind === "controller")!.id });
});

test.each(["prefix=", "flight_id=owl-1", "agent_id=owl-1"])("session listing rejects ?%s", async query => {
	const { srv, sessionsUrl } = await setup();
	const res = await fetch(`${sessionsUrl}?${query}`, { headers: { authorization: `Bearer ${srv.humanToken}` } });
	expect(res.status).toBe(400);
	expect(await res.json()).toMatchObject({ error: "bad_request" });
});

test("session filters and machine classifications distinguish two flights with the same display key", async () => {
	const { srv, client, tower, towerUrl, createFlight } = await setup();
	const old = await createFlight();
	const closed = await client.agents.registerSession(tower.id, { agent_id: old.pilot_agent_id, terminal: "t1" });
	await client.agents.deleteFlight(tower.id, old.id);
	const current = await createFlight();
	const earlier = await client.agents.registerSession(tower.id, { agent_id: current.pilot_agent_id, terminal: "t-prev", run_id: "run_0000000000000001" });
	const listed = await client.agents.registerSession(tower.id, { agent_id: current.pilot_agent_id, terminal: "t1", run_id: "run_0000000000000002" });
	expect(closed.key).toBe(listed.key);

	const checkerRes = await fetch(`${towerUrl}/agents`, {
		method: "POST",
		headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
		body: JSON.stringify({ kind: "checker", flight_id: current.id, terminal: "t-check" }),
	});
	expect(checkerRes.status).toBe(201);
	const checker = (await checkerRes.json()) as components["schemas"]["AgentRecord"];
	const checked = await client.agents.registerSession(tower.id, { agent_id: checker.id, terminal: "t-check" });

	const ids = async (query: Parameters<typeof client.agents.listSessions>[1]) =>
		(await client.agents.listSessions(tower.id, query)).map(s => s.id);
	expect(await ids({ flight_id: old.id })).toEqual([closed.id]);
	expect(await ids({ flight_id: old.id, include_ended: false })).toEqual([]);
	expect(await ids({ flight_id: current.id })).toEqual([earlier.id, listed.id, checked.id]);
	expect(await ids({ agent_id: current.pilot_agent_id })).toEqual([earlier.id, listed.id]);
	expect(await ids({ agent_id: current.pilot_agent_id, flight_id: old.id })).toEqual([]);

	const machine = async (flightId?: string) => (await client.machine.listSessions(tower.id, { flightId }))
		.sessions.map(s => [s.name, s.flight_id, s.kind, s.terminal]);
	expect(await machine(old.id)).toEqual([["owl-1", old.id, "closed", "t1"]]);
	expect(await machine(current.id)).toEqual([
		["owl-1", current.id, "listed", "t1"],
		["owl-1", current.id, "earlier", "t-prev"],
	]);
	expect(await machine()).toEqual([
		["owl-1", current.id, "listed", "t1"],
		["owl-1", current.id, "earlier", "t-prev"],
		["owl-1", old.id, "closed", "t1"],
	]);
});
