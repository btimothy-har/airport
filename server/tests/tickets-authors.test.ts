import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import {
	api,
	bearer,
	createTicketHarness,
	mintToken,
	mkFlight,
	mkTicket,
	mkTower,
	postUpdate,
} from "./tickets-fixture.ts";

type AgentRecord = components["schemas"]["AgentRecord"];
type AssignTicketResponse = components["schemas"]["AssignTicketResponse"];
type TicketListResponse = components["schemas"]["TicketListResponse"];
type TicketPlaceListResponse = components["schemas"]["TicketPlaceListResponse"];
type TicketView = components["schemas"]["TicketView"];

const { startServer, cleanup } = createTicketHarness("airport-tickets-auth-");
afterEach(cleanup);

describe("tickets filer and authors by agent id", () => {
	test("filer, updates, and links record human, controller, and pilot authors by agent id and project display strings", async () => {
		const s = await startServer();
		const t1 = await mkTower(s.url, s.humanToken, "/work/repo-auth");
		const ctrl = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t1, terminal_key: "ctrl1" });
		const f1 = await mkFlight(s.url, ctrl, t1, "kestrel-4", "term-k4", "/work/repo-auth");
		expect(f1.id).toMatch(/^fl_[0-9a-f]{16}$/);
		const pilot = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: t1,
			flight_id: "kestrel-4",
			terminal_key: "term-k4",
		});

		const agentsRes = await api<{ agents: AgentRecord[] }>(s.url, `/api/v1/towers/${t1}/agents`, "GET", bearer(ctrl));
		expect(agentsRes.status).toBe(200);
		const pilotAgent = agentsRes.body.agents.find(a => a.kind === "pilot" && a.flight_id === f1.id);
		const ctrlAgent = agentsRes.body.agents.find(a => a.kind === "controller");
		expect(pilotAgent?.id).toMatch(/^ag_[0-9a-f]{16}$/);
		expect(ctrlAgent?.id).toMatch(/^ag_[0-9a-f]{16}$/);

		const tk = await mkTicket(s.url, pilot, { place_key: "/work/repo-auth", place_label: "Repo Auth", title: "By pilot" });
		expect(tk.filed_by).toBe(`${t1}/kestrel-4@term-k4`);

		await postUpdate(s.url, ctrl, tk.id, { state: "ready", text: "ready" });
		await postUpdate(s.url, pilot, tk.id, { state: "claimed", text: "start", branch: "feat/k4" });
		await postUpdate(s.url, s.humanToken, tk.id, { state: "claimed", text: "human note", pull: "https://example.com/pr/4" });

		const view = await api<TicketView>(s.url, `/api/v1/tickets/${tk.id}`, "GET", bearer(ctrl));
		expect(view.status).toBe(200);
		expect(view.body.updates.map(u => u.author)).toEqual([
			`${t1}/kestrel-4@term-k4`,
			`controller:${t1}`,
			`${t1}/kestrel-4@term-k4`,
			"human",
		]);
		expect(view.body.links.map(l => ({ kind: l.kind, value: l.value, author: l.author }))).toEqual([
			{ kind: "branch", value: "feat/k4", author: `${t1}/kestrel-4@term-k4` },
			{ kind: "pull", value: "https://example.com/pr/4", author: "human" },
		]);

		// /tickets/places?filed_by= matches both opaque agent_id and display string, and rejects another agent's id.
		const byAgentId = await api<TicketPlaceListResponse>(
			s.url,
			`/api/v1/tickets/places?filed_by=${encodeURIComponent(pilotAgent!.id)}`,
			"GET",
			bearer(s.humanToken),
		);
		expect(byAgentId.status).toBe(200);
		expect(byAgentId.body.places).toEqual([{ key: "/work/repo-auth", label: "Repo Auth" }]);

		const byDisplay = await api<TicketPlaceListResponse>(
			s.url,
			`/api/v1/tickets/places?filed_by=${encodeURIComponent(`${t1}/kestrel-4@term-k4`)}`,
			"GET",
			bearer(s.humanToken),
		);
		expect(byDisplay.body.places).toEqual([{ key: "/work/repo-auth", label: "Repo Auth" }]);

		const byOtherAgent = await api<TicketPlaceListResponse>(
			s.url,
			`/api/v1/tickets/places?filed_by=${encodeURIComponent(ctrlAgent!.id)}`,
			"GET",
			bearer(s.humanToken),
		);
		expect(byOtherAgent.body.places).toEqual([]);
	});

	test("sent_back compares done author flight id so a new flight reusing a closed flight callsign is not sent_back", async () => {
		const s = await startServer();
		const t1 = await mkTower(s.url, s.humanToken, "/work/repo-sb");
		const ctrl = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t1, terminal_key: "ctrl1" });

		const first = await mkFlight(s.url, ctrl, t1, "merlin-2", "term-m2", "/work/repo-sb");
		const pilotFirst = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: t1,
			flight_id: "merlin-2",
			terminal_key: "term-m2",
		});

		const tk = await mkTicket(s.url, ctrl, { place_key: "/work/repo-sb", title: "Done credit" });
		await postUpdate(s.url, ctrl, tk.id, { state: "ready", text: "go" });
		await postUpdate(s.url, pilotFirst, tk.id, { state: "claimed", text: "work" });
		await postUpdate(s.url, pilotFirst, tk.id, { state: "done", text: "finished" });
		await postUpdate(s.url, ctrl, tk.id, { state: "done", text: "controller review note" });

		// Listed done_by still credits first flight after controller note, and assigning to first is sent_back: true.
		const listed = await api<TicketListResponse>(s.url, "/api/v1/tickets", "GET", bearer(ctrl));
		expect(listed.body.tickets[0]?.done_by).toBe(`${t1}/merlin-2@term-m2`);
		const backToFirst = await api<AssignTicketResponse>(s.url, `/api/v1/tickets/${tk.id}/assignment`, "PUT", bearer(ctrl), {
			terminal_key: "term-m2",
		});
		expect(backToFirst.status).toBe(200);
		expect(backToFirst.body.sent_back).toBe(true);

		// Close first flight and create a second flight reusing exact callsign "merlin-2" and terminal "term-m2".
		expect((await api(s.url, `/api/v1/towers/${t1}/flights/merlin-2`, "DELETE", bearer(ctrl))).status).toBe(204);
		const second = await mkFlight(s.url, ctrl, t1, "merlin-2", "term-m2", "/work/repo-sb");
		expect(second.id).not.toBe(first.id);

		// Assigning the done ticket to the new flight with the same callsign is NOT sent_back.
		const toSecond = await api<AssignTicketResponse>(s.url, `/api/v1/tickets/${tk.id}/assignment`, "PUT", bearer(ctrl), {
			terminal_key: "term-m2",
		});
		expect(toSecond.status).toBe(200);
		expect(toSecond.body.sent_back).toBe(false);
	});
});
