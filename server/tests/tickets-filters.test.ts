import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mkHome, startServer } from "../../testing/server.ts";
import { api, bearer, mintToken, mkFlight, mkTicket, mkTower, postUpdate } from "./tickets-fixture.ts";

type TicketListResponse = components["schemas"]["TicketListResponse"];
type TicketPlaceListResponse = components["schemas"]["TicketPlaceListResponse"];

afterEach(cleanupTestServers);

describe("ticket holder and filed_by filters by flight and agent id", () => {
	test("holder filter matches FlightId, pilot and controller AgentId, human, and empty", async () => {
		const s = await startServer(mkHome());
		const t1 = await mkTower(s.url, s.humanToken, "/work/app");
		const ctrl = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t1, terminal_key: "ctrl1" });
		const f1 = await mkFlight(s.url, ctrl, t1, "heron-7", "term-h7", "/work/app");
		const pilot1 = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: t1, flight_id: "heron-7", terminal_key: "term-h7" });

		const agents = await api<{ agents: Array<{ id: string; kind: string; flight_id: string | null }> }>(s.url, `/api/v1/towers/${t1}/agents`, "GET", bearer(ctrl));
		const f1AgentId = agents.body.agents.find(a => a.kind === "pilot" && a.flight_id === f1.id)!.id;
		const ctrlAgentId = agents.body.agents.find(a => a.kind === "controller")!.id;

		const tkPilot = await mkTicket(s.url, ctrl, { place_key: "/work/app", title: "Pilot held" });
		await postUpdate(s.url, ctrl, tkPilot.id, { state: "ready", text: "go" });
		await postUpdate(s.url, pilot1, tkPilot.id, { state: "claimed", text: "work" });

		const tkCtrl = await mkTicket(s.url, ctrl, { place_key: "/work/app", title: "Ctrl held" });
		await postUpdate(s.url, ctrl, tkCtrl.id, { state: "ready", text: "go" });
		await postUpdate(s.url, ctrl, tkCtrl.id, { state: "claimed", text: "work" });

		const tkHuman = await mkTicket(s.url, s.humanToken, { place_key: "/work/app", title: "Human held" });
		await postUpdate(s.url, s.humanToken, tkHuman.id, { state: "ready", text: "go" });
		await postUpdate(s.url, s.humanToken, tkHuman.id, { state: "claimed", text: "work" });

		for (const [query, expected] of [
			[f1.id, [tkPilot.id]],
			[f1AgentId, [tkPilot.id]],
			[ctrlAgentId, [tkCtrl.id]],
			["human", [tkHuman.id]],
			["", [tkPilot.id, tkCtrl.id, tkHuman.id]],
		] as const) {
			const res = await api<TicketListResponse>(s.url, `/api/v1/tickets?holder=${encodeURIComponent(query)}`, "GET", bearer(s.humanToken));
			expect(res.status).toBe(200);
			expect(res.body.tickets.map(r => r.ticket.id)).toEqual([...expected]);
		}
	});

	test("filed_by=<flight id> separates a closed flight from an open flight reusing its callsign across places", async () => {
		const s = await startServer(mkHome());
		const t1 = await mkTower(s.url, s.humanToken, "/work/app-a");
		const ctrl1 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t1, terminal_key: "ctrl1" });
		const first = await mkFlight(s.url, ctrl1, t1, "falcon-1", "term-a", "/work/app-a");
		const pilotFirst = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: t1, flight_id: "falcon-1", terminal_key: "term-a" });
		await mkTicket(s.url, pilotFirst, { place_key: "/work/app-a", title: "Filed by first" });
		expect((await api(s.url, `/api/v1/towers/${t1}/flights/${first.id}`, "DELETE", bearer(ctrl1))).status).toBe(204);

		// Same tower, same callsign and terminal, filed nothing: must not inherit first's place.
		const sameTowerReused = await mkFlight(s.url, ctrl1, t1, "falcon-1", "term-a", "/work/app-a");

		// Second tower in another place reusing the same callsign and terminal files in /work/app-b.
		const t2 = await mkTower(s.url, s.humanToken, "/work/app-b");
		const ctrl2 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t2, terminal_key: "ctrl2" });
		const second = await mkFlight(s.url, ctrl2, t2, "falcon-1", "term-a", "/work/app-b");
		const pilotSecond = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: t2, flight_id: "falcon-1", terminal_key: "term-a" });
		await mkTicket(s.url, pilotSecond, { place_key: "/work/app-b", title: "Filed by second" });

		const byFirst = await api<TicketPlaceListResponse>(s.url, `/api/v1/tickets/places?filed_by=${encodeURIComponent(first.id)}`, "GET", bearer(s.humanToken));
		expect(byFirst.status).toBe(200);
		expect(byFirst.body.places).toEqual([{ key: "/work/app-a", label: "app-a" }]);

		const bySameTowerReused = await api<TicketPlaceListResponse>(s.url, `/api/v1/tickets/places?filed_by=${encodeURIComponent(sameTowerReused.id)}`, "GET", bearer(s.humanToken));
		expect(bySameTowerReused.status).toBe(200);
		expect(bySameTowerReused.body.places).toEqual([]);

		const bySecond = await api<TicketPlaceListResponse>(s.url, `/api/v1/tickets/places?filed_by=${encodeURIComponent(second.id)}`, "GET", bearer(s.humanToken));
		expect(bySecond.status).toBe(200);
		expect(bySecond.body.places).toEqual([{ key: "/work/app-b", label: "app-b" }]);
	});
});
