import { afterEach, describe, expect, test } from "bun:test";
import { createClient, DeliveryError } from "../index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, type RunningServer, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

async function setupAgents(srv: RunningServer) {
	const human = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
	const tower = await human.agents.createTower({ place_key: "/work/repo-t1", folder: "/tmp/t1" });
	const flight = await human.agents.upsertFlight(tower.id, "f1", {
		callsign: "f1",
		title: "Flight 1",
		charter: "work",
		repo: { key: "/work/repo-t1", label: "repo", main: "/tmp/t1" },
		terminal: "p1",
		launched: Date.now(),
		copy: { path: "/tmp/wt-f1", branch: "wt/f1", base: "main" },
	});
	const res = await fetch(`${srv.url}/api/v1/towers/${encodeURIComponent(tower.id)}/agents?kind=controller`, {
		headers: { authorization: `Bearer ${srv.humanToken}` },
	});
	if (!res.ok) throw new Error(`list controller agent failed: ${res.status}`);
	const { agents } = (await res.json()) as { agents: Array<{ id: string }> };
	const controllerAgentId = agents[0]!.id;
	const pilotAgentId = flight.pilot_agent_id;
	const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: tower.id, flight_id: null, terminal_key: `controller:${tower.id}` });
	const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: "f1", terminal_key: "p1" });
	return {
		towerId: tower.id,
		controllerAgentId,
		pilotAgentId,
		ctrlClient: createClient({ baseUrl: srv.url, tokenFile: ctrl.tokenFile }),
		pilotClient: createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile }),
	};
}

describe("deliveries client", () => {
	test("create, list, get, claim, ack, and withdraw work end to end against the real server", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const { towerId, controllerAgentId, pilotAgentId, ctrlClient, pilotClient } = await setupAgents(srv);

		// Create -> list -> get -> claim -> ack
		const created = await ctrlClient.deliveries.create({
			tower_id: towerId,
			recipient_agent_id: pilotAgentId,
			kind: "direct",
			sender_kind: "controller",
			sender_agent_id: controllerAgentId,
			payload: "hello pilot",
		});
		expect(created.delivery.state).toBe("pending");
		expect(created.delivery.payload).toBe("hello pilot");

		const pending = await pilotClient.deliveries.list(pilotAgentId, "pending");
		expect(pending.map(d => d.id)).toEqual([created.delivery.id]);

		const fetched = await ctrlClient.deliveries.get(created.delivery.id);
		expect(fetched.id).toBe(created.delivery.id);

		const claimed = await pilotClient.deliveries.claim(created.delivery.id);
		expect(claimed.state).toBe("claimed");

		const acked = await pilotClient.deliveries.ack(created.delivery.id, "idle_started");
		expect(acked.state).toBe("delivered");
		expect(acked.ack_mode).toBe("idle_started");

		// Create -> withdraw
		const second = await ctrlClient.deliveries.create({
			tower_id: towerId,
			recipient_agent_id: pilotAgentId,
			kind: "direct",
			sender_kind: "controller",
			sender_agent_id: controllerAgentId,
			payload: "cancel me",
		});
		// Confirm state filter excludes the already-delivered first row.
		const pendingAfterAck = await pilotClient.deliveries.list(pilotAgentId, "pending");
		expect(pendingAfterAck.map(d => d.id)).toEqual([second.delivery.id]);
		const withdrawn = await ctrlClient.deliveries.withdraw(second.delivery.id);
		expect(withdrawn.state).toBe("withdrawn");
	});

	test("create with wait=true resolves with the ack outcome once claimed and acked", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const { towerId, controllerAgentId, pilotAgentId, ctrlClient, pilotClient } = await setupAgents(srv);

		const waiting = ctrlClient.deliveries.create(
			{
				tower_id: towerId,
				recipient_agent_id: pilotAgentId,
				kind: "assignment",
				sender_kind: "controller",
				sender_agent_id: controllerAgentId,
				payload: "take ticket",
				ttl_ms: 3000,
			},
			{ wait: true },
		);

		let foundId: number | undefined;
		const deadline = Date.now() + 2000;
		while (Date.now() < deadline && foundId === undefined) {
			const rows = await pilotClient.deliveries.list(pilotAgentId, "pending");
			foundId = rows[0]?.id;
			if (foundId === undefined) await Bun.sleep(15);
		}
		expect(foundId).toBeDefined();
		await pilotClient.deliveries.claim(foundId!);
		await pilotClient.deliveries.ack(foundId!, "queued_aside");

		const res = await waiting;
		expect(res.outcome).toBe("queued_aside");
		expect(res.delivery.state).toBe("delivered");
	});

	test("server 404 and 409 errors map to DeliveryError with status and code", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const { towerId, controllerAgentId, pilotAgentId, ctrlClient, pilotClient } = await setupAgents(srv);

		await expect(ctrlClient.deliveries.get(99999)).rejects.toThrow(DeliveryError);
		await expect(ctrlClient.deliveries.get(99999)).rejects.toMatchObject({ status: 404, code: "not_found" });

		const created = await ctrlClient.deliveries.create({
			tower_id: towerId,
			recipient_agent_id: pilotAgentId,
			kind: "direct",
			sender_kind: "controller",
			sender_agent_id: controllerAgentId,
			payload: "once",
		});
		await pilotClient.deliveries.claim(created.delivery.id);
		await expect(pilotClient.deliveries.claim(created.delivery.id)).rejects.toMatchObject({ status: 409, code: "conflict" });
	});
});
