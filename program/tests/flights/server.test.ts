import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { SERVER_OLDER_MESSAGE } from "../../../core/format/text.ts";
import { type Context, spawnRun } from "../../../core/host/run.ts";
import { paths } from "../../../core/store/store.ts";
import { sessionName } from "../../../core/store/tickets/names.ts";
import { cleanupTestServers, mkHome, type RunningServer, startServer } from "../../../testing/server.ts";
import { fixture, gitSandbox } from "../../../testing/world.ts";
import { runOp } from "../../flights/ops.ts";
import { status } from "../../flights/status.ts";
import { listTickets, showScratchpad, showTicket } from "../../flights/ticket-views.ts";
import { ADMIN_TOKEN_FILE_ENV, openProgramStore, SERVER_URL_ENV, SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../store.ts";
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
	const ctrlToken = path.join(paths(f.state, "sp1").dir, "controller.token");
	// Real controller environment: AIRPORT_SERVER_URL_FILE + AIRPORT_TOKEN_FILE=<controller.token>, NO AIRPORT_ADMIN_TOKEN_FILE.
	return {
		f,
		ctx: {
			...f.ctx,
			env: {
				...f.ctx.env,
				[SERVER_URL_FILE_ENV]: srv.urlFile,
				[TOKEN_FILE_ENV]: ctrlToken,
				AIRPORT_ROLE: "controller",
				AIRPORT_SPACE: "sp1",
				HC_TERMINAL_ID: ctrlTerm,
			},
		},
	};
}

