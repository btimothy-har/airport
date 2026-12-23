import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";

type AgentListResponse = components["schemas"]["AgentListResponse"];
type ControllerInboxResponse = components["schemas"]["ControllerInboxResponse"];
type CreateDeliveryResponse = components["schemas"]["CreateDeliveryResponse"];
type Delivery = components["schemas"]["Delivery"];
type DeliveryListResponse = components["schemas"]["DeliveryListResponse"];
type FlightRecord = components["schemas"]["FlightRecord"];
type SessionView = components["schemas"]["SessionView"];

const AGENT_ID_RE = /^ag_[0-9a-f]{16}$/;
const FLIGHT_ID_RE = /^fl_[0-9a-f]{16}$/;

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

async function setupTower(label: string) {
	const home = mkHome(label);
	const repo = path.join(home, "repo");
	fs.mkdirSync(repo, { recursive: true });
	const srv = await startServer(home);
	const created = await api<{ id: string }>(srv, srv.humanToken, "POST", "/api/v1/towers", {
		place_key: repo,
		folder: repo,
		label: "Repo",
		controller_terminal_key: "ctrl-term",
	});
	expect(created.status).toBe(201);
	const towerId = created.body.id;
	const agents = await api<AgentListResponse>(srv, srv.humanToken, "GET", `/api/v1/towers/${towerId}/agents?kind=controller`);
	expect(agents.status).toBe(200);
	const ctrlAgentId = agents.body.agents[0]!.id;
	expect(ctrlAgentId).toMatch(AGENT_ID_RE);
	const ctrlToken = (await mintTokenFile(srv, { role: "controller", tower_id: towerId, terminal_key: `controller:${towerId}` })).token;

	const putFlight = async (callsign: string, terminal: string): Promise<FlightRecord> => {
		const res = await api<FlightRecord>(srv, ctrlToken, "PUT", `/api/v1/towers/${towerId}/flights/${callsign}`, {
			callsign,
			title: `Work for ${callsign}`,
			charter: "Ship it",
			repo: { key: repo, label: "Repo", main: repo, folder: null },
			effort: "med",
			terminal,
			launched: Date.now(),
			copy: { kind: "full", path: path.join(home, `wt-${callsign}-${terminal}`), branch: `feat/${callsign}`, base: "main" },
		});
		expect(res.status).toBe(200);
		expect(res.body.id).toMatch(FLIGHT_ID_RE);
		expect(res.body.pilot_agent_id).toMatch(AGENT_ID_RE);
		expect(res.body.pilot_agent_id).not.toBe(callsign);
		expect(res.body.pilot_agent_id).not.toBe(terminal);
		return res.body;
	};

	const postDirect = (recipientAgentId: string, payload: string, extra?: Record<string, unknown>) =>
		api<CreateDeliveryResponse>(srv, ctrlToken, "POST", "/api/v1/deliveries", {
			tower_id: towerId,
			recipient_agent_id: recipientAgentId,
			kind: "direct",
			sender_kind: "controller",
			sender_agent_id: ctrlAgentId,
			payload,
			ttl_ms: 60_000,
			...extra,
		});

	return { home, srv, towerId, ctrlAgentId, ctrlToken, putFlight, postDirect };
}

