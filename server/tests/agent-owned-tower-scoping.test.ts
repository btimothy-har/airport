import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";

type AgentListResponse = components["schemas"]["AgentListResponse"];
type CompactionCheckpoint = components["schemas"]["CompactionCheckpoint"];
type CompactionCheckpointListResponse = components["schemas"]["CompactionCheckpointListResponse"];
type ControllerInboxResponse = components["schemas"]["ControllerInboxResponse"];
type CreateDeliveryResponse = components["schemas"]["CreateDeliveryResponse"];
type DeliveryListResponse = components["schemas"]["DeliveryListResponse"];
type FlightRecord = components["schemas"]["FlightRecord"];

afterEach(cleanupTestServers);

async function api<T>(srv: RunningServer, token: string, method: string, urlPath: string, body?: unknown) {
	const res = await fetch(`${srv.url}${urlPath}`, {
		method,
		headers: {
			authorization: `Bearer ${token}`,
			...(body !== undefined ? { "content-type": "application/json" } : {}),
		},
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});
	const text = await res.text();
	return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

async function createTowerWithPilot(srv: RunningServer, home: string, name: string, callsign: string, terminal: string) {
	const repo = path.join(home, name);
	fs.mkdirSync(repo, { recursive: true });
	const created = await api<{ id: string }>(srv, srv.humanToken, "POST", "/api/v1/towers", {
		place_key: repo,
		folder: repo,
		label: name,
	});
	expect(created.status).toBe(201);
	const towerId = created.body.id;
	const agents = await api<AgentListResponse>(srv, srv.humanToken, "GET", `/api/v1/towers/${towerId}/agents?kind=controller`);
	const ctrlAgentId = agents.body.agents[0]!.id;
	const ctrlToken = (await mintTokenFile(srv, { role: "controller", tower_id: towerId })).token;
	const flight = await api<FlightRecord>(srv, ctrlToken, "PUT", `/api/v1/towers/${towerId}/flights/${callsign}`, {
		callsign,
		title: `Work in ${name}`,
		charter: "Scope check",
		repo: { key: repo, label: name, main: repo, folder: null },
		effort: "med",
		terminal,
		launched: Date.now(),
		copy: { kind: "full", path: path.join(home, `wt-${name}-${callsign}`), branch: `feat/${name}`, base: "main" },
	});
	expect(flight.status).toBe(200);
	const pilotToken = (
		await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: flight.body.id })
	).token;
	expect(
		(await api(srv, ctrlToken, "POST", `/api/v1/towers/${towerId}/sessions`, {
			key: `controller:${towerId}`,
			terminal: `ctrl-${name}`,
		})).status,
	).toBe(201);
	expect(
		(await api(srv, pilotToken, "POST", `/api/v1/towers/${towerId}/sessions`, {
			key: `${towerId}/${callsign}@${terminal}`,
			terminal,
		})).status,
	).toBe(201);
	return { towerId, ctrlAgentId, ctrlToken, flight: flight.body, pilotToken };
}

