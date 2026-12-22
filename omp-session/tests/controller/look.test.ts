/**
 * Tests of the controller's pushed-inbox notifier (`look.ts` + `register.ts`):
 * zero polling timers, real-server `inbox_unread_updated` count-only pushes, busy deferral + `afterTurn`,
 * total-0 cancellation, and `flight watch` mute/unmute.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { unreadLine } from "../../controller/updates.ts";
import { AFTER_TURN_MS } from "../../shared/turns.ts";
import { ALPHA, CONTROLLER_ENV, boot, closeRigs, type Rig } from "../../../testing/extension-rig.ts";

afterEach(closeRigs);
afterAll(closeRigs);
const pilotClient = async (rig: Rig, flightId = "a", terminal = "t7") => {
	const srv = rig.server!;
	const mint = await srv.admin.http.mintToken({ role: "pilot", tower_id: rig.space, flight_id: flightId, terminal_key: terminal });
	return createClient({ baseUrl: srv.running.url, tokenFile: mint.token_file });
};

const waitFor = async (predicate: () => boolean, timeoutMs = 4000): Promise<void> => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(20);
	}
	throw new Error("timed out waiting for controller inbox push");
};

const waitForLive = async (rig: Rig): Promise<void> => {
	const admin = rig.server!.admin.agents;
	const deadline = Date.now() + 4000;
	while (Date.now() < deadline) {
		const row = (await admin.listSessions(rig.space, `controller:${rig.space}`)).find(r => r.key === `controller:${rig.space}`);
		if (row?.presence === "live") return;
		await Bun.sleep(20);
	}
	throw new Error("controller SSE stream did not become live");
};

describe("the controller's pushed inbox notifier", () => {
	test("starts zero polling timers at session_start and after flight watch, and delivers a compact count-only line on server inbox_unread_updated with zero item text", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		// Zero interval timers at start and after flight watch.
		expect(controller.timers).toEqual([]);
		expect(await controller.run("flight", { op: "watch", seconds: 10 })).toEqual({ text: "pushed notices are on" });
		expect(controller.timers).toEqual([]);

		// A pilot files a ticket and posts a board message; pushed line carries ONLY the count, zero item text.
		const pilot = await pilotClient(controller);
		const ticket = await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Secret ticket title XYZ", body: "Secret body" });
		await waitFor(() => controller.sent.length === 1);
		expect(controller.sent).toEqual([[unreadLine(1), { attribution: "agent" }]]);
		const [pushed] = controller.sent[0];
		expect(pushed).not.toContain("Secret ticket title XYZ");
		expect(pushed).not.toContain(`#${ticket.id}`);
		expect(pushed).not.toContain("flight a");

		// A pilot message with distinct secret text pushes count 2 with zero message text.
		await pilot.messageBoard.createTopic(controller.space, { title: "Question", text: "secret pilot body 999" });
		await waitFor(() => controller.sent.length === 2);
		expect(controller.sent[1]).toEqual([unreadLine(2), { attribution: "agent" }]);
		expect(controller.sent[1][0]).not.toContain("secret pilot body 999");
	});

	test("defers pushes received while busy until AFTER_TURN_MS after terminal agent_end, cancels when total drops to 0 or on shutdown, and ignores non-terminal agent_end", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		// Busy controller receives zero pushes mid-turn.
		controller.idle = () => false;
		const pilot = await pilotClient(controller);
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "First", body: "b" });
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Second", body: "b" });
		await Bun.sleep(150); // Let SSE inbox_unread_updated(2) arrive while busy.
		expect(controller.sent).toEqual([]);

		// Non-terminal agent_end arms no timer.
		await controller.fire("agent_end", { willContinue: true });
		expect(controller.delayed.filter(t => !t.cleared)).toEqual([]);

		// Terminal agent_end arms one AFTER_TURN_MS timeout; if a new turn started before it fires (idle=false), it sends nothing.
		await controller.fire("agent_end", { willContinue: false });
		const armedBusy = controller.delayed.filter(t => !t.cleared);
		expect(armedBusy).toHaveLength(1);
		expect(armedBusy[0].ms).toBe(AFTER_TURN_MS);
		await armedBusy[0].run();
		expect(controller.sent).toEqual([]);

		// Next terminal agent_end when idle sends unreadLine(2).
		const beforeIdle = controller.delayed.length;
		await controller.fire("agent_end", { willContinue: false });
		expect(controller.delayed).toHaveLength(beforeIdle + 1);
		controller.idle = () => true;
		await controller.delayed.at(-1)!.run();
		expect(controller.sent).toEqual([[unreadLine(2), { attribution: "agent" }]]);

		// Full flight updates read clears the armed timer directly via clearPending (even with the SSE stream closed / no zero push).
		controller.idle = () => false;
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Third", body: "b" });
		await Bun.sleep(150); // Let SSE inbox_unread_updated(3) arrive while busy.
		const before2 = controller.delayed.length;
		await controller.fire("agent_end", { willContinue: false });
		expect(controller.delayed).toHaveLength(before2 + 1);
		const armed2 = controller.delayed.at(-1)!;
		// Block /api/v1/events and drop any SSE zero push by reading updates synchronously while checking armed2.cleared immediately.
		let clearedBeforeReturn = false;
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/events")) return new Response("", { status: 503 });
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			// Close the stream via a non-tui session_start? Simpler: shutdown closes stream, or verify clearPending ran synchronously on /inbox/read.
			await controller.run("flight", { op: "updates" });
			clearedBeforeReturn = armed2.cleared;
		} finally {
			globalThis.fetch = realFetch;
		}
		expect(clearedBeforeReturn).toBe(true);
		controller.idle = () => true;
		expect(controller.sent).toHaveLength(1);
		// session_shutdown clears any armed afterTurn timer.
		controller.idle = () => false;
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Fourth", body: "b" });
		await Bun.sleep(150);
		const before3 = controller.delayed.length;
		await controller.fire("agent_end", { willContinue: false });
		expect(controller.delayed).toHaveLength(before3 + 1);
		const armed3 = controller.delayed.at(-1)!;
		await controller.fire("session_shutdown");
		expect(armed3.cleared).toBe(true);
	});

	test("flight watch 0 mutes pushed unread notices and watch 5 re-enables them", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);

		// Mute with watch 0.
		expect(await controller.run("flight", { op: "watch", seconds: 0 })).toEqual({ text: "pushed notices are off" });
		const pilot = await pilotClient(controller);
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Muted", body: "b" });
		await Bun.sleep(150); // Confirm no push while muted.
		expect(controller.sent).toEqual([]);

		// Re-enable with watch 5; unmuting immediately surfaces the already-unread item without waiting for another change.
		expect(await controller.run("flight", { op: "watch", seconds: 5 })).toEqual({ text: "pushed notices are on" });
		await waitFor(() => controller.sent.length === 1);
		expect(controller.sent[0]).toEqual([unreadLine(1), { attribution: "agent" }]);

		// Firing the 60 s footer/repair tick while healthy opens ZERO new /api/v1/events connections (guards streamHealthy).
		let eventOpens = 0;
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/events")) eventOpens++;
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			for (const timer of controller.footer) await timer.run();
			await Bun.sleep(100);
			expect(eventOpens).toBe(0);
			expect(controller.sent).toHaveLength(1);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("busy push updates pendingCount even when equal to last notified count, and reconnect does not re-send an unchanged count", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		// 6 tickets while idle -> notifiedCount = 6; busy partial updates reads 5 leaving 1; 5 more filed -> afterTurn sends 6 (not stale 5).
		for (let i = 0; i < 6; i++) {
			await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: `Init ${i}`, body: "b" });
		}
		await waitFor(() => controller.sent.some(m => m[0] === unreadLine(6)));
		controller.idle = () => false;
		await controller.run("flight", { op: "updates" });
		for (let i = 0; i < 5; i++) {
			await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: `More ${i}`, body: "b" });
		}
		await Bun.sleep(150);
		const before = controller.delayed.length;
		await controller.fire("agent_end", { willContinue: false });
		expect(controller.delayed).toHaveLength(before + 1);
		controller.idle = () => true;
		const sentBefore = controller.sent.length;
		await controller.delayed.at(-1)!.run();
		expect(controller.sent[sentBefore]).toEqual([unreadLine(6), { attribution: "agent" }]);

		// Reconnect: (a) unchanged 3-count tuple does not duplicate, (b) foreign tower_id sends nothing,
		// (c) changed 3-count tuple with the same total DOES notify, (d) resync frame refreshes from /inbox.
		const countBeforeReconnect = controller.sent.length;
		const realFetch = globalThis.fetch;
		let injected = false;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/events") && !injected) {
				injected = true;
				const frames = [
					`event: inbox_unread_updated\ndata: ${JSON.stringify({ type: "inbox_unread_updated", data: { tower_id: controller.space, total: 6, updates: 6, messages: 0, conditions: 0 } })}\n\n`,
					`event: inbox_unread_updated\ndata: ${JSON.stringify({ type: "inbox_unread_updated", data: { tower_id: "other", total: 9, updates: 9, messages: 0, conditions: 0 } })}\n\n`,
					`event: inbox_unread_updated\ndata: ${JSON.stringify({ type: "inbox_unread_updated", data: { tower_id: controller.space, total: 6, updates: 5, messages: 1, conditions: 0 } })}\n\n`,
					`event: resync\ndata: {}\n\n`,
				].join("");
				return new Response(frames, { status: 200, headers: { "content-type": "text/event-stream" } });
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			await controller.fire("session_shutdown");
			await controller.fire("session_start");
			await Bun.sleep(200);
			// Foreign tower_id (total 9) never sent; changed tuple (5:1:0) sent once; resync refreshed live inbox (6:0:0) which differs from 5:1:0 so sent once.
			expect(controller.sent.some(m => m[0] === unreadLine(9))).toBe(false);
			expect(controller.sent.length).toBe(countBeforeReconnect + 2);
			expect(controller.sent.at(-1)).toEqual([unreadLine(6), { attribution: "agent" }]);

			// Main session_switch (/new) resets dedup and refreshes from /inbox, notifying even when counts are unchanged.
			const beforeSwitch = controller.sent.length;
			controller.sessionId = "omp-2";
			await controller.fire("session_switch");
			await waitFor(() => controller.sent.length === beforeSwitch + 1);
			expect(controller.sent.at(-1)).toEqual([unreadLine(6), { attribution: "agent" }]);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("watch 0 stored before session_start silences pushed notices from the start", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.server!.admin.agents.updateControllerState(controller.space, { watch_seconds: 0 });
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Muted from start", body: "b" });
		await Bun.sleep(150);
		expect(controller.sent).toEqual([]);
	});

	test("a rejected or thrown pi.sendUserMessage keeps pendingCount for retry on afterTurn without crashing", async () => {
		let failOnce = true;
		const controller = await boot(CONTROLLER_ENV);
		const origPush = controller.sent.push.bind(controller.sent);
		controller.sent.push = ((...items: Parameters<typeof origPush>) => {
			if (failOnce) {
				failOnce = false;
				throw new Error("omp busy");
			}
			return origPush(...items);
		}) as typeof controller.sent.push;
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Retry me", body: "b" });
		await Bun.sleep(150);
		expect(controller.sent).toEqual([]);

		const before = controller.delayed.length;
		await controller.fire("agent_end", { willContinue: false });
		expect(controller.delayed).toHaveLength(before + 1);
		await controller.delayed.at(-1)!.run();
		expect(controller.sent).toEqual([[unreadLine(1), { attribution: "agent" }]]);
	});
});