describe("deliveries and messages bound to agent IDs", () => {
	test("delivery posted while an agent has no session is received by the session that agent starts next", async () => {
		const { srv, towerId, ctrlAgentId, putFlight, postDirect } = await setupTower("deliv-no-session");
		const flight = await putFlight("owl-1", "t1");
		const pilotToken = (
			await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: "owl-1", terminal_key: "t1" })
		).token;

		const posted = await postDirect(flight.pilot_agent_id, "start when ready");
		expect(posted.status).toBe(201);
		expect(posted.body.delivery.recipient_agent_id).toBe(flight.pilot_agent_id);
		expect(posted.body.delivery.sender_kind).toBe("controller");
		expect(posted.body.delivery.sender_agent_id).toBe(ctrlAgentId);
		expect(posted.body.delivery.sender).toBe("controller");

		const reg = await api<SessionView>(srv, pilotToken, "POST", `/api/v1/towers/${towerId}/sessions`, {
			key: `${towerId}/owl-1@t1`,
			terminal: "t1",
		});
		expect(reg.status).toBe(201);
		expect(reg.body.agent_id).toBe(flight.pilot_agent_id);

		const listed = await api<DeliveryListResponse>(
			srv,
			pilotToken,
			"GET",
			`/api/v1/deliveries?recipient_agent_id=${reg.body.agent_id}&state=pending`,
		);
		expect(listed.status).toBe(200);
		expect(listed.body.deliveries.map(d => d.id)).toEqual([posted.body.delivery.id]);

		const claimed = await api<Delivery>(srv, pilotToken, "POST", `/api/v1/deliveries/${posted.body.delivery.id}/claim`);
		expect(claimed.status).toBe(200);
		expect(claimed.body.state).toBe("claimed");

		const acked = await api<Delivery>(srv, pilotToken, "POST", `/api/v1/deliveries/${posted.body.delivery.id}/ack`, {
			mode: "idle_started",
		});
		expect(acked.status).toBe(200);
		expect(acked.body.state).toBe("delivered");
	});

	test("a closed flight whose callsign a new flight reuses receives nothing meant for the new flight", async () => {
		const { srv, towerId, ctrlToken, putFlight, postDirect } = await setupTower("deliv-reuse-callsign");
		const oldFlight = await putFlight("owl-1", "t1");
		const oldToken = (
			await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: "owl-1", terminal_key: "t1" })
		).token;

		expect((await api(srv, ctrlToken, "DELETE", `/api/v1/towers/${towerId}/flights/${oldFlight.id}`)).status).toBe(204);

		const newFlight = await putFlight("owl-1", "t2");
		expect(newFlight.id).not.toBe(oldFlight.id);
		expect(newFlight.pilot_agent_id).not.toBe(oldFlight.pilot_agent_id);
		const newToken = (
			await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: "owl-1", terminal_key: "t2" })
		).token;

		const posted = await postDirect(newFlight.pilot_agent_id, "for new owl-1 only");
		expect(posted.status).toBe(201);
		const deliveryId = posted.body.delivery.id;

		const oldAgentList = await api<DeliveryListResponse>(
			srv,
			ctrlToken,
			"GET",
			`/api/v1/deliveries?recipient_agent_id=${oldFlight.pilot_agent_id}&state=pending`,
		);
		expect(oldAgentList.status).toBe(200);
		expect(oldAgentList.body.deliveries).toEqual([]);

		expect(
			(await api(srv, oldToken, "GET", `/api/v1/deliveries?recipient_agent_id=${newFlight.pilot_agent_id}&state=pending`)).status,
		).toBe(403);
		expect((await api(srv, oldToken, "GET", `/api/v1/deliveries/${deliveryId}`)).status).toBe(403);
		expect((await api(srv, oldToken, "POST", `/api/v1/deliveries/${deliveryId}/claim`)).status).toBe(403);
		expect(
			(await api(srv, oldToken, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "controller", text: "impersonate" })).status,
		).toBe(403);

		const newAgentList = await api<DeliveryListResponse>(
			srv,
			newToken,
			"GET",
			`/api/v1/deliveries?recipient_agent_id=${newFlight.pilot_agent_id}&state=pending`,
		);
		expect(newAgentList.status).toBe(200);
		expect(newAgentList.body.deliveries.map(d => d.id)).toEqual([deliveryId]);
		expect((await api(srv, newToken, "POST", `/api/v1/deliveries/${deliveryId}/claim`)).status).toBe(200);
		expect((await api(srv, newToken, "POST", `/api/v1/deliveries/${deliveryId}/ack`, { mode: "idle_started" })).status).toBe(200);
	});

	test("controller long message (>2000 chars) is delivered whole and pilot-to-controller inbox carries agent IDs and display sender", async () => {
		const { srv, towerId, ctrlAgentId, ctrlToken, putFlight, postDirect } = await setupTower("deliv-long-and-inbox");
		const flight = await putFlight("owl-1", "t1");
		const pilotToken = (
			await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: "owl-1", terminal_key: "t1" })
		).token;

		const longText = "L".repeat(10_000);
		const posted = await postDirect(flight.pilot_agent_id, longText);
		expect(posted.status).toBe(201);
		const fetched = await api<Delivery>(srv, pilotToken, "GET", `/api/v1/deliveries/${posted.body.delivery.id}`);
		expect(fetched.status).toBe(200);
		expect(fetched.body.payload).toBe(longText);

		const toCtrl = await api(srv, pilotToken, "POST", `/api/v1/machine/towers/${towerId}/messages`, {
			to: "controller",
			text: "ready for review",
		});
		expect(toCtrl.status).toBe(200);
		const inbox = await api<ControllerInboxResponse>(srv, ctrlToken, "GET", `/api/v1/towers/${towerId}/inbox`);
		expect(inbox.status).toBe(200);
		expect(inbox.body.messages).toHaveLength(1);
		expect(inbox.body.messages[0]).toMatchObject({
			tower_id: towerId,
			sender_kind: "pilot",
			sender_agent_id: flight.pilot_agent_id,
			sender: "owl-1",
			recipient_agent_id: ctrlAgentId,
			text: "ready for review",
		});
	});

	test("unknown request fields (terminal_key, sender) and cross-tower recipient_agent_id are refused", async () => {
		const { srv, ctrlToken, putFlight, postDirect } = await setupTower("deliv-strict");
		const flight = await putFlight("owl-1", "t1");

		expect((await postDirect(flight.pilot_agent_id, "hi", { terminal_key: "t1" })).status).toBe(400);
		expect((await postDirect(flight.pilot_agent_id, "hi", { sender: "controller" })).status).toBe(400);
		expect((await api(srv, ctrlToken, "GET", "/api/v1/deliveries?terminal_key=t1")).status).toBe(400);
		expect(
			(await api(srv, ctrlToken, "GET", `/api/v1/deliveries?recipient_agent_id=${flight.pilot_agent_id}&terminal_key=t1`)).status,
		).toBe(400);

		const otherRepo = path.join(mkHome("deliv-other-repo"), "repo2");
		fs.mkdirSync(otherRepo, { recursive: true });
		const t2 = await api<{ id: string }>(srv, srv.humanToken, "POST", "/api/v1/towers", {
			place_key: otherRepo,
			folder: otherRepo,
			label: "Repo2",
		});
		expect(t2.status).toBe(201);
		const t2Agents = await api<AgentListResponse>(srv, srv.humanToken, "GET", `/api/v1/towers/${t2.body.id}/agents?kind=controller`);
		expect((await postDirect(t2Agents.body.agents[0]!.id, "cross tower")).status).toBe(404);
		expect(
			(
				await api(srv, srv.humanToken, "POST", "/api/v1/deliveries", {
					tower_id: "tw_0000000000000000",
					recipient_agent_id: flight.pilot_agent_id,
					kind: "workspace_send_now",
					sender_kind: "human",
					payload: { channel_id: 1, message_ids: [1] },
				})
			).status,
		).toBe(404);
	});

	test("assigning a ticket to a terminal with a token but no open flight returns 404 without recording or emitting ticket_assigned", async () => {
		const { home, srv, towerId, ctrlToken, putFlight } = await setupTower("deliv-assign-404");
		const repo = path.join(home, "repo");
		await putFlight("owl-1", "t1");
		const owlTok = (await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: "owl-1", terminal_key: "t1" })).token;
		await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: "ghost-1", terminal_key: "term-no-flight" });
		const created = await api<{ id: number }>(srv, srv.humanToken, "POST", "/api/v1/tickets", {
			place_key: repo,
			place_label: "Repo",
			title: "Assign check",
			body: "body",
		});
		expect(created.status).toBe(201);
		expect((await api(srv, ctrlToken, "POST", `/api/v1/tickets/${created.body.id}/updates`, { state: "ready", text: "go" })).status).toBe(201);

		const ac = new AbortController();
		const sseRes = await fetch(`${srv.url}/api/v1/events?tower_id=${towerId}&scope=ticket_assigned,message_created`, {
			headers: { authorization: `Bearer ${ctrlToken}` },
			signal: ac.signal,
		});
		expect(sseRes.status).toBe(200);
		const reader = sseRes.body!.getReader();
		const dec = new TextDecoder();
		let chunks = "";
		const readUntilSentinel = (async () => {
			while (!chunks.includes("event: message_created")) {
				const { value, done } = await reader.read();
				if (done) break;
				chunks += dec.decode(value, { stream: true });
			}
			ac.abort();
		})();

		const assignRes = await api(srv, ctrlToken, "PUT", `/api/v1/tickets/${created.body.id}/assignment`, {
			terminal_key: "term-no-flight",
		});
		expect(assignRes.status).toBe(404);
		// Sentinel event flushes the SSE stream deterministically with no fixed sleep.
		expect((await api(srv, owlTok, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "controller", text: "sentinel" })).status).toBe(200);
		await readUntilSentinel;

		const ticketAfter = await api<{ ticket: { assigned_to: string | null } }>(srv, ctrlToken, "GET", `/api/v1/tickets/${created.body.id}`);
		expect(ticketAfter.body.ticket.assigned_to).toBeNull();
		expect(chunks).not.toContain("event: ticket_assigned");
	});
});
