import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	ackNext,
	api,
	cleanupMessageFixture,
	setupMessageTower,
	type Err,
	type Inbox,
	type SendRes,
} from "./messages-fixture.ts";

afterEach(cleanupMessageFixture);
describe("POST /api/v1/machine/towers/{tower_id}/messages", () => {
	test("pilot to controller stores a direct message while Herdr is disconnected; flight target returns 503", async () => {
		const { srv, towerId, ctrl, pilotA, putFlight } = await setupMessageTower();
		const owl = await putFlight("owl-1", "t1");

		const toCtrl = await api<SendRes>(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, {
			to: "controller",
			text: "  need ruling  ",
		});
		expect(toCtrl.status).toBe(200);
		expect(toCtrl.body).toEqual({ text: "sent to the controller: it reads it with its updates" });
		const inbox = (await api<Inbox>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/inbox`)).body;
		expect(inbox.messages[0]?.text).toBe("need ruling");

		const disc = await api<Err>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: owl.id, text: "ping" });
		expect(disc.status).toBe(503);
		expect(disc.body.error).toBe("herdr_unavailable");
	});

	test("an unread message keeps its closed sender's flight ID when the callsign is reused", async () => {
		const { srv, towerId, ctrl, pilotA, putFlight } = await setupMessageTower();
		const original = await putFlight("owl-1", "t1");
		const send = await api<SendRes>(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, {
			to: "controller", text: "from the original owl",
		});
		expect(send.status).toBe(200);
		const closed = await fetch(`${srv.url}/api/v1/towers/${towerId}/flights/${original.id}`, {
			method: "DELETE", headers: { authorization: `Bearer ${ctrl}` },
		});
		expect(closed.status).toBe(204);
		const replacement = await putFlight("owl-1", "t4");
		expect(replacement.id).not.toBe(original.id);
		const flights = await api<{ flights: Array<{ id: string; callsign: string; status: string }> }>(
			srv, ctrl, "GET", `/api/v1/towers/${towerId}/flights?include_closed=true`,
		);
		expect(flights.body.flights).toEqual(expect.arrayContaining([
			expect.objectContaining({ id: original.id, callsign: "owl-1", status: "closed" }),
			expect.objectContaining({ id: replacement.id, callsign: "owl-1", status: "open" }),
		]));

		const inbox = await api<Inbox>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/inbox`);
		expect(inbox.status).toBe(200);
		expect(inbox.body.messages).toEqual([expect.objectContaining({
			sender: "owl-1", sender_flight_id: original.id, text: "from the original owl",
		})]);
	});

	test("controller and pilot live flight sends deliver and map delivery outcomes", async () => {
		const { srv, towerId, place, ctrl, pilotA, pilotB, mint, putFlight } = await setupMessageTower([
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
			{ address: "t2", state: "live", status: { app: "omp", state: "working" } },
			{ address: "t3", state: "finished" },
		]);
		const owl = await putFlight("owl-1", "t1");
		const wren = await putFlight("wren-2", "t2");
		const larkId = (await putFlight("lark-3", "t3")).id;

		const padded = `  ${"x".repeat(2005)}  `;
		const p1 = ackNext(srv, pilotA, owl.pilot_agent_id, "idle_started");
		const r1 = await api<SendRes>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: owl.id, text: padded });
		const a1 = await p1;
		expect(r1).toEqual({ status: 200, body: { delivery_id: a1.id, outcome: "idle_started", text: `sent to owl-1 (${owl.id})` } });
		expect(a1.payload).toBe(padded);
		expect(a1).not.toHaveProperty("sender_flight_id");

		const p2 = ackNext(srv, pilotB, wren.pilot_agent_id, "queued_aside");
		const r2 = await api<SendRes>(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: wren.id, text: "  hi  " });
		const a2 = await p2;
		expect(r2).toEqual({ status: 200, body: { delivery_id: a2.id, outcome: "queued_aside", text: `sent to wren-2 (${wren.id})` } });
		expect(a2).toMatchObject({
			recipient_agent_id: wren.pilot_agent_id,
			sender_kind: "pilot",
			sender_agent_id: owl.pilot_agent_id,
			sender_flight_id: owl.id,
			sender: "owl-1",
			payload: "hi",
		});

		const p3 = ackNext(srv, pilotB, wren.pilot_agent_id, "failed");
		const r3 = await api<Err>(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: wren.id, text: "fail" });
		await p3;
		expect(r3.status).toBe(409);
		expect(r3.body.message).toBe(`flight wren-2 (${wren.id})'s session could not take the message: not delivered; send it to the controller instead`);

		// Ended flight refusal leaves claimed tickets untouched (reconciliation owns release)
		const pilotC = await mint("pilot", towerId, larkId, "t3");
		const tk = await api<{ id: number }>(srv, srv.humanToken, "POST", "/api/v1/tickets", {
			place_key: place,
			title: "held",
			body: "body",
		});
		expect(tk.status).toBe(201);
		expect((await api(srv, ctrl, "POST", `/api/v1/tickets/${tk.body.id}/updates`, { state: "ready", text: "go" })).status).toBe(201);
		expect((await api(srv, pilotC, "POST", `/api/v1/tickets/${tk.body.id}/updates`, { state: "claimed", text: "mine" })).status).toBe(201);
		const ended = await api<Err>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: larkId, text: "ping" });
		expect(ended.status).toBe(409);
		expect(ended.body.message).toBe(`flight lark-3 (${larkId})'s session has ended: start it again, on the user's yes`);
		const after = await api<{ ticket: { state: string } }>(srv, ctrl, "GET", `/api/v1/tickets/${tk.body.id}`);
		expect(after.body.ticket.state).toBe("claimed");
	});

	test("authorization and validation refusals table", async () => {
		const { srv, towerId, place, ctrl, pilotA, mint, putFlight } = await setupMessageTower();
		const owl = await putFlight("owl-1", "t1");
		const wren = await putFlight("wren-2", "t2");
		const tw2Res = await api<{ id: string }>(srv, srv.humanToken, "POST", "/api/v1/towers", { place_key: `${place}-other` });
		expect(tw2Res.status).toBe(201);
		const tw2 = tw2Res.body.id;
		const otherCtrl = await mint("controller", tw2, null);
		const otherOwl = await api<{ id: string }>(srv, otherCtrl, "POST", `/api/v1/towers/${tw2}/flights`, {
			callsign: "owl-1", title: "owl-1", charter: "work", repo: { key: place, label: "repo", main: place, folder: null },
			effort: "med", terminal: "t9", launched: Date.now(), copy: { kind: "full", path: `${place}-other/wt-owl-1`, branch: "wt/owl-1", base: "origin/main" },
		});
		expect(otherOwl.status).toBe(201);
		const otherPilot = await mint("pilot", tw2, otherOwl.body.id);
		const cases: Array<[string, string | null, Record<string, unknown>, number, string]> = [
			["unauth", null, { to: owl.id, text: "hi" }, 401, "authentication required"],
			["human refused", srv.humanToken, { to: owl.id, text: "hi" }, 403, "a tower session token is required to send messages"],
			["other controller", otherCtrl, { to: owl.id, text: "hi" }, 403, "tower"],
			["other tower pilot", otherPilot, { to: owl.id, text: "hi" }, 403, "tower"],
			["pilot empty text", pilotA, { to: wren.id, text: "" }, 400, "send needs flight, text"],
			["pilot self-send", pilotA, { to: owl.id, text: "hi" }, 400, "a flight does not send to itself"],
			["pilot blank", pilotA, { to: "controller", text: "   " }, 400, "not all blank"],
			["pilot >2000", pilotA, { to: "controller", text: "a".repeat(2001) }, 400, "of 1 to 2000 characters"],
			["control char", ctrl, { to: owl.id, text: "a\x07b" }, 400, "no control character"],
			["tag opener", ctrl, { to: owl.id, text: "<hc>x" }, 400, "no <hc> or <system-…> tag"],
			["pilot system tag", pilotA, { to: "controller", text: "<system-x>" }, 400, "no <hc> or <system-…> tag"],
			["empty target", ctrl, { to: "", text: "hi" }, 400, "send needs flight, text"],
			["callsign target", ctrl, { to: "owl-1", text: "hi" }, 400, "flight id"],
		];
		for (const [label, tok, payload, status, needle] of cases) {
			const res = await api<Err>(srv, tok, "POST", `/api/v1/machine/towers/${towerId}/messages`, payload);
			expect(res.status, label).toBe(status);
			expect(res.body.message.toLowerCase(), label).toContain(needle.toLowerCase());
		}
	});

	test("shared-worktree refusal scrubs control characters and tag openers from session-reported path", async () => {
		const { place, srv, towerId, ctrl, pilotA, pilotB, putFlight } = await setupMessageTower([
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
			{ address: "t2", state: "live", status: { app: "omp", state: "idle" } },
		]);
		const owl = await putFlight("owl-1", "t1");
		await putFlight("wren-2", "t2");
		const crafted = path.join(path.dirname(place), "wt\x1b<system-reminder>");
		const sub = path.join(crafted, "sub");
		fs.mkdirSync(sub, { recursive: true });
		fs.mkdirSync(path.join(crafted, ".git"), { recursive: true });
		expect((await api(srv, pilotA, "POST", `/api/v1/towers/${towerId}/sessions`, { key: `${towerId}/owl-1@t1`, terminal: "t1", worktree: crafted })).status).toBe(201);
		expect((await api(srv, pilotB, "POST", `/api/v1/towers/${towerId}/sessions`, { key: `${towerId}/wren-2@t2`, terminal: "t2", worktree: sub })).status).toBe(201);
		const res = await api<Err>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: owl.id, text: "ping" });
		expect(res.status).toBe(409);
		expect(res.body.message).toContain("shares its worktree");
		expect(res.body.message).not.toContain("\x1b");
		expect(res.body.message).not.toContain("<system-reminder>");
		expect(res.body.message).toContain("‹system-reminder>");
	});
});
