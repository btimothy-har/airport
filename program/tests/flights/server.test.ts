import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { type Context } from "../../../core/host/run.ts";
import { paths } from "../../../core/store/store.ts";
import { sessionName } from "../../../core/store/tickets/names.ts";
import { cleanupTestServers, mkHome, type RunningServer, startServer } from "../../../testing/server.ts";
import { fixture, gitSandbox } from "../../../testing/world.ts";
import { runOp } from "../../flights/ops.ts";
import { listTickets, showScratchpad, showTicket } from "../../flights/ticket-views.ts";
import { ADMIN_TOKEN_FILE_ENV, SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../store.ts";
import { giveTower } from "../../tower/give-tower.ts";

gitSandbox();
afterEach(cleanupTestServers);

function serverCtx(ctx: Context, srv: RunningServer, extra: Record<string, string> = {}): Context {
	return {
		...ctx,
		env: {
			...ctx.env,
			[SERVER_URL_FILE_ENV]: srv.urlFile,
			[ADMIN_TOKEN_FILE_ENV]: srv.humanTokenFile,
			...extra,
		},
	};
}
async function setupTower(srv: RunningServer): Promise<{ f: ReturnType<typeof fixture>; ctx: Context }> {
	const f = fixture();
	const sp = f.world.space("sp1", f.repo);
	f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
	const baseCtx = serverCtx(f.ctx, srv, { AIRPORT_SPACE: "sp1" });
	await giveTower(baseCtx, false);
	const ctrlTerm = f.world.spaces[0].tabs[0].terminals[0];
	return { f, ctx: serverCtx(f.ctx, srv, { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm }) };
}

async function ackNextDelivery(srv: RunningServer, tokenFile: string, terminal: string, mode: "idle_started" | "failed" = "idle_started"): Promise<void> {
	const pilot = createClient({ baseUrl: srv.url, tokenFile });
	const deadline = Date.now() + 3000;
	while (Date.now() < deadline) {
		const pending = await pilot.deliveries.list(terminal, "pending");
		if (pending.length > 0) {
			const d = pending[0];
			await pilot.deliveries.claim(d.id);
			await pilot.deliveries.ack(d.id, mode);
			return;
		}
		await Bun.sleep(20);
	}
	throw new Error(`no pending delivery arrived for ${terminal}`);
}

describe("program/flights server mode", () => {
	test("new, status, sessions, start, and close wire flights to the server with pilot token symlink hand-over and revocation", async () => {
		const srv = await startServer(mkHome());
		const { f, ctx } = await setupTower(srv);

		const created = await runOp("new", { input: { id: "f1", title: "Ship feature", charter: "Build it." } }, ctx);

		// Verify launch command strips AIRPORT_ADMIN_TOKEN_FILE and passes server URL + flight token symlink.
		const tokenLink = path.join(paths(f.state, "sp1").dir, "flight-f1.token");
		expect(fs.lstatSync(tokenLink).isSymbolicLink()).toBe(true);
		const runCmd = f.world.calls.find(c => c[0] === "hc" && c[1] === "run");
		expect(runCmd).toBeDefined();
		expect(runCmd!.some(arg => arg.includes(`unset ${ADMIN_TOKEN_FILE_ENV}`))).toBe(true);
		expect(runCmd).toContain(srv.urlFile);
		expect(runCmd).toContain(tokenLink);

		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const flights = await admin.agents.listFlights("sp1");
		expect(flights).toHaveLength(1);
		const terminal1 = flights[0].terminal;

		// Pilot uses the handed-over symlinked token (bare terminal_key = terminal1) to register its session.
		const pilot1 = createClient({ baseUrl: srv.url, tokenFile: tokenLink });
		const sessionKey1 = sessionName("sp1", "f1", terminal1);
		await pilot1.agents.registerSession("sp1", { key: sessionKey1, terminal: terminal1 });
		await pilot1.agents.updateSession("sp1", sessionKey1, { terminal: terminal1, worktree: flights[0].copy.path, omp_session_id: "omp-f1-1" });

		const statusOut = await runOp("status", { json: true }, ctx);
		const parsed = JSON.parse(statusOut);
		expect(parsed.flights).toHaveLength(1);
		expect(parsed.flights[0].id).toBe("f1");
		expect(parsed.flights[0].omp).toBe("omp-f1-1");

		const sessionsOut = await runOp("sessions", {}, ctx);
		expect(sessionsOut).toContain("f1");
		expect(sessionsOut).toContain("omp-f1-1");

		// End f1's terminal and restart it with `start`: old token is revoked, fresh token minted for new terminal.
		f.world.terminals.get(terminal1)!.state = "finished";
		const restarted = await runOp("start", { flight: "f1" }, ctx);
		expect(restarted).toMatch(/^started f1 again as /);
		const flightsAfterStart = await admin.agents.listFlights("sp1");
		const terminal2 = flightsAfterStart[0].terminal;
		expect(terminal2).not.toBe(terminal1);

		// Close f1: flight removed from server, token revoked, symlink deleted.
		const closed = await runOp("close", { flight: "f1" }, ctx);
		expect(closed).toContain("closed f1");
		expect(await admin.agents.listFlights("sp1")).toEqual([]);
		expect(fs.existsSync(tokenLink)).toBe(false);
		await expect(pilot1.agents.listFlights("sp1")).rejects.toThrow();
	});
	test("send delivers controller->flight (with AbortSignal cancellation) and pilot->controller via message board", async () => {
		const srv = await startServer(mkHome());
		const { f, ctx } = await setupTower(srv);
		await runOp("new", { input: { id: "f1", title: "Messenger", charter: "Talk." } }, ctx);

		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const flight = (await admin.agents.listFlights("sp1"))[0];
		f.world.terminals.get(flight.terminal)!.status = { app: "omp", state: "idle" };
		const tokenLink = path.join(paths(f.state, "sp1").dir, "flight-f1.token");

		// Controller -> flight wait=true delivery acknowledged by pilot.
		const [sendResult] = await Promise.all([
			runOp("send", { flight: "f1", text: "please check the logs" }, ctx),
			ackNextDelivery(srv, tokenLink, flight.terminal),
		]);
		expect(sendResult).toBe("sent to f1");

		// Pilot -> controller posts to server message board with pilot's own token (no AIRPORT_ADMIN_TOKEN_FILE).
		const pilotCtx: Context = {
			...f.ctx,
			env: {
				...f.ctx.env,
				[SERVER_URL_FILE_ENV]: srv.urlFile,
				[TOKEN_FILE_ENV]: tokenLink,
				AIRPORT_SPACE: "sp1",
				AIRPORT_FLIGHT: "f1",
				HC_TERMINAL_ID: flight.terminal,
			},
		};
		const toCtrl = await runOp("send", { flight: "controller", text: "need a decision" }, pilotCtx);
		expect(toCtrl).toBe("sent to the controller: it reads it with its updates");
		const ctrlToken = path.join(paths(f.state, "sp1").dir, "controller.token");
		const ctrl = createClient({ baseUrl: srv.url, tokenFile: ctrlToken });
		const topics = await ctrl.messageBoard.listTopics("sp1");
		expect(topics.length).toBeGreaterThanOrEqual(1);
		const topic = await ctrl.messageBoard.getTopic(topics[0].id);
		expect(topic.posts.some(p => p.author === "f1" && p.text === "need a decision")).toBe(true);

		// AbortSignal cancels an in-flight wait=true delivery cleanly.
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 80);
		await expect(runOp("send", { flight: "f1", text: "will abort" }, { ...ctx, signal: ac.signal })).rejects.toThrow("the send was stopped: nothing was delivered");
	});
	test("assign, status stale-holder releaseAll, ticket-views, and flightplan work end to end against the server", async () => {
		const srv = await startServer(mkHome());
		const { f, ctx } = await setupTower(srv);
		await runOp("new", { input: { id: "f1", title: "Worker", charter: "Build." } }, ctx);

		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const flight = (await admin.agents.listFlights("sp1"))[0];
		f.world.terminals.get(flight.terminal)!.status = { app: "omp", state: "idle" };
		const tokenLink = path.join(paths(f.state, "sp1").dir, "flight-f1.token");
		const ctrlToken = path.join(paths(f.state, "sp1").dir, "controller.token");
		const pilot = createClient({ baseUrl: srv.url, tokenFile: tokenLink });
		const ctrl = createClient({ baseUrl: srv.url, tokenFile: ctrlToken });

		const sessionKey = sessionName("sp1", "f1", flight.terminal);
		await pilot.agents.registerSession("sp1", { key: sessionKey, terminal: flight.terminal });
		await pilot.agents.updateSession("sp1", sessionKey, { terminal: flight.terminal, worktree: flight.copy.path, omp_session_id: "omp-plan-1" });

		// File a ready ticket on the server and assign it to f1.
		const filed = await ctrl.tickets.create({
			place_key: flight.repo.key,
			place_label: flight.repo.label,
			title: "Wire server tickets",
			body: "End-to-end test ticket",
		});
		await ctrl.tickets.postUpdate(filed.id, { state: "ready", text: "ready to claim" });
		const [assigned] = await Promise.all([
			runOp("assign", { flight: "f1", ticket: filed.id, text: "take this one" }, ctx),
			ackNextDelivery(srv, tokenLink, flight.terminal),
		]);
		expect(assigned).toBe(`assigned #${filed.id} to f1`);

		// Pilot claims the ticket; add a scratchpad entry; check ticket-views.
		await pilot.tickets.postUpdate(filed.id, { state: "claimed", text: "starting" });
		await ctrl.scratchpad.create("sp1", { text: "standing server note", standing_rule: true });

		const listed = await listTickets(ctx, false);
		expect(listed).toContain("Wire server tickets");
		const shown = await showTicket(ctx, filed.id);
		expect(shown).toContain("Wire server tickets");
		const pad = await showScratchpad(ctx, "sp1", false);
		expect(pad).toContain("standing server note");

		// File and hold a flight plan on the server, then inspect and continue it via runOp("flightplan").
		const plan = await pilot.plans.create({
			omp_session_id: "omp-plan-1",
			base: "main",
			objectives: ["Ship PR"],
			tickets: [filed.id],
			steps: [
				{ id: "build", kind: "build", goal: "Build", criteria: ["Done"] },
				{ id: "review", kind: "review", goal: "Review", criteria: ["Reviewed"] },
			],
		});
		await pilot.plans.act(plan.id, { by: "pilot", act: { op: "start", id: "build" } });
		await pilot.plans.act(plan.id, { by: "pilot", act: { op: "objective", objectives: ["Ship PR v2"], reason: "scope expanded" } });
		const planText = await runOp("flightplan", { flight: "f1", plan: { op: "show" } }, ctx);
		expect(planText).toContain("Ship PR");
		const [answered] = await Promise.all([
			runOp("flightplan", { flight: "f1", plan: { op: "approve", holds: 1, words: "approved" } }, ctx),
			ackNextDelivery(srv, tokenLink, flight.terminal),
		]);
		expect(answered).toContain("answered");

		// End f1's terminal and run status: stale claimed ticket is released back to ready via releaseAll (no 409).
		f.world.terminals.get(flight.terminal)!.state = "finished";
		await runOp("status", {}, ctx);
		const afterStatus = await ctrl.tickets.get(filed.id);
		expect(afterStatus.ticket.state).toBe("ready");
		expect(afterStatus.ticket.holder).toBeNull();
	});

	test("assign reports failed delivery as not delivered, preserves ended holder on failed delivery, and honours AbortSignal", async () => {
		const srv = await startServer(mkHome());
		const { f, ctx } = await setupTower(srv);
		await runOp("new", { input: { id: "f1", title: "First", charter: "Work." } }, ctx);
		await runOp("new", { input: { id: "f2", title: "Second", charter: "Work." } }, ctx);

		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const flights = await admin.agents.listFlights("sp1");
		const f1 = flights.find(x => x.id === "f1")!;
		const f2 = flights.find(x => x.id === "f2")!;
		f.world.terminals.get(f1.terminal)!.status = { app: "omp", state: "idle" };
		f.world.terminals.get(f2.terminal)!.status = { app: "omp", state: "idle" };

		const f1Token = path.join(paths(f.state, "sp1").dir, "flight-f1.token");
		const f2Token = path.join(paths(f.state, "sp1").dir, "flight-f2.token");
		const ctrlToken = path.join(paths(f.state, "sp1").dir, "controller.token");
		const pilot1 = createClient({ baseUrl: srv.url, tokenFile: f1Token });
		const pilot2 = createClient({ baseUrl: srv.url, tokenFile: f2Token });
		const ctrl = createClient({ baseUrl: srv.url, tokenFile: ctrlToken });

		const key1 = sessionName("sp1", "f1", f1.terminal);
		await pilot1.agents.registerSession("sp1", { key: key1, terminal: f1.terminal });
		await pilot1.agents.updateSession("sp1", key1, { terminal: f1.terminal, worktree: f1.copy.path });
		const key2 = sessionName("sp1", "f2", f2.terminal);
		await pilot2.agents.registerSession("sp1", { key: key2, terminal: f2.terminal });
		await pilot2.agents.updateSession("sp1", key2, { terminal: f2.terminal, worktree: f2.copy.path });

		const filed = await ctrl.tickets.create({
			place_key: f1.repo.key,
			place_label: f1.repo.label,
			title: "Assign delivery guards",
			body: "Test failed and aborted assign deliveries",
		});
		await ctrl.tickets.postUpdate(filed.id, { state: "ready", text: "ready" });

		// F1: pilot acks assign delivery with "failed" -> reports not delivered (not "told f1..."), ticket stays ready.
		const failedPromise = runOp("assign", { flight: "f1", ticket: filed.id, text: "try this" }, ctx);
		await ackNextDelivery(srv, f1Token, f1.terminal, "failed");
		await expect(failedPromise).rejects.toThrow("flight f1's session could not take the message: not delivered");
		expect((await ctrl.tickets.get(filed.id)).ticket.state).toBe("ready");

		// F3: AbortSignal cancels an in-flight wait=true assign cleanly.
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 80);
		await expect(runOp("assign", { flight: "f1", ticket: filed.id, text: "will abort" }, { ...ctx, signal: ac.signal })).rejects.toThrow("the send was stopped: nothing was delivered");

		// F2: f1 claims ticket and ends; assigning to f2 with a failed delivery must NOT release f1's claim.
		await pilot1.tickets.postUpdate(filed.id, { state: "claimed", text: "taking" });
		f.world.terminals.get(f1.terminal)!.state = "finished";
		const failedReassign = runOp("assign", { flight: "f2", ticket: filed.id, text: "take over" }, ctx);
		await ackNextDelivery(srv, f2Token, f2.terminal, "failed");
		await expect(failedReassign).rejects.toThrow("flight f2's session could not take the message: not delivered");
		const stillClaimed = await ctrl.tickets.get(filed.id);
		expect(stillClaimed.ticket.state).toBe("claimed");
		expect(stillClaimed.ticket.holder).toBe(key1);
	});
});