// The test budget includes fixture setup and up to two real delivery waits.
const ACK_TEST_TIMEOUT_MS = 20_000;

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
		expect(runCmd!.some(arg => arg.includes(srv.humanTokenFile))).toBe(false);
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

		// Capture raw token1 before `start` revokes it, and verify the server answers 401 after `start`.
		const rawToken1 = fs.readFileSync(tokenLink, "utf8").trim();
		f.world.terminals.get(terminal1)!.state = "finished";
		const restarted = await runOp("start", { flight: "f1" }, ctx);
		expect(restarted).toMatch(/^started f1 again as /);
		const flightsAfterStart = await admin.agents.listFlights("sp1");
		const terminal2 = flightsAfterStart[0].terminal;
		expect(terminal2).not.toBe(terminal1);
		await expect(createClient({ baseUrl: srv.url, token: rawToken1 }).agents.listFlights("sp1")).rejects.toMatchObject({ status: 401 });

		// Capture raw token2 before `close` revokes it, and verify the server answers 401 after `close`.
		const rawToken2 = fs.readFileSync(tokenLink, "utf8").trim();
		const closed = await runOp("close", { flight: "f1" }, ctx);
		expect(closed).toContain("closed f1");
		expect(await admin.agents.listFlights("sp1")).toEqual([]);
		expect(fs.existsSync(tokenLink)).toBe(false);
		await expect(createClient({ baseUrl: srv.url, token: rawToken2 }).agents.listFlights("sp1")).rejects.toMatchObject({ status: 401 });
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
	}, ACK_TEST_TIMEOUT_MS);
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
			place_key: flight.repo.main,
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

		// End f1's terminal and run status: stale claimed ticket is released back to ready via releaseAll as the tower's controller (not human).
		f.world.terminals.get(flight.terminal)!.state = "finished";
		await runOp("status", {}, ctx);
		const afterStatus = await ctrl.tickets.get(filed.id);
		expect(afterStatus.ticket.state).toBe("ready");
		expect(afterStatus.ticket.holder).toBeNull();
		expect(afterStatus.updates.at(-1)?.author).toBe("controller:sp1");
	}, ACK_TEST_TIMEOUT_MS);

	async function setupTwoFlightsForAssign(srv: RunningServer) {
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

		const fileReady = async (title: string) => {
			const t = await ctrl.tickets.create({ place_key: f1.repo.main, place_label: f1.repo.label, title, body: "Body" });
			await ctrl.tickets.postUpdate(t.id, { state: "ready", text: "ready" });
			return t;
		};
		return { f, ctx, f1, f2, f1Token, f2Token, pilot1, pilot2, ctrl, key1, key2, fileReady };
	}

	test("assign reports a failed delivery as not delivered and leaves the ticket ready", async () => {
		const srv = await startServer(mkHome());
		const { ctx, f1, f1Token, ctrl, fileReady } = await setupTwoFlightsForAssign(srv);
		const filed = await fileReady("Failed assign delivery");

		const failedPromise = runOp("assign", { flight: "f1", ticket: filed.id, text: "try this" }, ctx);
		await ackNextDelivery(srv, f1Token, f1.terminal, "failed");
		await expect(failedPromise).rejects.toThrow("flight f1's session could not take the message: not delivered");
		const after = await ctrl.tickets.get(filed.id);
		expect(after.ticket.state).toBe("ready");
		expect(after.ticket.holder).toBeNull();
	}, ACK_TEST_TIMEOUT_MS);

	test("assign honours AbortSignal and withdraws without modifying the ticket", async () => {
		const srv = await startServer(mkHome());
		const { ctx, ctrl, fileReady } = await setupTwoFlightsForAssign(srv);
		const filed = await fileReady("Cancelled assign");

		const ac = new AbortController();
		setTimeout(() => ac.abort(), 80);
		await expect(runOp("assign", { flight: "f1", ticket: filed.id, text: "will abort" }, { ...ctx, signal: ac.signal })).rejects.toThrow("the send was stopped: nothing was delivered");
		const after = await ctrl.tickets.get(filed.id);
		expect(after.ticket.state).toBe("ready");
		expect(after.ticket.assigned_to ?? null).toBeNull();
	});

	test("assign with a failed delivery leaves an ended holder's claim unchanged", async () => {
		const srv = await startServer(mkHome());
		const { f, ctx, f1, f2, f2Token, pilot1, ctrl, key1, fileReady } = await setupTwoFlightsForAssign(srv);
		const filed = await fileReady("Keep ended holder on failure");

		await pilot1.tickets.postUpdate(filed.id, { state: "claimed", text: "taking" });
		f.world.terminals.get(f1.terminal)!.state = "finished";
		const failedReassign = runOp("assign", { flight: "f2", ticket: filed.id, text: "take over" }, ctx);
		await ackNextDelivery(srv, f2Token, f2.terminal, "failed");
		await expect(failedReassign).rejects.toThrow("flight f2's session could not take the message: not delivered");
		const stillClaimed = await ctrl.tickets.get(filed.id);
		expect(stillClaimed.ticket.state).toBe("claimed");
		expect(stillClaimed.ticket.holder).toBe(key1);
	}, ACK_TEST_TIMEOUT_MS);

	test("reassigning from an ended holder keeps the assignment, lets the new pilot claim, and leaves the ended holder's other claim untouched", async () => {
		const srv = await startServer(mkHome());
		const { f, ctx, f1, f2, f2Token, pilot1, pilot2, ctrl, key1, key2, fileReady } = await setupTwoFlightsForAssign(srv);
		const reassigned = await fileReady("Reassigned ticket");
		const untouched = await fileReady("Other claimed ticket");

		await pilot1.tickets.postUpdate(reassigned.id, { state: "claimed", text: "taking first" });
		await pilot1.tickets.postUpdate(untouched.id, { state: "claimed", text: "taking second" });
		f.world.terminals.get(f1.terminal)!.state = "finished";

		const [out] = await Promise.all([
			runOp("assign", { flight: "f2", ticket: reassigned.id, text: "take over" }, ctx),
			ackNextDelivery(srv, f2Token, f2.terminal, "idle_started"),
		]);
		expect(out).toBe(`assigned #${reassigned.id} to f2`);

		const afterAssign = await ctrl.tickets.get(reassigned.id);
		expect(afterAssign.ticket.assigned_to).toBe(f2.terminal);
		const openAssigned = await ctrl.tickets.list({ assigned_to: f2.terminal, open: true });
		expect(openAssigned.map(item => item.ticket.id)).toContain(reassigned.id);

		// Second ticket claimed by the ended holder remains untouched.
		const otherAfter = await ctrl.tickets.get(untouched.id);
		expect(otherAfter.ticket.state).toBe("claimed");
		expect(otherAfter.ticket.holder).toBe(key1);

		// The assigned pilot can claim the reassigned ticket directly (Claimed -> Claimed).
		await pilot2.tickets.postUpdate(reassigned.id, { state: "claimed", text: "taking over" });
		const afterClaim = await ctrl.tickets.get(reassigned.id);
		expect(afterClaim.ticket.state).toBe("claimed");
		expect(afterClaim.ticket.holder).toBe(key2);
	}, ACK_TEST_TIMEOUT_MS);

	test("assign when the holder changed between read and assign says not assigned and nothing was sent", async () => {
		const srv = await startServer(mkHome());
		const { ctx, f2, pilot1, ctrl, key1, fileReady } = await setupTwoFlightsForAssign(srv);
		const filed = await fileReady("Race on holder");
		const originalRun = ctx.run;
		// Claim the ticket as pilot1 right after liveTerminals runs inside assign so getTicket sees ready and server sees claimed.
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		// Claim directly via server between read and PUT /assignment by having pilot1 claim before assign with stale seen_holder.
		const store = openProgramStore(ctx);
		try {
			const tower = (await store.loadTower("sp1"))!;
			const f2Flight = tower.flights.find(fl => fl.id === "f2")!;
			await pilot1.tickets.postUpdate(filed.id, { state: "claimed", text: "snatched" });
			const res = await store.assignTicket(ctx, tower, f2Flight, filed.id, {
				session: `${tower.space}/f2@${f2Flight.terminal}`,
				back: false,
				text: "please take",
				holder: null,
				state: "ready",
				ownFlight: `${tower.space}/f2@`,
			});
			expect(res.recorded).toBe(false);
			expect(res.delivered).toBe(false);
			expect(res.ticket.holder).toBe(key1);
			// And no delivery was created for f2.
			expect(await admin.deliveries.list(f2.terminal)).toEqual([]);
		} finally {
			store.dispose();
		}
		void originalRun;
	});

	test("stopped send withdraws pending delivery as nothing delivered, and reports may have arrived once claimed", async () => {
		const srv = await startServer(mkHome());
		const { ctx, f1, pilot1 } = await setupTwoFlightsForAssign(srv);
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });

		// Case 1: stopped while pending -> withdrawn -> "nothing was delivered"
		const ac1 = new AbortController();
		const pendingSend = runOp("send", { flight: "f1", text: "pending stop" }, { ...ctx, signal: ac1.signal });
		for (let i = 0; i < 40; i++) {
			const list = await admin.deliveries.list(f1.terminal, "pending");
			if (list.some(d => d.payload === "pending stop")) break;
			await Bun.sleep(25);
		}
		ac1.abort();
		await expect(pendingSend).rejects.toThrow("nothing was delivered");

		// Case 2: pilot claims before abort (no ack yet) -> "may have arrived"
		const ac2 = new AbortController();
		const claimedSend = runOp("send", { flight: "f1", text: "claimed stop" }, { ...ctx, signal: ac2.signal });
		for (let i = 0; i < 40; i++) {
			const list = await pilot1.deliveries.list(f1.terminal, "pending");
			const hit = list.find(d => d.payload === "claimed stop");
			if (hit) {
				await pilot1.deliveries.claim(hit.id);
				break;
			}
			await Bun.sleep(25);
		}
		ac2.abort();
		await expect(claimedSend).rejects.toThrow("it may have arrived");
	});

	test("status surfaces non-not_found server errors from planOf instead of hiding them as no plan", async () => {
		const srv = await startServer(mkHome());
		const { ctx, f1 } = await setupTwoFlightsForAssign(srv);
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		await admin.agents.registerSession("sp1", {
			key: `sp1/f1@${f1.terminal}`,
			terminal: f1.terminal,
		});
		await admin.agents.updateSession("sp1", `sp1/f1@${f1.terminal}`, {
			terminal: f1.terminal,
			worktree: f1.copy.path,
			omp_session_id: "omp-plan-err",
		});
		const originalFetch = globalThis.fetch;
		globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/plans")) {
				return Promise.resolve(new Response(JSON.stringify({ code: "internal", message: "plan store unavailable" }), { status: 500, headers: { "content-type": "application/json" } }));
			}
			return originalFetch(input, init);
		}) as typeof fetch;
		try {
			await expect(runOp("status", { json: false, withText: false }, ctx)).rejects.toThrow("plan store unavailable");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("blocked tickets show as blocked and carry update states into the ticket view and listing", async () => {
		const srv = await startServer(mkHome());
		const { f, ctx, pilot1, fileReady } = await setupTwoFlightsForAssign(srv);
		const filed = await fileReady("Blocked work");
		await pilot1.tickets.postUpdate(filed.id, { state: "claimed", text: "working on it" });
		await pilot1.tickets.postUpdate(filed.id, { state: "blocked", text: "waiting on API" });

		const hostCtx: Context = {
			...ctx,
			env: { ...f.ctx.env, [SERVER_URL_FILE_ENV]: srv.urlFile, HC_TERMINAL_ID: f.world.spaces[0].tabs[0].terminals[0] },
		};
		const shown = await showTicket(hostCtx, filed.id);
		expect(shown).toContain(`#${filed.id} blocked Blocked work`);
		expect(shown).toContain("blocked by");
		expect(shown).toContain("waiting on API");

		const listed = await listTickets(hostCtx, false);
		expect(listed).toContain("blocked");
		expect(listed).toContain("Blocked work");
	});

	test("showTicket rethrows non-AirportError from loadTower", async () => {
		const srv = await startServer(mkHome());
		const { f, ctx, fileReady } = await setupTwoFlightsForAssign(srv);
		const filed = await fileReady("Show ticket error");
		const hostCtx: Context = {
			...ctx,
			env: { ...f.ctx.env, [SERVER_URL_FILE_ENV]: srv.urlFile, HC_TERMINAL_ID: f.world.spaces[0].tabs[0].terminals[0] },
		};
		const originalFetch = globalThis.fetch;
		globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/towers/sp1")) {
				const err = new Error("tower load aborted");
				err.name = "AbortError";
				return Promise.reject(err);
			}
			return originalFetch(input, init);
		}) as typeof fetch;
		try {
			await expect(showTicket(hostCtx, filed.id)).rejects.toThrow("tower load aborted");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("mintFlightToken revokes token (401) before cleanup when id file cannot be written", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const sp = f.world.space("sp1", f.repo);
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);
		let mintedSecret = "";
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const res = await originalFetch(input, init);
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if ((init?.method ?? "GET") === "POST" && url.endsWith("/api/v1/tokens") && res.ok) {
				const body = (await res.clone().json()) as { token_file: string };
				mintedSecret = fs.readFileSync(body.token_file, "utf8").trim();
			}
			return res;
		}) as typeof fetch;
		// Make the flight token id path a directory so fs.writeFileSync fails after mintToken.
		const idFilePath = path.join(paths(f.state, "sp1").dir, "flight-bad.token-id");
		fs.mkdirSync(idFilePath, { recursive: true });
		const store = openProgramStore(ctx);
		try {
			await expect(store.mintFlightToken("sp1", "bad", "t55")).rejects.toThrow();
		} finally {
			globalThis.fetch = originalFetch;
			store.dispose();
		}
		expect(mintedSecret.length).toBeGreaterThan(0);
		const res = await fetch(`${srv.url}/api/v1/towers/sp1`, { headers: { authorization: `Bearer ${mintedSecret}` } });
		expect(res.status).toBe(401);
	});
	test("local-mode close opens ticket store before ending terminal", async () => {
		const f = fixture();
		const sp = f.world.space("sp1", f.repo);
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		await giveTower(f.ctx, false);
		const ctrlEnv = { ...f.ctx.env, AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: f.world.spaces[0].tabs[0].terminals[0] };
		const localCtx: Context = { ...f.ctx, env: ctrlEnv };
		const started = await runOp("new", { input: { id: "b1", title: "Local close", charter: "Test" } }, localCtx);
		expect(started).toContain("started b1");
		// Replace airport.db with corrupt bytes so openTickets fails.
		fs.writeFileSync(path.join(f.state, "airport.db"), "not-a-sqlite-db");
		const callsBefore = f.world.calls.filter(c => c[0] === "hc" && c[1] === "kill").length;
		await expect(runOp("close", { flight: "b1" }, localCtx)).rejects.toThrow();
		const callsAfter = f.world.calls.filter(c => c[0] === "hc" && c[1] === "kill").length;
		expect(callsAfter).toBe(callsBefore);
	});

	test("server-mode new refuses starting a flight in another repository and refuses plain-folder flights", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const otherRepo = path.join(path.dirname(f.repo), "other-repo");
		fs.mkdirSync(otherRepo, { recursive: true });
		await f.ctx.run(["git", "-C", otherRepo, "init", "-q", "-b", "main"]);
		await f.ctx.run(["git", "-C", otherRepo, "commit", "-q", "--allow-empty", "-m", "init"]);
		const sp = f.world.space("sp1", f.repo);
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);
		const ctrlCtx: Context = { ...ctx, env: { ...ctx.env, AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: f.world.spaces[0].tabs[0].terminals[0] } };
		await expect(runOp("new", { input: { id: "other1", title: "Other repo", charter: "Work", repo: otherRepo } }, ctrlCtx)).rejects.toThrow(
			"a tower works in its own folder",
		);

		// Plain-folder tower in server mode starts a flight in that folder without git worktree creation.
		const plainDir = path.join(path.dirname(f.repo), "plain-notes");
		fs.mkdirSync(plainDir, { recursive: true });
		const sp2 = f.world.space("sp2", plainDir);
		fs.mkdirSync(paths(f.state, "sp2").dir, { recursive: true });
		const plainStore = openProgramStore(ctx);
		try {
			await plainStore.saveController(
				"sp2",
				{ version: 2, space: "sp2", label: "plain-notes", folder: plainDir, spaceFolder: plainDir, flights: [] },
				{ terminal: sp2.tabs[0].terminals[0], tab: sp2.tabs[0].id, since: 1, launched: 1 },
			);
		} finally {
			plainStore.dispose();
		}
		const plainCtrlCtx: Context = { ...ctx, env: { ...ctx.env, AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp2", HC_TERMINAL_ID: sp2.tabs[0].terminals[0] } };
		// Plain-folder towers refuse `new` in server mode just as in the old path.
		await expect(runOp("new", { input: { id: "p1", title: "Plain folder flight", charter: "Notes" } }, plainCtrlCtx)).rejects.toThrow(
			"plain omp",
		);
	});

	test("addFlight, replaceFlight, and removeFlight rely on server expectedTerminal CAS 409 without pre-check", async () => {
		const srv = await startServer(mkHome());
		const { ctx } = await setupTower(srv);
		const store = openProgramStore(ctx);
		try {
			const tower = (await store.loadTower("sp1"))!;
			const flight = {
				id: "cas1",
				title: "CAS flight",
				charter: "Work",
				repo: { key: `${tower.folder}/.git`, label: tower.label, main: tower.folder },
				terminal: "t100",
				launched: 1000,
				copy: { path: `${tower.folder}-wt`, branch: "b-cas1", base: "main" },
			};
			await store.addFlight("sp1", flight);
			const listCalls: string[] = [];
			const originalFetch = globalThis.fetch;
			globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if ((init?.method ?? "GET") === "GET" && url.includes("/flights")) listCalls.push(url);
				return originalFetch(input, init);
			}) as typeof fetch;
			try {
				await expect(store.addFlight("sp1", flight)).rejects.toThrow("flight cas1 exists already");
				await expect(store.replaceFlight("sp1", { ...flight, terminal: "t200" }, "t-wrong")).rejects.toThrow(
					"flight cas1 was started by another command",
				);
				await expect(store.removeFlight("sp1", "cas1", "t-wrong")).rejects.toThrow(
					"flight cas1 was started or closed by another command",
				);
				expect(listCalls).toEqual([]);
			} finally {
				globalThis.fetch = originalFetch;
			}
			await store.replaceFlight("sp1", { ...flight, terminal: "t200" }, "t100");
			await store.removeFlight("sp1", "cas1", "t200");
		} finally {
			store.dispose();
		}
	});

	test("server-mode ticket view preserves promote/claim/note texts, take-over claims, release reason, done report, and close reason/text", async () => {
		const srv = await startServer(mkHome());
		const { f, ctx, f1, f2, f2Token, ctrl, pilot1, pilot2 } = await setupTwoFlightsForAssign(srv);
		const filed = await ctrl.tickets.create({
			place_key: f.repo,
			place_label: "alpha",
			title: "Full lifecycle text",
			body: "Original ticket body",
		});
		await ctrl.tickets.postUpdate(filed.id, { state: "ready", text: "priority for sprint" });
		await pilot1.tickets.postUpdate(filed.id, { state: "claimed", text: "starting work" });
		await ctrl.tickets.postUpdate(filed.id, { state: "claimed", text: "controller check-in" });
		await pilot1.tickets.postUpdate(filed.id, { state: "claimed", text: "still investigating race" });
		f.world.terminals.get(f1.terminal)!.state = "finished";
		await Promise.all([
			runOp("assign", { flight: f2.id, ticket: filed.id, text: "reassign to f2" }, ctx),
			ackNextDelivery(srv, f2Token, f2.terminal, "idle_started"),
		]);
		await pilot2.tickets.postUpdate(filed.id, { state: "claimed", text: "taking over from f1" });
		await pilot2.tickets.postUpdate(filed.id, { state: "ready", text: "blocked by infra" });
		await pilot1.tickets.postUpdate(filed.id, { state: "claimed", text: "resuming" });
		await pilot1.tickets.postUpdate(filed.id, { state: "done", text: "all tests green" });
		await ctrl.tickets.postUpdate(filed.id, { state: "closed", closed_as: "merged", text: "merged in pr#99" });

		const hostCtx: Context = {
			...ctx,
			env: { ...f.ctx.env, [SERVER_URL_FILE_ENV]: srv.urlFile, HC_TERMINAL_ID: f.world.spaces[0].tabs[0].terminals[0] },
		};
		const shown = await showTicket(hostCtx, filed.id);
		expect(shown).toContain("priority for sprint");
		expect(shown).toContain("starting work");
		expect(shown).toContain("note by controller");
		expect(shown).toContain("controller check-in");
		expect(shown).not.toContain("claimed by controller");
		// f1 claimed once at start and once on resume (not again on its note after the controller's note).
		expect(shown.match(/claimed by f1/g)?.length).toBe(2);
		expect(shown).toContain("note by f1");
		expect(shown).toContain("still investigating race");
		expect(shown).toContain("claimed by f2");
		expect(shown).toContain("taking over from f1");
		expect(shown).toContain("released by f2: blocked by infra");
		expect(shown).toContain("all tests green");
		expect(shown).toContain("reported done by f1");
		expect(shown).toContain("closed as merged by controller");
		expect(shown).toContain("merged in pr#99");
	}, ACK_TEST_TIMEOUT_MS);

	test("stopped assign withdraws pending assignment delivery by ticket_id as nothing delivered, and reports may have arrived once claimed", async () => {
		const srv = await startServer(mkHome());
		const { ctx, f2, pilot2, fileReady } = await setupTwoFlightsForAssign(srv);
		const pendingTicket = await fileReady("Stopped pending assign");
		const acPending = new AbortController();
		const pendingAssign = runOp("assign", { flight: "f2", ticket: pendingTicket.id, text: "will withdraw" }, { ...ctx, signal: acPending.signal });
		for (let i = 0; i < 40; i++) {
			const pending = await pilot2.deliveries.list(f2.terminal, "pending");
			if (pending.some(d => d.kind === "assignment")) break;
			await Bun.sleep(25);
		}
		acPending.abort();
		await expect(pendingAssign).rejects.toThrow("nothing was delivered");

		const claimedTicket = await fileReady("Stopped claimed assign");
		const acClaimed = new AbortController();
		const claimedAssign = runOp("assign", { flight: "f2", ticket: claimedTicket.id, text: "please claim" }, { ...ctx, signal: acClaimed.signal });
		for (let i = 0; i < 40; i++) {
			const pending = await pilot2.deliveries.list(f2.terminal, "pending");
			const hit = pending.find(d => d.kind === "assignment");
			if (hit) {
				await pilot2.deliveries.claim(hit.id);
				break;
			}
			await Bun.sleep(25);
		}
		acClaimed.abort();
		await expect(claimedAssign).rejects.toThrow("it may have arrived");
	});

	test("stopped send whose delivery lookup fails (pilot cannot list another terminal) reports may have arrived", async () => {
		const srv = await startServer(mkHome());
		const { f, ctx, f1, f2 } = await setupTwoFlightsForAssign(srv);
		const f1Token = path.join(paths(f.state, "sp1").dir, "flight-f1.token");
		const pilotCtx: Context = {
			...ctx,
			env: {
				...f.ctx.env,
				[SERVER_URL_FILE_ENV]: srv.urlFile,
				[TOKEN_FILE_ENV]: f1Token,
				AIRPORT_ROLE: "flight",
				AIRPORT_SPACE: "sp1",
				AIRPORT_FLIGHT: "f1",
			},
		};
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const ac = new AbortController();
		const sending = runOp("send", { flight: "f2", text: "pilot-to-pilot stop" }, { ...pilotCtx, signal: ac.signal });
		for (let i = 0; i < 40; i++) {
			const pending = await admin.deliveries.list(f2.terminal, "pending");
			if (pending.some(d => d.payload === "pilot-to-pilot stop")) break;
			await Bun.sleep(25);
		}
		ac.abort();
		await expect(sending).rejects.toThrow("it may have arrived");
		void f1;
	});

	test("assign allows reassigning a blocked ticket whose holder's session ended", async () => {
		const srv = await startServer(mkHome());
		const { f, ctx, f1, f2, f2Token, pilot1, fileReady } = await setupTwoFlightsForAssign(srv);
		const filed = await fileReady("Blocked ended holder");
		await pilot1.tickets.postUpdate(filed.id, { state: "claimed", text: "taking" });
		await pilot1.tickets.postUpdate(filed.id, { state: "blocked", text: "stuck" });
		f.world.terminals.get(f1.terminal)!.state = "finished";

		const [out] = await Promise.all([
			runOp("assign", { flight: "f2", ticket: filed.id, text: "unblock" }, ctx),
			ackNextDelivery(srv, f2Token, f2.terminal, "idle_started"),
		]);
		expect(out).toBe(`assigned #${filed.id} to f2`);
	}, ACK_TEST_TIMEOUT_MS);

	test("half-way launch failure revokes minted pilot token (401) and leaves no flight stored", async () => {
		const srv = await startServer(mkHome());
		const { ctx } = await setupTower(srv);
		let mintedSecret = "";
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const res = await originalFetch(input, init);
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if ((init?.method ?? "GET") === "POST" && url.endsWith("/api/v1/tokens") && res.ok) {
				const body = (await res.clone().json()) as { token_file: string };
				mintedSecret = fs.readFileSync(body.token_file, "utf8").trim();
			}
			return res;
		}) as typeof fetch;
		const failingCtx: Context = {
			...ctx,
			run: async (cmd, opts) => {
				if (cmd[0] === "hc" && cmd[1] === "wait") {
					return { code: 0, stdout: JSON.stringify({ reason: "exit", exit_code: 1 }), stderr: "" };
				}
				return ctx.run(cmd, opts);
			},
		};
		try {
			await expect(runOp("new", { input: { id: "fail1", title: "Fails early", charter: "Work" } }, failingCtx)).rejects.toThrow("did not start");
		} finally {
			globalThis.fetch = originalFetch;
		}
		expect(mintedSecret.length).toBeGreaterThan(0);
		const res = await fetch(`${srv.url}/api/v1/towers/sp1`, { headers: { authorization: `Bearer ${mintedSecret}` } });
		expect(res.status).toBe(401);
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		expect(await admin.agents.listFlights("sp1")).toEqual([]);
	});

	test("close after reassign from an ended holder releases only its other held ticket and keeps the new assignment, and status after reassign keeps it too", async () => {
		const srv = await startServer(mkHome());
		const { f, ctx, f1, f2, f2Token, pilot1, pilot2, ctrl, fileReady } = await setupTwoFlightsForAssign(srv);
		const held = await fileReady("Held at close");
		const reassigned = await fileReady("Reassigned before close");
		await pilot1.tickets.postUpdate(held.id, { state: "claimed", text: "holding" });
		await pilot1.tickets.postUpdate(reassigned.id, { state: "claimed", text: "holding too" });
		f.world.terminals.get(f1.terminal)!.state = "finished";

		await Promise.all([
			runOp("assign", { flight: "f2", ticket: reassigned.id, text: "take over" }, ctx),
			ackNextDelivery(srv, f2Token, f2.terminal, "idle_started"),
		]);
		// Close ended f1 directly with no status before it: held returns to the queue while reassigned keeps f2's assignment.
		const closedOut = await runOp("close", { flight: "f1" }, ctx);
		expect(closedOut).toContain(`Back in the queue: #${held.id}`);
		expect((await ctrl.tickets.get(held.id)).ticket.state).toBe("ready");
		expect((await ctrl.tickets.get(reassigned.id)).ticket.assigned_to).toBe(f2.terminal);
		// Status on an ended flight whose held ticket was reassigned also releases only its other held ticket.
		const f2Held = await fileReady("Held by f2 before status");
		await pilot2.tickets.postUpdate(f2Held.id, { state: "claimed", text: "f2 holding" });
		const f3Out = await runOp("new", { input: { id: "f3", title: "Third", charter: "Work" } }, ctx);
		expect(f3Out).toContain("started f3");
		const f3Token = path.join(paths(f.state, "sp1").dir, "flight-f3.token");
		const store = openProgramStore(ctx);
		const f3 = (await store.loadTower("sp1"))!.flights.find(fl => fl.id === "f3")!;
		store.dispose();
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		await admin.agents.registerSession("sp1", { key: `sp1/f3@${f3.terminal}`, terminal: f3.terminal });
		await admin.agents.updateSession("sp1", `sp1/f3@${f3.terminal}`, { terminal: f3.terminal, worktree: f3.copy.path });
		await pilot2.tickets.postUpdate(reassigned.id, { state: "claimed", text: "f2 took over" });
		f.world.terminals.get(f2.terminal)!.state = "finished";
		await Promise.all([
			runOp("assign", { flight: "f3", ticket: reassigned.id, text: "take over from f2" }, ctx),
			ackNextDelivery(srv, f3Token, f3.terminal, "idle_started"),
		]);
		await runOp("status", { json: false, withText: false }, ctx);
		expect((await ctrl.tickets.get(f2Held.id)).ticket.state).toBe("ready");
		expect((await ctrl.tickets.get(reassigned.id)).ticket.assigned_to).toBe(f3.terminal);
	}, ACK_TEST_TIMEOUT_MS);

	test("flightplan answer refused by server surfaces the refusal text, leaves the plan unchanged, and creates no delivery", async () => {
		const srv = await startServer(mkHome());
		const { ctx, f1, pilot1 } = await setupTwoFlightsForAssign(srv);
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		await admin.agents.registerSession("sp1", { key: `sp1/f1@${f1.terminal}`, terminal: f1.terminal });
		await admin.agents.updateSession("sp1", `sp1/f1@${f1.terminal}`, { terminal: f1.terminal, worktree: f1.copy.path, omp_session_id: "omp-plan-refuse" });
		await pilot1.plans.create({
			omp_session_id: "omp-plan-refuse",
			objectives: ["Do work"],
			tickets: [],
			base: "main",
			steps: [
				{ id: "build", kind: "build", goal: "Build it", criteria: ["Passes"] },
				{ id: "review", kind: "review", goal: "Review it", criteria: [] },
			],
		});
		await expect(
			runOp("flightplan", { flight: "f1", plan: { op: "continue", holds: 99, words: "go ahead" } }, ctx),
		).rejects.toThrow(/not held|hold/i);
		const after = await pilot1.plans.getBySession("omp-plan-refuse");
		expect(after?.state).toBe("active");
		expect(after?.holds).toBe(0);
		expect(await admin.deliveries.list(f1.terminal, "pending")).toEqual([]);
	});

	test("own-place rule in server mode excludes another place even when a tower flight names it, and refuses assign", async () => {
		const srv = await startServer(mkHome());
		const { f, ctx, f2, fileReady } = await setupTwoFlightsForAssign(srv);
		const own = await fileReady("Own place ticket");
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		// Add a flight record in beta so the local multi-place rule WOULD include beta in status and ticket views.
		await admin.agents.upsertFlight("sp1", "f-beta", {
			id: "f-beta",
			title: "Other place flight",
			charter: "Work",
			terminal: "t999",
			launched: 1000,
			repo: { key: "/other/repo/.git", label: "beta", main: "/other/repo" },
			copy: { path: "/other/repo-wt", branch: "b-beta", base: "main" },
		});
		const other = await admin.tickets.create({
			place_key: "/other/repo",
			place_label: "beta",
			title: "Other place ticket",
			body: "Body",
		});
		await admin.tickets.postUpdate(other.id, { state: "ready", text: "ready" });

		const statusOut = await runOp("status", { json: true, withText: true }, ctx);
		const parsed = JSON.parse(statusOut) as { repos: { key: string }[]; text: string };
		expect(parsed.repos.map(r => r.key)).toEqual([f.repo]);
		expect(parsed.text).not.toContain("Other place ticket");
		const hostCtx: Context = {
			...ctx,
			env: { ...f.ctx.env, [SERVER_URL_FILE_ENV]: srv.urlFile, HC_TERMINAL_ID: f.world.spaces[0].tabs[0].terminals[0] },
		};
		const listed = await listTickets(hostCtx, false);
		expect(listed).toContain("Own place ticket");
		expect(listed).not.toContain("Other place ticket");

		await expect(runOp("assign", { flight: f2.id, ticket: other.id, text: "nope" }, ctx)).rejects.toThrow("is in another place");
		void own;
	});

	test("server-mode status reads done-by from the latest done update (not holder) and assign hands a done ticket to another flight or sends it back", async () => {
		const srv = await startServer(mkHome());
		const { ctx, f1, f2, f1Token, f2Token, pilot1, pilot2, ctrl, key2, fileReady } = await setupTwoFlightsForAssign(srv);
		const ticket = await fileReady("Done ticket in server mode");
		await pilot1.tickets.postUpdate(ticket.id, { state: "claimed", text: "working" });
		await pilot1.tickets.postUpdate(ticket.id, { state: "done", text: "finished" });
		// A controller note after done must not hide who reported done.
		await ctrl.tickets.postUpdate(ticket.id, { state: "done", text: "controller review note" });

		const statusText = await runOp("status", {}, ctx);
		expect(statusText).not.toContain(`holds: #${ticket.id} done`);
		expect(statusText).toContain(`done: #${ticket.id} (${f1.id})`);

		// Sending back to the reporting flight uses the done update author, and assigning to another flight works without closing f1.
		const [sentBack] = await Promise.all([
			runOp("assign", { flight: f1.id, ticket: ticket.id, text: "please tweak" }, ctx),
			ackNextDelivery(srv, f1Token, f1.terminal, "idle_started"),
		]);
		expect(sentBack).toBe(`sent #${ticket.id} back to ${f1.id}`);
		const [assignedOther] = await Promise.all([
			runOp("assign", { flight: f2.id, ticket: ticket.id, text: "take over" }, ctx),
			ackNextDelivery(srv, f2Token, f2.terminal, "idle_started"),
		]);
		expect(assignedOther).toBe(
			`assigned #${ticket.id} to ${f2.id}; it was assigned to ${f1.id} too, which has not claimed it: tell its pilot with \`flight send\``,
		);
		const claimed = await pilot2.tickets.postUpdate(ticket.id, { state: "claimed", text: "picking up" });
		expect(claimed.ticket.holder).toBe(key2);

		// Second done update by f2 becomes the latest done author for both status and assign send-back.
		await pilot2.tickets.postUpdate(ticket.id, { state: "done", text: "second finish" });
		expect(await runOp("status", {}, ctx)).toContain(`done: #${ticket.id} (${f2.id})`);
		const [sentBackF2] = await Promise.all([
			runOp("assign", { flight: f2.id, ticket: ticket.id, text: "tweak f2" }, ctx),
			ackNextDelivery(srv, f2Token, f2.terminal, "idle_started"),
		]);
		expect(sentBackF2).toBe(`sent #${ticket.id} back to ${f2.id}`);
		const [assignedF1] = await Promise.all([
			runOp("assign", { flight: f1.id, ticket: ticket.id, text: "hand to f1" }, ctx),
			ackNextDelivery(srv, f1Token, f1.terminal, "idle_started"),
		]);
		expect(assignedF1).toBe(
			`assigned #${ticket.id} to ${f1.id}; it was assigned to ${f2.id} too, which has not claimed it: tell its pilot with \`flight send\``,
		);

		// Closing f2 leaves its done ticket open, so f2's name stays reserved in `new`.
		await runOp("close", { flight: f2.id }, ctx);
		await expect(runOp("new", { input: { id: f2.id, title: "Reuse name", charter: "Work" } }, ctx)).rejects.toThrow("still holds open tickets");
	});

	test("a tower opened via a symlink to a nested git folder gets the realpath folder as place_key and passes it as AIRPORT_REPO on flight launch", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const nested = path.join(f.repo, "packages", "app");
		fs.mkdirSync(nested, { recursive: true });
		const repoLink = path.join(path.dirname(f.repo), "repo-link");
		fs.symlinkSync(f.repo, repoLink);
		const sp = f.world.space("sp1", path.join(repoLink, "packages", "app"));
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		const baseCtx = serverCtx(f.ctx, srv, { AIRPORT_SPACE: "sp1" });
		await giveTower(baseCtx, false);

		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const tower = await admin.agents.getTower("sp1");
		expect(tower.place_key).toBe(nested);
		const ctrlTerm = f.world.spaces[0].tabs[0].terminals[0];
		const ctrlToken = path.join(paths(f.state, "sp1").dir, "controller.token");
		const ctx: Context = {
			...f.ctx,
			env: {
				...f.ctx.env,
				[SERVER_URL_FILE_ENV]: srv.urlFile,
				[TOKEN_FILE_ENV]: ctrlToken,
				AIRPORT_ROLE: "controller",
				AIRPORT_SPACE: "sp1",
				HC_TERMINAL_ID: ctrlTerm,
			},
		};
		await runOp("new", { input: { id: "f1", title: "Nested flight", charter: "Work." } }, ctx);
		const runCmd = f.world.calls.find(c => c[0] === "hc" && c[1] === "run");
		expect(runCmd).toBeDefined();
		const zero = runCmd!.indexOf("flight");
		expect(zero).toBeGreaterThan(-1);
		expect(runCmd![zero + 7]).toBe(nested);
	});

	test("a nested-folder tower refuses a new flight whose --repo names a different folder in the same repository", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const appDir = path.join(f.repo, "packages", "app");
		const otherDir = path.join(f.repo, "packages", "other");
		fs.mkdirSync(appDir, { recursive: true });
		fs.mkdirSync(otherDir, { recursive: true });
		const sp = f.world.space("sp-nested-refuse", appDir);
		f.world.shown = { space: "sp-nested-refuse", tab: sp.tabs[0].id };
		const ctx = serverCtx(f.ctx, srv, { AIRPORT_SPACE: "sp-nested-refuse", HC_TERMINAL_ID: sp.tabs[0].terminals[0] });
		await giveTower(ctx, false);
		await expect(runOp("new", { input: { id: "f1", title: "Other", charter: "Work.", repo: otherDir } }, ctx)).rejects.toThrow("a tower works in its own folder");
	});

	test("status in server mode renders the tower's queue section when zero open tickets exist", async () => {
		const srv = await startServer(mkHome());
		const { ctx } = await setupTower(srv);
		const text = await runOp("status", {}, ctx);
		expect(text).toContain("Queue of alpha\nready: none\nnew: none\ndone: none");
		expect(text.split("\n")[0]).toEndWith(", server unknown");
	});

	test("status shortens a full server commit to seven characters and omits the suffix when serverCommit returns undefined", async () => {
		const srv = await startServer(mkHome());
		const { ctx } = await setupTower(srv);
		const realStore = openProgramStore(ctx);
		const tower = (await realStore.loadTower("sp1"))!;
		try {
			const full = await status(ctx, tower, { ...realStore, serverCommit: async () => "0123456789abcdef" }, false, false);
			expect(full.split("\n")[0]).toEndWith(", server 0123456");
			const missing = await status(ctx, tower, { ...realStore, serverCommit: async () => undefined }, false, false);
			expect(missing.split("\n")[0]).not.toContain(", server ");
		} finally {
			realStore.dispose();
		}
	});

	test("ProgramStore.serverCommit resolves undefined without throwing on a legacy health body or unreachable server", async () => {
		const standIn = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response(JSON.stringify({ status: "ok" }), { status: 200 }),
		});
		const f = fixture();
		const store = openProgramStore({ home: f.ctx.home, env: { [SERVER_URL_ENV]: `http://127.0.0.1:${standIn.port}`, AIRPORT_SERVER_HOME: mkHome() } });
		try {
			expect(await store.serverCommit()).toBeUndefined();
			standIn.stop(true);
			expect(await store.serverCommit()).toBeUndefined();
		} finally {
			standIn.stop(true);
			store.dispose();
		}
	}, 15_000);

	test("status in server mode uses the tower's immutable server place_key even when space_folder differs", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const sp = f.world.space("sp-custom", f.repo);
		f.world.shown = { space: "sp-custom", tab: sp.tabs[0].id };
		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		await admin.agents.createTower({
			id: "sp-custom",
			place_key: "/work/immutable-place",
			place_path: "/work/immutable-place",
			repo_label: "custom",
			controller_terminal_key: "controller:sp-custom",
		});
		await admin.agents.updateTower("sp-custom", {
			label: "custom",
			folder: "/work/different-folder",
			space_folder: "/work/different-folder",
		});
		await admin.tickets.create({
			place_key: "/work/immutable-place",
			place_label: "custom",
			title: "Pinned place ticket",
			body: "Body",
		});
		const customCtx = serverCtx(f.ctx, srv, { AIRPORT_SPACE: "sp-custom", HC_TERMINAL_ID: sp.tabs[0].terminals[0] });
		const text = await runOp("status", {}, customCtx);
		expect(text).toContain("new: #1");
	});

	test("a nested-folder tower in server mode starts flights in the matching subfolder and status agrees on the worktree root", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const committedSub = path.join(f.repo, "areas", "team-a");
		fs.mkdirSync(committedSub, { recursive: true });
		fs.writeFileSync(path.join(committedSub, "README.md"), "team-a\n");
		await f.ctx.run(["git", "-C", f.repo, "add", "areas/team-a/README.md"]);
		await f.ctx.run(["git", "-C", f.repo, "commit", "-m", "add team-a"]);
		const sp = f.world.space("sp-nested", committedSub);
		f.world.shown = { space: "sp-nested", tab: sp.tabs[0].id };
		const baseCtx = serverCtx(f.ctx, srv, { AIRPORT_SPACE: "sp-nested" });
		await giveTower(baseCtx, false);
		const ctrlTerm = f.world.spaces[0].tabs[0].terminals[0];
		const ctrlToken = path.join(paths(f.state, "sp-nested").dir, "controller.token");
		const ctx: Context = {
			...f.ctx,
			env: { ...f.ctx.env, [SERVER_URL_FILE_ENV]: srv.urlFile, [TOKEN_FILE_ENV]: ctrlToken, AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp-nested", HC_TERMINAL_ID: ctrlTerm },
		};

		await runOp("new", { input: { id: "f1", title: "Nested work", charter: "Work in team-a." } }, ctx);
		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const [created] = await admin.agents.listFlights("sp-nested");
		const runCmd = f.world.calls.find(c => c[0] === "hc" && c[1] === "run")!;
		expect(runCmd[runCmd.indexOf("--cwd") + 1]).toBe(path.join(created.copy.path, "areas", "team-a"));

		const pilot = createClient({ baseUrl: srv.url, tokenFile: path.join(paths(f.state, "sp-nested").dir, "flight-f1.token") });
		const key1 = sessionName("sp-nested", "f1", created.terminal);
		await pilot.agents.registerSession("sp-nested", { key: key1, terminal: created.terminal });
		await pilot.agents.updateSession("sp-nested", key1, { terminal: created.terminal, worktree: path.join(created.copy.path, "areas", "team-a") });
		f.world.terminals.get(created.terminal)!.status = { app: "omp", state: "idle" };

		const parsed = JSON.parse(await runOp("status", { json: true, withText: true }, ctx));
		expect(parsed.flights[0].worktree).toBe(fs.realpathSync(created.copy.path));
		expect(parsed.flights[0].condition).toBeUndefined();
		expect(parsed.text).not.toContain("worktree ");

		// An untracked subfolder that does not exist in the working copy falls back to the worktree root.
		const untrackedSub = path.join(f.repo, "local-only");
		fs.mkdirSync(untrackedSub, { recursive: true });
		const sp2 = f.world.space("sp-untracked", untrackedSub);
		f.world.shown = { space: "sp-untracked", tab: sp2.tabs[0].id };
		await giveTower(serverCtx(f.ctx, srv, { AIRPORT_SPACE: "sp-untracked" }), false);
		const ctrlTerm2 = f.world.spaces[1].tabs[0].terminals[0];
		const ctrlToken2 = path.join(paths(f.state, "sp-untracked").dir, "controller.token");
		const ctx2: Context = {
			...f.ctx,
			env: { ...f.ctx.env, [SERVER_URL_FILE_ENV]: srv.urlFile, [TOKEN_FILE_ENV]: ctrlToken2, AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp-untracked", HC_TERMINAL_ID: ctrlTerm2 },
		};
		await runOp("new", { input: { id: "f2", title: "Fallback work", charter: "Fallback to copy root." } }, ctx2);
		const [created2] = await admin.agents.listFlights("sp-untracked");
		const runCmd2 = f.world.calls.filter(c => c[0] === "hc" && c[1] === "run").at(-1)!;
		expect(runCmd2[runCmd2.indexOf("--cwd") + 1]).toBe(created2.copy.path);
	});

	test("server-mode new, start, and status use server place settings for sparse copies, giveTower refuses a plain folder, and new fails with server_older on 404", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const wtRoot = path.join(path.dirname(f.repo), "custom-wt");
		const sparseRepo = path.join(path.dirname(f.repo), "sparse-repo");
		fs.mkdirSync(wtRoot, { recursive: true });
		for (const rel of ["areas/team-a", "areas/team-b", "tools/meta"]) fs.mkdirSync(path.join(f.repo, rel), { recursive: true });
		fs.writeFileSync(path.join(f.repo, "areas/team-a/a.txt"), "a\n");
		fs.writeFileSync(path.join(f.repo, "areas/team-b/b.txt"), "b\n");
		fs.writeFileSync(path.join(f.repo, "tools/meta/cfg.yml"), "ok: true\n");
		await spawnRun(["git", "-C", f.repo, "add", "-A"]);
		await spawnRun(["git", "-C", f.repo, "commit", "-m", "add sparse layout"]);
		await spawnRun(["git", "clone", "--no-checkout", f.repo, sparseRepo]);
		await spawnRun(["git", "-C", sparseRepo, "sparse-checkout", "init", "--cone"]);
		await spawnRun(["git", "-C", sparseRepo, "sparse-checkout", "set", "areas/team-a", "areas/team-b", "tools/meta"]);
		await spawnRun(["git", "-C", sparseRepo, "checkout", "main"]);
		const teamA = fs.realpathSync(path.join(sparseRepo, "areas/team-a"));
		const sparseReal = fs.realpathSync(sparseRepo);

		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		await admin.places.set({
			folder: sparseReal,
			worktree_folder: fs.realpathSync(wtRoot),
			extra_paths: ["tools/meta"],
			setup_command: 'echo "$AIRPORT_FLIGHT" > .setup-ok',
		});

		const runWithShell: Context["run"] = (cmd, opts) => (cmd[0] === "/bin/sh" ? spawnRun(cmd, opts) : f.ctx.run(cmd, opts));
		const sp = f.world.space("sp-sparse", teamA);
		f.world.shown = { space: "sp-sparse", tab: sp.tabs[0].id };
		await giveTower(serverCtx({ ...f.ctx, shell: "/bin/sh", run: runWithShell }, srv, { AIRPORT_SPACE: "sp-sparse" }), false);
		const ctrlTerm = f.world.spaces[0].tabs[0].terminals[0];
		const ctrlToken = path.join(paths(f.state, "sp-sparse").dir, "controller.token");
		const ctx: Context = {
			...f.ctx,
			shell: "/bin/sh",
			run: runWithShell,
			env: { ...f.ctx.env, [SERVER_URL_FILE_ENV]: srv.urlFile, [TOKEN_FILE_ENV]: ctrlToken, AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp-sparse", HC_TERMINAL_ID: ctrlTerm },
		};

		await runOp("new", { input: { id: "f1", title: "Sparse work", charter: "Build in team-a." } }, ctx);
		const [created] = await admin.agents.listFlights("sp-sparse");
		expect(created.copy).toMatchObject({ kind: "partial", subfolder: "areas/team-a" });
		expect(path.dirname(created.copy.path)).toBe(fs.realpathSync(wtRoot));
		expect(fs.readFileSync(path.join(created.copy.path, ".setup-ok"), "utf8").trim()).toBe("f1");
		expect(fs.existsSync(path.join(created.copy.path, "tools/meta/cfg.yml"))).toBe(true);
		expect(fs.existsSync(path.join(created.copy.path, "areas/team-b"))).toBe(false);

		const statusOut = await runOp("status", {}, ctx);
		expect(statusOut).toContain(`Place settings from ${sparseReal}: worktree folder ${fs.realpathSync(wtRoot)}, extra paths tools/meta, setup command set`);
		expect(statusOut).toContain(`working copy ${created.copy.path} (partial), branch ${created.copy.branch}, subfolder areas/team-a`);

		// Deleting the copy and running `start` remakes a partial copy with the same place settings.
		fs.rmSync(created.copy.path, { recursive: true, force: true });
		f.world.terminals.get(created.terminal)!.state = "finished";
		await runOp("start", { flight: "f1" }, ctx);
		const [restarted] = await admin.agents.listFlights("sp-sparse");
		expect(restarted.copy.path).not.toBe(created.copy.path);
		expect(restarted.copy).toMatchObject({ kind: "partial", subfolder: "areas/team-a" });
		expect(path.dirname(restarted.copy.path)).toBe(fs.realpathSync(wtRoot));
		expect(fs.readFileSync(path.join(restarted.copy.path, ".setup-ok"), "utf8").trim()).toBe("f1");

		// A plain folder is refused by giveTower and `new` (both default and explicit `repo`).
		const realPlain = fs.realpathSync(f.plain);
		const spPlain = f.world.space("sp-plain", f.plain);
		f.world.shown = { space: "sp-plain", tab: spPlain.tabs[0].id };
		const plainMsg = await giveTower(serverCtx(f.ctx, srv, { AIRPORT_SPACE: "sp-plain" }), false);
		expect(plainMsg).toContain("is plain omp, not an airport");
		await admin.agents.createTower({ id: "sp-plain", place_key: realPlain, place_path: realPlain });
		const plainCtx = serverCtx(f.ctx, srv, { AIRPORT_SPACE: "sp-plain", AIRPORT_ROLE: "controller", HC_TERMINAL_ID: spPlain.tabs[0].terminals[0] });
		for (const repo of [undefined, realPlain]) {
			const err = await runOp("new", { input: { id: "f-plain", title: "Plain", charter: "Should fail.", ...(repo ? { repo } : {}) } }, plainCtx)
				.then(() => "")
				.catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
			expect(err).toContain("is plain omp, not an airport");
		}

		// Older server answering 404 on /api/v1/places/resolve fails `new` with SERVER_OLDER_MESSAGE, while `status` ignores 404 and surfaces 500 (R8).
		let resolveStatus = 404;
		const proxy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				const u = new URL(req.url);
				if (u.pathname === "/api/v1/places/resolve") return new Response("err", { status: resolveStatus });
				return fetch(`${srv.url}${u.pathname}${u.search}`, { method: req.method, headers: req.headers, body: req.body });
			},
		});
		try {
			const olderCtx: Context = {
				...ctx,
				env: { ...ctx.env, [SERVER_URL_FILE_ENV]: undefined, [SERVER_URL_ENV]: `http://127.0.0.1:${proxy.port}`, [ADMIN_TOKEN_FILE_ENV]: srv.humanTokenFile },
			};
			await expect(runOp("new", { input: { id: "f2", title: "Older server", charter: "Should fail." } }, olderCtx)).rejects.toThrow(SERVER_OLDER_MESSAGE);
			const olderStatus = await runOp("status", {}, olderCtx);
			expect(olderStatus).not.toContain("Place settings");
			resolveStatus = 500;
			await expect(runOp("status", {}, olderCtx)).rejects.toThrow();
		} finally {
			proxy.stop(true);
		}
	});
});
