/**
 * Tests of the controller's pushed-inbox notifier (`look.ts` + `register.ts`):
 * zero polling timers, real-server `inbox_unread_updated` count-only custom messages,
 * post-turn `afterTurn` deferral, total-0/read/shutdown cancellation, and `flight watch` mute/unmute.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { unreadLine } from "../../controller/updates.ts";
import { WINDOW_MS } from "../../controller/window.ts";
import { AFTER_TURN_MS } from "../../shared/turns.ts";
import { ALPHA, CONTROLLER_ENV, boot, closeRigs } from "../../../testing/extension-rig.ts";
import { activeTimers, customUnread, pilotClient, waitFor, waitForLive } from "./look-helpers.ts";

afterEach(closeRigs);
afterAll(closeRigs);

describe("the controller's pushed inbox notifier", () => {
	test("starts zero polling timers at session_start and after flight watch, and delivers a compact count-only custom message on server inbox_unread_updated with zero item text", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		// Zero interval timers at start and after flight watch.
		expect(controller.timers).toEqual([]);
		expect(await controller.run("flight", { op: "watch", seconds: 10 })).toEqual({ text: "pushed notices are on" });
		expect(controller.timers).toEqual([]);

		// A pilot files a ticket; pushed custom message carries ONLY the count, zero item text.
		const pilot = await pilotClient(controller);
		const ticket = await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Secret ticket title XYZ", body: "Secret body" });
		await waitFor(() => controller.messages.length === 1);
		expect(controller.sent).toEqual([]);
		expect(controller.messages).toEqual([customUnread(1)]);
		const firstContent = (controller.messages[0][0] as { content: string }).content;
		expect(firstContent).not.toContain("Secret ticket title XYZ");
		expect(firstContent).not.toContain(`#${ticket.id}`);
		expect(firstContent).not.toContain("flight a");

		// A pilot message with distinct secret text queues inside the open 10 s window and delivers count 2 at window end with zero message text.
		const firstWindow = activeTimers(controller, WINDOW_MS)[0];
		await pilot.messageBoard.createTopic(controller.space, { title: "Question", text: "secret pilot body 999" });
		await Bun.sleep(150);
		expect(controller.messages).toHaveLength(1);
		await firstWindow.run();
		expect(controller.messages[1]).toEqual(customUnread(2));
		expect((controller.messages[1][0] as { content: string }).content).not.toContain("secret pilot body 999");
	});

	test("defers post-turn pushes until AFTER_TURN_MS after terminal agent_end, cancels on read or shutdown, and ignores non-terminal agent_end", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		// Non-terminal agent_end arms no afterTurn timer.
		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await controller.fire("agent_end", { willContinue: true });
		expect(activeTimers(controller, AFTER_TURN_MS)).toEqual([]);

		// Terminal agent_end enters postTurn; a push arriving before idle defers to AFTER_TURN_MS.
		await controller.fire("agent_end", { willContinue: false });
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "First", body: "b" });
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Second", body: "b" });
		await Bun.sleep(150);
		expect(controller.messages).toEqual([]);
		const armedBusy = activeTimers(controller, AFTER_TURN_MS);
		expect(armedBusy).toHaveLength(1);
		// If a new turn started before afterTurn fires (idle=false), it sends nothing.
		await armedBusy[0].run();
		expect(controller.messages).toEqual([]);

		// Next terminal agent_end when idle sends unreadLine(2).
		const beforeIdle = controller.delayed.length;
		await controller.fire("agent_end", { willContinue: false });
		expect(controller.delayed).toHaveLength(beforeIdle + 1);
		controller.idle = () => true;
		await controller.delayed.at(-1)!.run();
		expect(controller.messages).toEqual([customUnread(2)]);

		// Full flight updates read clears an armed afterTurn timer directly via onRead (even with the SSE stream closed).
		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await controller.fire("agent_end", { willContinue: false });
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Third", body: "b" });
		await Bun.sleep(150);
		const armed2 = activeTimers(controller, AFTER_TURN_MS).at(-1)!;
		let clearedBeforeReturn = false;
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/events")) return new Response("", { status: 503 });
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			await controller.run("flight", { op: "updates" });
			clearedBeforeReturn = armed2.cleared;
		} finally {
			globalThis.fetch = realFetch;
		}
		expect(clearedBeforeReturn).toBe(true);

		// session_shutdown clears any armed afterTurn and window timers.
		controller.idle = () => false;
		await controller.fire("agent_end", { willContinue: false });
		const armed3 = activeTimers(controller, AFTER_TURN_MS).at(-1)!;
		await controller.fire("session_shutdown");
		expect(armed3.cleared).toBe(true);
		expect(activeTimers(controller, WINDOW_MS)).toEqual([]);
	});

	test("flight watch 0 mutes pushed unread notices and watch 5 re-enables them", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);

		expect(await controller.run("flight", { op: "watch", seconds: 0 })).toEqual({ text: "pushed notices are off" });
		const pilot = await pilotClient(controller);
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Muted", body: "b" });
		await Bun.sleep(150);
		expect(controller.messages).toEqual([]);
		await controller.run("flight", { op: "updates" });
		await controller.fire("agent_end", { willContinue: false });
		expect(activeTimers(controller)).toEqual([]);
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Muted 2", body: "b" });
		expect(await controller.run("flight", { op: "watch", seconds: 5 })).toEqual({ text: "pushed notices are on" });
		await waitFor(() => controller.messages.length === 1);
		expect(controller.messages[0]).toEqual(customUnread(1));

		// Firing the 60 s footer/repair tick while healthy opens ZERO new /api/v1/events connections.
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
			expect(controller.messages).toHaveLength(1);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("partial read resets dedup for equal count, and reconnect skips unchanged tuples and foreign towers", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		// 6 tickets while idle: first lands immediately, remaining 5 coalesce to 6 at window end.
		for (let i = 0; i < 6; i++) {
			await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: `Init ${i}`, body: "b" });
		}
		await waitFor(() => controller.messages.length === 1);
		await Bun.sleep(150);
		await activeTimers(controller, WINDOW_MS).at(-1)!.run();
		await waitFor(() => controller.messages.some(m => (m[0] as { content: string }).content === unreadLine(6)));
		// Close the window empty so the next post-read delivery is immediate.
		await activeTimers(controller, WINDOW_MS).at(-1)!.run();

		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await controller.run("flight", { op: "updates" });
		for (let i = 0; i < 5; i++) {
			await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: `More ${i}`, body: "b" });
		}
		await Bun.sleep(150);
		await activeTimers(controller, WINDOW_MS).at(-1)!.run();
		await controller.fire("agent_end", { willContinue: false });
		controller.idle = () => true;
		for (const timer of activeTimers(controller, AFTER_TURN_MS)) await timer.run();
		await waitFor(() => (controller.messages.at(-1)?.[0] as { content: string } | undefined)?.content === unreadLine(6));
		await activeTimers(controller, WINDOW_MS).at(-1)!.run();

		// Reconnect: (a) unchanged 3-count tuple does not duplicate, (b) foreign tower_id sends nothing,
		// (c) changed 3-count tuple with the same total DOES notify, (d) resync frame refreshes from /inbox.
		const countBeforeReconnect = controller.messages.length;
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
			// First frame (6:0:0) sent once after shutdown reset (opens 10 s window); foreign tower_id (9) ignored;
			// changed tuple (5:1:0) then resync (6:0:0) lands back on lastSentKey 6:0:0 inside window -> no duplicate.
			expect(controller.messages.some(m => (m[0] as { content: string }).content === unreadLine(9))).toBe(false);
			expect(controller.messages.length).toBe(countBeforeReconnect + 1);
			expect(controller.messages.at(-1)).toEqual(customUnread(6));

			// Main session_switch (/new) resets window + dedup and refreshes from /inbox, notifying immediately even when counts are unchanged.
			const beforeSwitch = controller.messages.length;
			controller.sessionId = "omp-2";
			await controller.fire("session_switch");
			await waitFor(() => controller.messages.length === beforeSwitch + 1);
			expect(controller.messages.at(-1)).toEqual(customUnread(6));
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
		expect(controller.messages).toEqual([]);
	});
});
