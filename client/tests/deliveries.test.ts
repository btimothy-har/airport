import { afterEach, describe, expect, test } from "bun:test";
import { createClient, DeliveryError } from "../index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("deliveries client", () => {
	test("create, list, get, claim, ack, and withdraw work end to end against the real server", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: "t1", flight_id: null, terminal_key: "controller:t1" });
		const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "t1/f1@p1" });

		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ctrl.tokenFile });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });

		// Create -> list -> get -> claim -> ack
		const created = await ctrlClient.deliveries.create({
			tower_id: "t1",
			terminal_key: "t1/f1@p1",
			kind: "direct",
			sender: "controller",
			payload: "hello pilot",
		});
		expect(created.delivery.state).toBe("pending");
		expect(created.delivery.payload).toBe("hello pilot");

		const pending = await pilotClient.deliveries.list("t1/f1@p1", "pending");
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
			tower_id: "t1",
			terminal_key: "t1/f1@p1",
			kind: "direct",
			sender: "controller",
			payload: "cancel me",
		});
		// Confirm state filter excludes the already-delivered first row.
		const pendingAfterAck = await pilotClient.deliveries.list("t1/f1@p1", "pending");
		expect(pendingAfterAck.map(d => d.id)).toEqual([second.delivery.id]);
		const withdrawn = await ctrlClient.deliveries.withdraw(second.delivery.id);
		expect(withdrawn.state).toBe("withdrawn");
	});

	test("create with wait=true resolves with the ack outcome once claimed and acked", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: "t1", flight_id: null, terminal_key: "controller:t1" });
		const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "t1/f1@p1" });

		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ctrl.tokenFile });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });

		const waiting = ctrlClient.deliveries.create(
			{
				tower_id: "t1",
				terminal_key: "t1/f1@p1",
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
			const rows = await pilotClient.deliveries.list("t1/f1@p1", "pending");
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
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: "t1", flight_id: null, terminal_key: "controller:t1" });
		const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "t1/f1@p1" });

		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ctrl.tokenFile });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });

		await expect(ctrlClient.deliveries.get(99999)).rejects.toThrow(DeliveryError);
		await expect(ctrlClient.deliveries.get(99999)).rejects.toMatchObject({ status: 404, code: "not_found" });

		const created = await ctrlClient.deliveries.create({
			tower_id: "t1",
			terminal_key: "t1/f1@p1",
			kind: "direct",
			sender: "controller",
			payload: "once",
		});
		await pilotClient.deliveries.claim(created.delivery.id);
		await expect(pilotClient.deliveries.claim(created.delivery.id)).rejects.toMatchObject({ status: 409, code: "conflict" });
	});
});
