import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { api, bearer, createTicketHarness, flightId, mkTicket, postUpdate } from "./tickets-fixture.ts";

type AssignTicketResponse = components["schemas"]["AssignTicketResponse"];

const harness = createTicketHarness("airport-assign-cas-");
const { setupWorld, cleanup } = harness;
afterEach(cleanup);

describe("ID-based seen-holder CAS on ticket assignment", () => {
	test("checks flight, controller, and human holders by kind and IDs, and rejects malformed IDs and legacy seen_holder", async () => {
		const w = await setupWorld();
		const f1Id = await flightId(w.url, w.ctrl1, w.t1, "f1");
		const f2Id = await flightId(w.url, w.ctrl1, w.t1, "f2");

		// 1. Flight holder CAS
		const tFlight = await mkTicket(w.url, w.ctrl1, { title: "Flight held" });
		await postUpdate(w.url, w.ctrl1, tFlight.id, { state: "ready", text: "ready" });
		const fClaim = await postUpdate(w.url, w.pilot1a, tFlight.id, { state: "claimed", text: "mine" });
		expect(fClaim.body.ticket.holder_kind).toBe("flight");
		expect(fClaim.body.ticket.holding_flight_id).toBe(f1Id);
		expect(fClaim.body.ticket.holding_agent_id).toMatch(/^ag_[0-9a-f]{16}$/);

		// Legacy seen_holder rejected with 400 (deny_unknown_fields).
		expect(
			(await api(w.url, `/api/v1/tickets/${tFlight.id}/assignment`, "PUT", bearer(w.ctrl1), {
				flight_id: f2Id,
				seen_holder: `${w.t1}/f1@term1`,
			})).status,
		).toBe(400);

		// Malformed IDs rejected with 400.
		expect(
			(await api(w.url, `/api/v1/tickets/${tFlight.id}/assignment`, "PUT", bearer(w.ctrl1), {
				flight_id: f2Id,
				seen_holding_flight_id: "not-a-flight-id",
			})).status,
		).toBe(400);
		expect(
			(await api(w.url, `/api/v1/tickets/${tFlight.id}/assignment`, "PUT", bearer(w.ctrl1), {
				flight_id: f2Id,
				seen_holding_agent_id: "not-an-agent-id",
			})).status,
		).toBe(400);

		// Wrong kind or wrong flight ID returns recorded: false.
		const wrongKind = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${tFlight.id}/assignment`, "PUT", bearer(w.ctrl1), {
			flight_id: f2Id,
			seen_holder_kind: "controller",
			seen_holding_flight_id: f1Id,
		});
		expect(wrongKind.status).toBe(200);
		expect(wrongKind.body.recorded).toBe(false);

		const matchFlight = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${tFlight.id}/assignment`, "PUT", bearer(w.ctrl1), {
			flight_id: f2Id,
			seen_holding_flight_id: f1Id,
		});
		expect(matchFlight.status).toBe(200);
		expect(matchFlight.body.recorded).toBe(true);

		// 2. Controller holder CAS
		const tCtrl = await mkTicket(w.url, w.ctrl1, { title: "Controller held" });
		await postUpdate(w.url, w.ctrl1, tCtrl.id, { state: "ready", text: "ready" });
		const cClaim = await postUpdate(w.url, w.ctrl1, tCtrl.id, { state: "claimed", text: "self" });
		expect(cClaim.body.ticket.holder_kind).toBe("controller");
		expect(cClaim.body.ticket.holding_flight_id ?? null).toBeNull();
		const ctrlAgentId = cClaim.body.ticket.holding_agent_id!;
		expect(ctrlAgentId).toMatch(/^ag_[0-9a-f]{16}$/);

		const missCtrl = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${tCtrl.id}/assignment`, "PUT", bearer(w.ctrl1), {
			flight_id: f1Id,
			seen_holder_kind: "controller",
		});
		expect(missCtrl.body.recorded).toBe(false);

		const matchCtrl = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${tCtrl.id}/assignment`, "PUT", bearer(w.ctrl1), {
			flight_id: f1Id,
			seen_holder_kind: "controller",
			seen_holding_agent_id: ctrlAgentId,
		});
		expect(matchCtrl.status).toBe(200);
		expect(matchCtrl.body.recorded).toBe(true);

		// 3. Human holder CAS
		const tHuman = await mkTicket(w.url, w.ctrl1, { title: "Human held" });
		await postUpdate(w.url, w.ctrl1, tHuman.id, { state: "ready", text: "ready" });
		const hClaim = await postUpdate(w.url, w.humanToken, tHuman.id, { state: "claimed", text: "human" });
		expect(hClaim.body.ticket.holder_kind).toBe("human");
		expect(hClaim.body.ticket.holding_flight_id ?? null).toBeNull();
		expect(hClaim.body.ticket.holding_agent_id ?? null).toBeNull();

		const missHuman = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${tHuman.id}/assignment`, "PUT", bearer(w.ctrl1), {
			flight_id: f1Id,
		});
		expect(missHuman.body.recorded).toBe(false);

		const matchHuman = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${tHuman.id}/assignment`, "PUT", bearer(w.ctrl1), {
			flight_id: f1Id,
			seen_holder_kind: "human",
		});
		expect(matchHuman.status).toBe(200);
		expect(matchHuman.body.recorded).toBe(true);
	});
});
