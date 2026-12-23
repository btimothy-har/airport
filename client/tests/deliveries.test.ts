import { afterEach, describe, expect, test } from "bun:test";
import { type AirportClient, createClient, DeliveryError } from "../index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

async function seedTowerAndFlight(admin: AirportClient) {
	const tower = await admin.agents.createTower({ place_key: "/work/t1", folder: "/work/t1" });
	const flight = await admin.agents.upsertFlight(tower.id, "f1", {
		callsign: "f1",
		title: "f1",
		charter: "work",
		repo: { key: "/work/t1", label: "t1", main: "/work/t1", folder: null },
		effort: "med",
		terminal: "p1",
		launched: Date.now(),
		copy: { kind: "full", path: "/work/wt-f1", branch: "wt/f1", base: "main" },
	});
	return { towerId: tower.id, flightId: flight.id };
}

describe("deliveries client", () => {
	test("create, list, get, claim, ack, and withdraw work end to end against the real server", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const { towerId, flightId } = await seedTowerAndFlight(createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile }));
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: towerId, flight_id: null });
		const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: flightId });

		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ctrl.tokenFile });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });

		// Create -> list -> get -> claim -> ack
		const created = await ctrlClient.deliveries.create({
			tower_id: towerId,
			terminal_key: "p1",
			kind: "direct",
			sender: "controller",
			payload: "hello pilot",
		});
		expect(created.delivery.state).toBe("pending");
		expect(created.delivery.payload).toBe("hello pilot");

		const pending = await pilotClient.deliveries.list("p1", "pending");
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
			terminal_key: "p1",
			kind: "direct",
			sender: "controller",
			payload: "cancel me",
		});
		// Confirm state filter excludes the already-delivered first row.
		const pendingAfterAck = await pilotClient.deliveries.list("p1", "pending");
		expect(pendingAfterAck.map(d => d.id)).toEqual([second.delivery.id]);
		const withdrawn = await ctrlClient.deliveries.withdraw(second.delivery.id);
		expect(withdrawn.state).toBe("withdrawn");
	});

	test("create with wait=true resolves with the ack outcome once claimed and acked", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const { towerId, flightId } = await seedTowerAndFlight(createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile }));
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: towerId, flight_id: null });
		const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: flightId });

		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ctrl.tokenFile });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });

		const waiting = ctrlClient.deliveries.create(
			{
				tower_id: towerId,
				terminal_key: "p1",
				kind: "assignment",
				sender: "controller",
				payload: "take ticket",
				ttl_ms: 3000,
			},
			{ wait: true },
		);

		let foundId: number | undefined;
		const deadline = Date.now() + 2000;
		while (Date.now() < deadline && foundId === undefined) {
			const rows = await pilotClient.deliveries.list("p1", "pending");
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
		const { towerId, flightId } = await seedTowerAndFlight(createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile }));
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: towerId, flight_id: null });
		const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: flightId });

		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ctrl.tokenFile });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });

		await expect(ctrlClient.deliveries.get(99999)).rejects.toThrow(DeliveryError);
		await expect(ctrlClient.deliveries.get(99999)).rejects.toMatchObject({ status: 404, code: "not_found" });

		const created = await ctrlClient.deliveries.create({
			tower_id: towerId,
			terminal_key: "p1",
			kind: "direct",
			sender: "controller",
			payload: "once",
		});
		await pilotClient.deliveries.claim(created.delivery.id);
		await expect(pilotClient.deliveries.claim(created.delivery.id)).rejects.toMatchObject({ status: 409, code: "conflict" });
	});
});
