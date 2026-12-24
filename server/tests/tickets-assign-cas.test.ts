import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { api, bearer, createTicketHarness, flightId, mkTicket, postUpdate } from "./tickets-fixture.ts";

type AssignTicketResponse = components["schemas"]["AssignTicketResponse"];

const harness = createTicketHarness("airport-assign-cas-");
const { setupWorld, cleanup } = harness;
afterEach(cleanup);

describe("ID-based seen-holder CAS on ticket assignment", () => {
	test("evaluates seen-holder fields against stored holder kind and IDs across flight, controller, and human holders", async () => {
		const w = await setupWorld();
		const f1Id = await flightId(w.url, w.ctrl1, w.t1, "f1");
		const f2Id = await flightId(w.url, w.ctrl1, w.t1, "f2");

		// Set up one ticket per stored holder kind: flight (f1), controller (ctrl1), and human.
		const tFlight = await mkTicket(w.url, w.ctrl1, { title: "Flight held" });
		await postUpdate(w.url, w.ctrl1, tFlight.id, { state: "ready", text: "ready" });
		const fClaim = await postUpdate(w.url, w.pilot1a, tFlight.id, { state: "claimed", text: "mine" });
		const f1AgentId = fClaim.body.ticket.holding_agent_id!;
		expect(fClaim.body.ticket.holder_kind).toBe("flight");
		expect(fClaim.body.ticket.holding_flight_id).toBe(f1Id);
		expect(f1AgentId).toMatch(/^ag_[0-9a-f]{16}$/);

		const tCtrl = await mkTicket(w.url, w.ctrl1, { title: "Controller held" });
		await postUpdate(w.url, w.ctrl1, tCtrl.id, { state: "ready", text: "ready" });
		const cClaim = await postUpdate(w.url, w.ctrl1, tCtrl.id, { state: "claimed", text: "self" });
		const ctrlAgentId = cClaim.body.ticket.holding_agent_id!;
		expect(cClaim.body.ticket.holder_kind).toBe("controller");
		expect(cClaim.body.ticket.holding_flight_id ?? null).toBeNull();
		expect(ctrlAgentId).toMatch(/^ag_[0-9a-f]{16}$/);

		const tHuman = await mkTicket(w.url, w.ctrl1, { title: "Human held" });
		await postUpdate(w.url, w.ctrl1, tHuman.id, { state: "ready", text: "ready" });
		const hClaim = await postUpdate(w.url, w.humanToken, tHuman.id, { state: "claimed", text: "human" });
		expect(hClaim.body.ticket.holder_kind).toBe("human");
		expect(hClaim.body.ticket.holding_flight_id ?? null).toBeNull();
		expect(hClaim.body.ticket.holding_agent_id ?? null).toBeNull();

		// Flight f1 restarted in another terminal still holds tFlight under the same flight id.
		const tRestart = await mkTicket(w.url, w.ctrl1, { title: "Restarted flight held" });
		await postUpdate(w.url, w.ctrl1, tRestart.id, { state: "ready", text: "ready" });
		await postUpdate(w.url, w.pilot1a, tRestart.id, { state: "claimed", text: "claimed in term1" });
		expect(
			(await api(w.url, `/api/v1/towers/${w.t1}/sessions`, "POST", bearer(w.humanToken), {
				agent_id: f1AgentId,
				terminal: "term2",
			})).status,
		).toBe(201);

		type Row = [label: string, ticketId: number, targetFlightId: string, seen: Record<string, unknown>, expected: 400 | boolean];
		const rows: Row[] = [
			["removed seen_holder field refused with 400", tFlight.id, f2Id, { seen_holder: `${w.t1}/f1@term1` }, 400],
			["malformed seen_holding_flight_id", tFlight.id, f2Id, { seen_holding_flight_id: "not-a-flight-id" }, 400],
			["malformed seen_holding_agent_id", tFlight.id, f2Id, { seen_holding_agent_id: "not-an-agent-id" }, 400],
			["flight holder: wrong kind with right flight id", tFlight.id, f2Id, { seen_holder_kind: "controller", seen_holding_flight_id: f1Id }, false],
			["flight holder: right flight id with wrong agent id", tFlight.id, f2Id, { seen_holding_flight_id: f1Id, seen_holding_agent_id: ctrlAgentId }, false],
			["flight holder: right flight id", tFlight.id, f2Id, { seen_holding_flight_id: f1Id }, true],
			["flight holder restarted in another terminal", tRestart.id, f2Id, { seen_holding_flight_id: f1Id }, true],
			["controller holder: missing agent id", tCtrl.id, f1Id, { seen_holder_kind: "controller" }, false],
			["controller holder: controller kind with flight id", tCtrl.id, f1Id, { seen_holder_kind: "controller", seen_holding_flight_id: f1Id, seen_holding_agent_id: ctrlAgentId }, false],
			["controller holder: matching kind and agent id", tCtrl.id, f1Id, { seen_holder_kind: "controller", seen_holding_agent_id: ctrlAgentId }, true],
			["human holder: omitted seen fields", tHuman.id, f1Id, {}, false],
			["human holder: human kind with flight id", tHuman.id, f1Id, { seen_holder_kind: "human", seen_holding_flight_id: f1Id }, false],
			["human holder: human kind with agent id", tHuman.id, f1Id, { seen_holder_kind: "human", seen_holding_agent_id: ctrlAgentId }, false],
			["human holder: matching human kind", tHuman.id, f1Id, { seen_holder_kind: "human" }, true],
		];

		for (const [label, ticketId, targetFlightId, seen, expected] of rows) {
			const res = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${ticketId}/assignment`, "PUT", bearer(w.ctrl1), {
				flight_id: targetFlightId,
				...seen,
			});
			if (expected === 400) {
				expect(res.status, label).toBe(400);
			} else {
				expect(res.status, label).toBe(200);
				expect(res.body.recorded, label).toBe(expected);
			}
		}
	});
});