describe("tower derivation through agent for messages, deliveries, and checkpoints", () => {
	test("isolates messages, inbox cursor clamping, deliveries, and checkpoint sequences across two towers", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const a = await createTowerWithPilot(srv, home, "repo-a", "owl-1", "t1");
		const b = await createTowerWithPilot(srv, home, "repo-b", "owl-1", "t2");

		// 1. Messages & inbox unread counts / cursor clamp stay isolated per tower.
		expect((await api(srv, a.pilotToken, "POST", `/api/v1/machine/towers/${a.towerId}/messages`, { to: "controller", text: "from A" })).status).toBe(200);
		expect((await api(srv, b.pilotToken, "POST", `/api/v1/machine/towers/${b.towerId}/messages`, { to: "controller", text: "from B" })).status).toBe(200);

		const inboxA = await api<ControllerInboxResponse>(srv, a.ctrlToken, "GET", `/api/v1/towers/${a.towerId}/inbox`);
		const inboxB = await api<ControllerInboxResponse>(srv, b.ctrlToken, "GET", `/api/v1/towers/${b.towerId}/inbox`);
		expect(inboxA.body.counts.messages).toBe(1);
		expect(inboxA.body.messages.map(m => ({ tower: m.tower_id, text: m.text }))).toEqual([{ tower: a.towerId, text: "from A" }]);
		expect(inboxB.body.counts.messages).toBe(1);
		expect(inboxB.body.messages.map(m => ({ tower: m.tower_id, text: m.text }))).toEqual([{ tower: b.towerId, text: "from B" }]);

		// Clamping tower A's message_cursor uses tower A's max id (not tower B's higher id).
		const msgAId = inboxA.body.messages[0]!.id;
		const msgBId = inboxB.body.messages[0]!.id;
		expect(msgBId).toBeGreaterThan(msgAId);
		expect((await api(srv, a.ctrlToken, "POST", `/api/v1/towers/${a.towerId}/inbox/read`, { message_cursor: 99_999 })).status).toBe(200);
		const stateA = await api<{ message_cursor: number }>(srv, a.ctrlToken, "GET", `/api/v1/towers/${a.towerId}/controller`);
		expect(stateA.body.message_cursor).toBe(msgAId);

		// 2. Deliveries derive tower_id from recipient agent and never cross towers.
		const delA = await api<CreateDeliveryResponse>(srv, a.ctrlToken, "POST", "/api/v1/deliveries", {
			tower_id: a.towerId,
			recipient_agent_id: a.flight.pilot_agent_id,
			kind: "direct",
			sender_kind: "controller",
			sender_agent_id: a.ctrlAgentId,
			payload: "for A",
			ttl_ms: 60_000,
		});
		const delB = await api<CreateDeliveryResponse>(srv, b.ctrlToken, "POST", "/api/v1/deliveries", {
			tower_id: b.towerId,
			recipient_agent_id: b.flight.pilot_agent_id,
			kind: "direct",
			sender_kind: "controller",
			sender_agent_id: b.ctrlAgentId,
			payload: "for B",
			ttl_ms: 60_000,
		});
		expect(delA.status).toBe(201);
		expect(delB.status).toBe(201);
		expect(delA.body.delivery.tower_id).toBe(a.towerId);
		expect(delB.body.delivery.tower_id).toBe(b.towerId);

		const listA = await api<DeliveryListResponse>(
			srv,
			a.pilotToken,
			"GET",
			`/api/v1/deliveries?recipient_agent_id=${a.flight.pilot_agent_id}&state=pending`,
		);
		expect(listA.status).toBe(200);
		expect(listA.body.deliveries.map(d => ({ id: d.id, tower: d.tower_id }))).toEqual([{ id: delA.body.delivery.id, tower: a.towerId }]);
		const wrongTower = await api<DeliveryListResponse>(
			srv,
			b.ctrlToken,
			"GET",
			`/api/v1/deliveries?recipient_agent_id=${a.flight.pilot_agent_id}&state=pending`,
		);
		expect(wrongTower.status).toBe(200);
		expect(wrongTower.body.deliveries).toEqual([]);
		expect((await api(srv, b.pilotToken, "POST", `/api/v1/deliveries/${delA.body.delivery.id}/claim`)).status).toBe(403);
		const postCp = (towerId: string, token: string, sessionKey: string, entry: string, summary: string) =>
			api<CompactionCheckpoint>(srv, token, "POST", `/api/v1/towers/${towerId}/checkpoints`, {
				session_key: sessionKey,
				compaction_entry_id: entry,
				reason: "threshold",
				tokens_before: 1000,
				tokens_after: 400,
				summary,
			});
		const cpA1 = await postCp(a.towerId, a.ctrlToken, `controller:${a.towerId}`, "ea1", "Summary A1");
		const cpB1 = await postCp(b.towerId, b.ctrlToken, `controller:${b.towerId}`, "eb1", "Summary B1");
		const cpA2 = await postCp(a.towerId, a.pilotToken, `${a.towerId}/owl-1@t1`, "ea2", "Summary A2");
		expect(cpA1.status).toBe(201);
		expect(cpB1.status).toBe(201);
		expect(cpA2.status).toBe(201);
		expect(cpA1.body.seq).toBe(1);
		expect(cpB1.body.seq).toBe(1);
		expect(cpA2.body.seq).toBe(2);

		const listCpA = await api<CompactionCheckpointListResponse>(srv, a.ctrlToken, "GET", `/api/v1/towers/${a.towerId}/checkpoints`);
		const listCpB = await api<CompactionCheckpointListResponse>(srv, b.ctrlToken, "GET", `/api/v1/towers/${b.towerId}/checkpoints`);
		expect(listCpA.body.checkpoints.map(c => ({ seq: c.seq, tower: c.tower_id }))).toEqual([
			{ seq: 1, tower: a.towerId },
			{ seq: 2, tower: a.towerId },
		]);
		expect(listCpB.body.checkpoints.map(c => ({ seq: c.seq, tower: c.tower_id }))).toEqual([
			{ seq: 1, tower: b.towerId },
		]);
		const getCpB1 = await api<CompactionCheckpoint>(srv, b.ctrlToken, "GET", `/api/v1/towers/${b.towerId}/checkpoints/1`);
		expect(getCpB1.status).toBe(200);
		expect(getCpB1.body.summary).toBe("Summary B1");
		expect(getCpB1.body.tower_id).toBe(b.towerId);
		expect((await api(srv, b.ctrlToken, "GET", `/api/v1/towers/${b.towerId}/checkpoints/2`)).status).toBe(404);

		// Concurrent checkpoint creates on the same tower get distinct, contiguous sequence numbers.
		const [par1, par2] = await Promise.all([
			postCp(a.towerId, a.ctrlToken, `controller:${a.towerId}`, "ea3", "Parallel 1"),
			postCp(a.towerId, a.pilotToken, `${a.towerId}/owl-1@t1`, "ea4", "Parallel 2"),
		]);
		expect(par1.status).toBe(201);
		expect(par2.status).toBe(201);
		expect([par1.body.seq, par2.body.seq].sort((x, y) => x - y)).toEqual([3, 4]);
	});
});
