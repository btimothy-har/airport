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

		const tk = await mkTicket(s.url, pilot, { place_key: "/work/repo-auth", title: "By pilot" });
		expect(tk.filed_by).toBe(`${t1}/kestrel-4@term-k4`);

		await postUpdate(s.url, ctrl, tk.id, { state: "ready", text: "ready" });
		await postUpdate(s.url, pilot, tk.id, { state: "claimed", text: "start", branch: "feat/k4" });
		await postUpdate(s.url, s.humanToken, tk.id, { state: "claimed", text: "human note", pull: "https://example.com/pr/4" });
		await postUpdate(s.url, ctrl, tk.id, { state: "claimed", text: "ctrl link", branch: "feat/ctrl-branch" });

		// Update flight's terminal to term-k4-v2 and post with earlier token -> POST response author matches GET read.
		expect((await api(s.url, `/api/v1/towers/${t1}/flights/${f1.id}`, "PUT", bearer(ctrl), {
			callsign: "kestrel-4", title: "kestrel-4", charter: "work",
			repo: { key: "/work/repo-auth", label: "Repo", main: "/work/repo-auth", folder: null },
			effort: "med", terminal: "term-k4-v2", launched: Date.now(),
			copy: { kind: "full", path: "/tmp/wt", branch: "wt/a", base: "main" },
		})).status).toBe(200);
		const postAfterMove = await postUpdate(s.url, pilot, tk.id, { state: "claimed", text: "after move" });
		expect(postAfterMove.status).toBe(201);

		const view = await api<TicketView>(s.url, `/api/v1/tickets/${tk.id}`, "GET", bearer(ctrl));
		expect(view.status).toBe(200);
		expect(postAfterMove.body.update.author).toBe(`${t1}/kestrel-4@term-k4-v2`);
		expect(view.body.updates.at(-1)?.author).toBe(postAfterMove.body.update.author);
		expect(view.body.updates.map(u => u.author)).toEqual([
			`${t1}/kestrel-4@term-k4-v2`,
			`controller:${t1}`,
			`${t1}/kestrel-4@term-k4-v2`,
			"human",
			`controller:${t1}`,
			`${t1}/kestrel-4@term-k4-v2`,
		]);
		expect(view.body.links.map(l => ({ kind: l.kind, value: l.value, author: l.author }))).toEqual([
			{ kind: "branch", value: "feat/k4", author: `${t1}/kestrel-4@term-k4-v2` },
			{ kind: "pull", value: "https://example.com/pr/4", author: "human" },
			{ kind: "branch", value: "feat/ctrl-branch", author: `controller:${t1}` },
		]);

		// done_by reads as "human" and "controller:<tower>" over HTTP.
		const tkHuman = await mkTicket(s.url, s.humanToken, { place_key: "/work/repo-auth", title: "Human done" });
		await postUpdate(s.url, ctrl, tkHuman.id, { state: "ready", text: "go" });
		await postUpdate(s.url, s.humanToken, tkHuman.id, { state: "claimed", text: "taking" });
		await postUpdate(s.url, s.humanToken, tkHuman.id, { state: "done", text: "human finished" });
		const tkCtrl = await mkTicket(s.url, ctrl, { place_key: "/work/repo-auth", title: "Ctrl done" });
		await postUpdate(s.url, ctrl, tkCtrl.id, { state: "ready", text: "go" });
		await postUpdate(s.url, ctrl, tkCtrl.id, { state: "claimed", text: "taking" });
		await postUpdate(s.url, ctrl, tkCtrl.id, { state: "done", text: "ctrl finished" });
		const listed = await api<TicketListResponse>(s.url, "/api/v1/tickets", "GET", bearer(ctrl));
		expect(listed.body.tickets.find(r => r.ticket.id === tkHuman.id)?.done_by).toBe("human");
		expect(listed.body.tickets.find(r => r.ticket.id === tkCtrl.id)?.done_by).toBe(`controller:${t1}`);

		// /tickets/places?filed_by= matches by AgentId, FlightId, "human", or "program" and refuses key/callsign text with 400.
		await mkTicket(s.url, ctrl, { place_key: "/work/repo-ctrl-only", title: "Ctrl-only place" });
		const byAgentId = await api<TicketPlaceListResponse>(
			s.url,
			`/api/v1/tickets/places?filed_by=${encodeURIComponent(pilotAgent!.id)}`,
			"GET",
			bearer(s.humanToken),
		);
		expect(byAgentId.status).toBe(200);
		expect(byAgentId.body.places).toEqual([{ key: "/work/repo-auth", label: "repo-auth" }]);

		const byFlightId = await api<TicketPlaceListResponse>(
			s.url,
			`/api/v1/tickets/places?filed_by=${encodeURIComponent(f1.id)}`,
			"GET",
			bearer(s.humanToken),
		);
		expect(byFlightId.status).toBe(200);
		expect(byFlightId.body.places).toEqual([{ key: "/work/repo-auth", label: "repo-auth" }]);

		const byCtrlAgentId = await api<TicketPlaceListResponse>(
			s.url,
			`/api/v1/tickets/places?filed_by=${encodeURIComponent(ctrlAgent!.id)}`,
			"GET",
			bearer(s.humanToken),
		);
		expect(byCtrlAgentId.status).toBe(200);
		expect(byCtrlAgentId.body.places).toEqual([
			{ key: "/work/repo-auth", label: "repo-auth" },
			{ key: "/work/repo-ctrl-only", label: "repo-ctrl-only" },
		]);

		const byProgram = await api<TicketPlaceListResponse>(
			s.url,
			"/api/v1/tickets/places?filed_by=program",
			"GET",
			bearer(s.humanToken),
		);
		expect(byProgram.status).toBe(200);
		expect(byProgram.body.places).toEqual([]);

		for (const bad of [`${t1}/kestrel-4@term-k4-v2`, "kestrel-4", `controller:${t1}`, "nobody"]) {
			const res = await api<{ error: string }>(
				s.url,
				`/api/v1/tickets/places?filed_by=${encodeURIComponent(bad)}`,
				"GET",
				bearer(s.humanToken),
			);
			expect(res.status).toBe(400);
			expect(res.body.error).toBe("bad_request");
		}
	});

	test("newest done update decides sent_back: controller done after pilot done clears sent_back for the pilot", async () => {
		const s = await startServer();
		const t1 = await mkTower(s.url, s.humanToken, "/work/repo-sb2");
		const ctrl = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t1, terminal_key: "ctrl1" });
		const s3 = await mkFlight(s.url, ctrl, t1, "swift-3", "term-s3", "/work/repo-sb2");
		const pilot = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: t1,
			flight_id: "swift-3",
			terminal_key: "term-s3",
		});

		const tk = await mkTicket(s.url, ctrl, { place_key: "/work/repo-sb2", title: "Latest done wins" });
		await postUpdate(s.url, ctrl, tk.id, { state: "ready", text: "go" });
		await postUpdate(s.url, pilot, tk.id, { state: "claimed", text: "work" });
		await postUpdate(s.url, pilot, tk.id, { state: "done", text: "pilot done" });
		await postUpdate(s.url, ctrl, tk.id, { state: "ready", text: "return" });
		await postUpdate(s.url, ctrl, tk.id, { state: "claimed", text: "ctrl claim" });
		await postUpdate(s.url, ctrl, tk.id, { state: "done", text: "ctrl done" });

		const assigned = await api<AssignTicketResponse>(s.url, `/api/v1/tickets/${tk.id}/assignment`, "PUT", bearer(ctrl), {
			flight_id: s3.id,
		});
		expect(assigned.status).toBe(200);
		expect(assigned.body.sent_back).toBe(false);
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
			flight_id: first.id,
		});
		expect(backToFirst.status).toBe(200);
		expect(backToFirst.body.sent_back).toBe(true);

		// Close first flight and create a second flight reusing exact callsign "merlin-2" and terminal "term-m2".
		expect((await api(s.url, `/api/v1/towers/${t1}/flights/${first.id}`, "DELETE", bearer(ctrl))).status).toBe(204);
		const second = await mkFlight(s.url, ctrl, t1, "merlin-2", "term-m2", "/work/repo-sb");
		expect(second.id).not.toBe(first.id);

		// Assigning the done ticket to the new flight with the same callsign is NOT sent_back.
		const toSecond = await api<AssignTicketResponse>(s.url, `/api/v1/tickets/${tk.id}/assignment`, "PUT", bearer(ctrl), {
			flight_id: second.id,
		});
		expect(toSecond.status).toBe(200);
		expect(toSecond.body.sent_back).toBe(false);
	});
});
