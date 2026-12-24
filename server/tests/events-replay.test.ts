import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import {
	type FlightEventData,
	type FlightRecord,
	type MintTokenResponse,
	type ServerEvent,
	type SessionPresenceEventData,
	type SessionView,
	type Tower,
	cleanupEventsTest,
	createTower,
	mkHome,
	openSse,
	putFlight,
	registerSession,
	startServer,
} from "./events-fixture.ts";

afterEach(cleanupEventsTest);

describe("events lifecycle replay parity", () => {
	test("replayed lifecycle events match the full live stream across tower, flight, session, ticket, delivery, and plan", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const scope = "tower_created,flight_updated,session_presence_updated,ticket_created,delivery_created,plan_updated";
		const liveSse = await openSse(`${first.url}/api/v1/events?scope=${scope}`, first.auth);
		const live: ServerEvent[] = [];
		let tower: Tower;
		let flight: FlightRecord;
		let session: SessionView;
		try {
			tower = await createTower(first.url, first.auth, "lifecycle");
			live.push((await liveSse.nextEvent()).data!);
			flight = await putFlight(first.url, first.auth, tower.id, "merlin-4", "t4x1");
			live.push((await liveSse.nextEvent()).data!);
			session = await registerSession(first.url, first.auth, tower.id, { key: `${tower.id}/merlin-4@t4x1`, terminal: "t4x1" });
			live.push((await liveSse.nextEvent()).data!);
			const filed = await fetch(`${first.url}/api/v1/tickets`, {
				method: "POST",
				headers: { ...first.auth, "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/work/no-tower-place", place_label: "standalone", title: "Track lifecycle", body: "Replay check" }),
			});
			expect(filed.status).toBe(201);
			live.push((await liveSse.nextEvent()).data!);
			const mint = async (body: Record<string, unknown>) => {
				const res = await fetch(`${first.url}/api/v1/tokens`, {
					method: "POST",
					headers: { ...first.auth, "content-type": "application/json" },
					body: JSON.stringify(body),
				});
				expect(res.status).toBe(201);
				const minted = (await res.json()) as MintTokenResponse;
				return { authorization: `Bearer ${fs.readFileSync(minted.token_file, "utf8").trim()}` };
			};
			const ctrlAuth = await mint({ role: "controller", tower_id: tower.id });
			const pilotAuth = await mint({ role: "pilot", tower_id: tower.id, flight_id: flight.id });
			const ctrlAgentsRes = await fetch(`${first.url}/api/v1/towers/${encodeURIComponent(tower.id)}/agents?kind=controller`, {
				headers: first.auth,
			});
			expect(ctrlAgentsRes.status).toBe(200);
			const ctrlAgentId = ((await ctrlAgentsRes.json()) as { agents: Array<{ id: string }> }).agents[0]!.id;
			const delivery = await fetch(`${first.url}/api/v1/deliveries`, {
				method: "POST",
				headers: { ...ctrlAuth, "content-type": "application/json" },
				body: JSON.stringify({
					tower_id: tower.id,
					recipient_agent_id: flight.pilot_agent_id,
					kind: "direct",
					sender_kind: "controller",
					sender_agent_id: ctrlAgentId,
					payload: { text: "ping" },
				}),
			});
			expect(delivery.status).toBe(201);
			live.push((await liveSse.nextEvent()).data!);
			const plan = await fetch(`${first.url}/api/v1/plans/flight`, {
				method: "POST",
				headers: { ...pilotAuth, "content-type": "application/json" },
				body: JSON.stringify({
					flight_id: flight.id,
					base: "main",
					objectives: ["Replay plan"],
					tickets: [],
					steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
				}),
			});
			expect(plan.status).toBe(201);
			live.push((await liveSse.nextEvent()).data!);
			const del = await fetch(`${first.url}/api/v1/towers/${tower.id}/flights/${flight.id}`, { method: "DELETE", headers: first.auth });
			expect(del.status).toBe(204);
			for (let i = 0; i < 3; i++) live.push((await liveSse.nextEvent()).data!);
		} finally {
			liveSse.close();
		}

		first.proc.kill("SIGKILL");
		await first.proc.exited;

		const second = await startServer(home);
		const replay = await openSse(`${second.url}/api/v1/events?scope=${scope}`, { ...second.auth, "Last-Event-ID": "0" });
		try {
			const replayed: ServerEvent[] = [];
			for (let i = 0; i < live.length; i++) replayed.push((await replay.nextEvent()).data!);
			expect(replayed).toEqual(live);
			expect(replayed.map(e => e.type)).toEqual([
				"tower_created",
				"flight_updated",
				"session_presence_updated",
				"ticket_created",
				"delivery_created",
				"plan_updated",
				"session_presence_updated",
				"plan_updated",
				"flight_updated",
			]);
			expect(replayed.map(e => e.tower_id)).toEqual([tower.id, tower.id, tower.id, null, tower.id, tower.id, tower.id, tower.id, tower.id]);
			expect(replayed[1]!.data).toMatchObject({ tower_id: tower.id, flight_id: flight.id });
			expect(replayed[6]!.data as SessionPresenceEventData).toMatchObject({
				tower_id: tower.id,
				agent_id: flight.pilot_agent_id,
				session_id: session.id,
				flight_id: flight.id,
				callsign: "merlin-4",
				presence: "ended",
				ended_reason: "closed",
			});
			expect(replayed[8]!.data as FlightEventData).toMatchObject({ flight_id: flight.id, callsign: "merlin-4", removed: true });
		} finally {
			replay.close();
		}
	});
});
