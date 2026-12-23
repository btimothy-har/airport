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

		// Full flight updates read clears the armed timer directly via onRead (even with the SSE stream closed / no zero push).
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
			// Verify onRead cleared the armed timer synchronously on /inbox/read.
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
		// Running flight updates and ending a turn while muted arms zero afterTurn timers.
		await controller.run("flight", { op: "updates" });
		await controller.fire("agent_end", { willContinue: false });
		expect(controller.delayed.filter(t => !t.cleared)).toEqual([]);
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Muted 2", body: "b" });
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
		await waitFor(() => controller.sent.length > sentBefore);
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

	test.each([
		["throws synchronously", true],
		["rejects asynchronously", false],
	] as const)("a pi.sendUserMessage that %s keeps pendingCount for retry on afterTurn without crashing", async (_mode, syncThrow) => {
		let failOnce = true;
		const controller = await boot(CONTROLLER_ENV);
		if (syncThrow) {
			const origPush = controller.sent.push.bind(controller.sent);
			controller.sent.push = ((...items: Parameters<typeof origPush>) => {
				if (failOnce) {
					failOnce = false;
					throw new Error("omp busy");
				}
				return origPush(...items);
			}) as typeof controller.sent.push;
		} else {
			controller.deliver = () => {
				if (failOnce) {
					failOnce = false;
					return Promise.reject(new Error("omp busy"));
				}
				return undefined;
			};
		}
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Retry me", body: "b" });
		await Bun.sleep(150);
		expect(controller.sent).toHaveLength(syncThrow ? 0 : 1);

		const before = controller.delayed.length;
		await controller.fire("agent_end", { willContinue: false });
		expect(controller.delayed).toHaveLength(before + 1);
		await controller.delayed.at(-1)!.run();
		expect(controller.sent.at(-1)).toEqual([unreadLine(1), { attribution: "agent" }]);
		expect(controller.sent).toHaveLength(syncThrow ? 1 : 2);
	});

	test.each([
		["just before a read", "before_read", 0],
		["between fetch and mark", "between_fetch_and_mark", 1],
		["just after mark, before the read response returns", "after_mark_before_response", 1],
		["just after mark, when server coalescing emits no SSE", "after_mark_coalesced", 1],
		["during the reply after the read", "during_reply", 1],
		["just after agent_end, before the session becomes idle", "after_agent_end_before_idle", 1],
		["just after the turn ends and the session is idle", "after_idle", 1],
	] as const)("delivers unread count when a pilot message arrives %s", async (_label, moment, expectedAfterTurn) => {
		const controller = await boot(CONTROLLER_ENV);
		// Real omp resolves pi.sendUserMessage at agent_end of the turn it starts.
		const pendingTurnResolvers: (() => void)[] = [];
		controller.deliver = () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			pendingTurnResolvers.push(resolve);
			return promise;
		};
		const finishTurn = async () => {
			await controller.fire("agent_end", { willContinue: false });
			while (pendingTurnResolvers.length) pendingTurnResolvers.shift()!();
			await Promise.resolve();
			await Promise.resolve();
		};

		const realFetch = globalThis.fetch;
		let dropSse = false;
		const sseTotals: number[] = [];
		const decoder = new TextDecoder();
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const resp = await realFetch(input, init);
			if (!url.includes("/api/v1/events") || !resp.body) return resp;
			const filtered = resp.body.pipeThrough(
				new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, ctrl) {
						if (!dropSse) {
							const text = decoder.decode(chunk, { stream: true });
							for (const m of text.matchAll(/"total":(\d+)/g)) sseTotals.push(Number(m[1]));
							ctrl.enqueue(chunk);
						}
					},
				}),
			);
			return new Response(filtered, { status: resp.status, headers: resp.headers });
		}) as typeof fetch;

		try {
			await controller.fire("session_start");
			await waitForLive(controller);
			const pilot = await pilotClient(controller);
			const postMsg = (body: string) => pilot.messageBoard.createTopic(controller.space, { title: "Update", text: body });
			const waitSseTotal = async (expectedTotal: number, fromIndex: number) => {
				await waitFor(() => sseTotals.slice(fromIndex).includes(expectedTotal));
				// Allow the SSE stream reader loop to parse the enqueued chunk and invoke onUnreadCounts.
				await new Promise(resolve => setImmediate(resolve));
				await new Promise(resolve => setImmediate(resolve));
			};
			const postAndWaitSse = async (body: string, expectedTotal: number) => {
				const from = sseTotals.length;
				await postMsg(body);
				await waitSseTotal(expectedTotal, from);
			};
			const runArmedTimers = async () => {
				for (const timer of controller.delayed.filter(t => !t.cleared)) await timer.run();
			};

			if (moment === "after_agent_end_before_idle") {
				// A turn with no updates read ends: agent_end fires while isIdle() is still false.
				controller.idle = () => false;
				await controller.fire("before_agent_start", { systemPrompt: [] });
				await finishTurn();
				await postAndWaitSse("secret-late-msg", 1);
				expect(controller.sent).toEqual([]);
				controller.idle = () => true;
				await runArmedTimers();
				expect(controller.sent).toEqual([[unreadLine(1), { attribution: "agent" }]]);
				expect(controller.sent[0][0]).not.toContain("secret-late-msg");
				return;
			}

			// Message 1 arrives while idle and starts turn 1.
			await postMsg("secret-first-msg");
			await waitFor(() => controller.sent.length === 1);
			expect(controller.sent[0]).toEqual([unreadLine(1), { attribution: "agent" }]);
			controller.idle = () => false;
			await controller.fire("before_agent_start", { systemPrompt: [] });

			const sseWrappedFetch = globalThis.fetch;
			const interceptMark = (hook: (proceed: () => Promise<Response>) => Promise<Response>) => {
				let intercepted = false;
				globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
					const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
					if (!intercepted && url.includes("/inbox/read")) {
						intercepted = true;
						return hook(() => sseWrappedFetch(input, init));
					}
					return sseWrappedFetch(input, init);
				}) as typeof fetch;
			};

			try {
				if (moment === "before_read") {
					await postAndWaitSse("secret-second-msg", 2);
					await controller.run("flight", { op: "updates" });
				} else if (moment === "between_fetch_and_mark") {
					interceptMark(async proceed => {
						await postAndWaitSse("secret-second-msg", 2);
						const from = sseTotals.length;
						const resp = await proceed();
						await waitSseTotal(1, from);
						return resp;
					});
					await controller.run("flight", { op: "updates" });
				} else if (moment === "after_mark_before_response") {
					interceptMark(async proceed => {
						const from0 = sseTotals.length;
						const resp = await proceed();
						await waitSseTotal(0, from0);
						await postAndWaitSse("secret-second-msg", 1);
						return resp;
					});
					await controller.run("flight", { op: "updates" });
				} else if (moment === "after_mark_coalesced") {
					dropSse = true;
					await controller.run("flight", { op: "updates" });
					await postMsg("secret-second-msg");
				} else if (moment === "during_reply") {
					const from0 = sseTotals.length;
					await controller.run("flight", { op: "updates" });
					await waitSseTotal(0, from0);
					await postAndWaitSse("secret-second-msg", 1);
				} else if (moment === "after_idle") {
					await controller.run("flight", { op: "updates" });
				}
			} finally {
				globalThis.fetch = sseWrappedFetch;
			}

			// Nothing delivered mid-turn.
			expect(controller.sent).toHaveLength(1);
			await finishTurn();
			controller.idle = () => true;
			if (moment === "after_idle") {
				await postMsg("secret-second-msg");
				await waitFor(() => controller.sent.length === 2);
				await runArmedTimers();
			} else {
				await runArmedTimers();
				if (expectedAfterTurn > 0) await waitFor(() => controller.sent.length === 2, 500);
			}

			if (expectedAfterTurn === 0) {
				expect(controller.sent).toHaveLength(1);
			} else {
				expect(controller.sent).toHaveLength(2);
				expect(controller.sent[1]).toEqual([unreadLine(expectedAfterTurn), { attribution: "agent" }]);
				expect(controller.sent[1][0]).not.toContain("secret-second-msg");
			}
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("an idle delivery of a newer count clears any stale deferred count from an earlier busy push", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);
		// Push 1 arrives while busy and is deferred in pendingCounts.
		controller.idle = () => false;
		await pilot.messageBoard.createTopic(controller.space, { title: "First", text: "body-1" });
		await Bun.sleep(150);
		expect(controller.sent).toEqual([]);

		// Controller becomes idle and push 2 arrives, delivering unreadLine(2) immediately.
		controller.idle = () => true;
		await pilot.messageBoard.createTopic(controller.space, { title: "Second", text: "body-2" });
		await waitFor(() => controller.sent.length === 1);
		expect(controller.sent[0]).toEqual([unreadLine(2), { attribution: "agent" }]);

		// Ending that turn must NOT deliver the stale deferred unreadLine(1).
		controller.idle = () => false;
		await controller.fire("agent_end", { willContinue: false });
		controller.idle = () => true;
		for (const timer of controller.delayed.filter(t => !t.cleared)) await timer.run();
		expect(controller.sent).toEqual([[unreadLine(2), { attribution: "agent" }]]);
	});

	test("a slow GET /inbox refresh superseded by a newer SSE push is discarded", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);
		await pilot.messageBoard.createTopic(controller.space, { title: "First", text: "body-1" });
		await waitFor(() => controller.sent.length === 1);

		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await controller.run("flight", { op: "updates" });
		await pilot.messageBoard.createTopic(controller.space, { title: "Second", text: "body-2" });
		await Bun.sleep(100);
		await controller.fire("agent_end", { willContinue: false });

		// Hold the post-read GET /inbox response (total=1) while a third message arrives via SSE (total=2).
		const realFetch = globalThis.fetch;
		const releaseInbox = Promise.withResolvers<void>();
		const inboxEntered = Promise.withResolvers<void>();
		let held = false;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (!held && url.endsWith("/inbox")) {
				held = true;
				const resp = await realFetch(input, init);
				inboxEntered.resolve();
				await releaseInbox.promise;
				return resp;
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			controller.idle = () => true;
			for (const timer of controller.delayed.filter(t => !t.cleared)) await timer.run();
			await inboxEntered.promise;
			await pilot.messageBoard.createTopic(controller.space, { title: "Third", text: "body-3" });
			await waitFor(() => controller.sent.length === 2);
			expect(controller.sent[1]).toEqual([unreadLine(2), { attribution: "agent" }]);
			// Now release the stale GET /inbox (total=1); it must be discarded.
			releaseInbox.resolve();
			await Bun.sleep(100);
			expect(controller.sent).toHaveLength(2);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("afterTurn refreshes authoritatively from /inbox instead of delivering a stale remaining count from /inbox/read", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);
		await pilot.messageBoard.createTopic(controller.space, { title: "First", text: "body-1" });
		await waitFor(() => controller.sent.length === 1);

		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });
		const realFetch = globalThis.fetch;
		let intercepted = false;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (!intercepted && url.includes("/inbox/read")) {
				intercepted = true;
				// Msg 2 arrives before mark -> POST /inbox/read returns remaining=1.
				await pilot.messageBoard.createTopic(controller.space, { title: "Second", text: "body-2" });
				const resp = await realFetch(input, init);
				// Msg 3 arrives after mark (server total=2) before HTTP response (remaining=1) returns to onRead.
				await pilot.messageBoard.createTopic(controller.space, { title: "Third", text: "body-3" });
				await Bun.sleep(150);
				return resp;
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			await controller.run("flight", { op: "updates" });
		} finally {
			globalThis.fetch = realFetch;
		}

		await controller.fire("agent_end", { willContinue: false });
		controller.idle = () => true;
		for (const timer of controller.delayed.filter(t => !t.cleared)) await timer.run();
		await waitFor(() => controller.sent.length === 2);
		expect(controller.sent[1]).toEqual([unreadLine(2), { attribution: "agent" }]);
	});

	test("starting a new turn during postTurn cancels any armed afterTurn timer and prevents mid-turn arming", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		// Turn 1 ends (postTurn=true) with no armed timer yet, then Turn 2 starts immediately before idle.
		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await controller.fire("agent_end", { willContinue: false });
		await controller.fire("before_agent_start", { systemPrompt: [] });

		// A push arriving mid-Turn 2 must NOT arm an afterTurn timer before Turn 2's own agent_end.
		await pilot.messageBoard.createTopic(controller.space, { title: "Mid-turn 2", text: "body" });
		await Bun.sleep(150);
		expect(controller.delayed.filter(t => !t.cleared)).toEqual([]);
		expect(controller.sent).toEqual([]);
	});

	test("a late zero SSE push after a read does not cancel the armed post-read afterTurn refresh timer", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const realFetch = globalThis.fetch;
		let holdZero = false;
		let heldZeroChunk: Uint8Array | undefined;
		let sseController: TransformStreamDefaultController<Uint8Array> | undefined;
		const decoder = new TextDecoder();
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const resp = await realFetch(input, init);
			if (!url.includes("/api/v1/events") || !resp.body) return resp;
			const filtered = resp.body.pipeThrough(
				new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, ctrl) {
						sseController = ctrl;
						const text = decoder.decode(chunk, { stream: true });
						if (holdZero && text.includes('"total":0')) {
							heldZeroChunk = chunk;
							return;
						}
						if (holdZero) return;
						ctrl.enqueue(chunk);
					},
				}),
			);
			return new Response(filtered, { status: resp.status, headers: resp.headers });
		}) as typeof fetch;

		try {
			await controller.fire("session_start");
			await waitForLive(controller);
			const pilot = await pilotClient(controller);
			await pilot.messageBoard.createTopic(controller.space, { title: "First", text: "body-1" });
			await waitFor(() => controller.sent.length === 1);

			controller.idle = () => false;
			await controller.fire("before_agent_start", { systemPrompt: [] });
			holdZero = true;
			await controller.run("flight", { op: "updates" });
			await pilot.messageBoard.createTopic(controller.space, { title: "Second", text: "body-2" });
			await controller.fire("agent_end", { willContinue: false });
			await waitFor(() => heldZeroChunk !== undefined);

			// Release the late total=0 SSE frame after agent_end armed afterTurn; it must NOT cancel the refresh timer.
			sseController!.enqueue(heldZeroChunk!);
			await new Promise(resolve => setImmediate(resolve));
			await new Promise(resolve => setImmediate(resolve));
			expect(controller.delayed.filter(t => !t.cleared)).toHaveLength(1);

			controller.idle = () => true;
			for (const timer of controller.delayed.filter(t => !t.cleared)) await timer.run();
			await waitFor(() => controller.sent.length === 2);
			expect(controller.sent[1]).toEqual([unreadLine(1), { attribution: "agent" }]);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("an async sendUserMessage rejection does not overwrite a newer pending count with the failed count", async () => {
		const controller = await boot(CONTROLLER_ENV);
		let firstReject: ((err: Error) => void) | undefined;
		controller.deliver = () => {
			if (!firstReject) {
				const { promise, reject } = Promise.withResolvers<void>();
				firstReject = reject;
				return promise;
			}
			return undefined;
		};
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		// Message 1 starts an idle deliver(1) whose promise has not rejected yet.
		await pilot.messageBoard.createTopic(controller.space, { title: "First", text: "body-1" });
		await waitFor(() => firstReject !== undefined);
		controller.idle = () => false;

		// Message 2 arrives while busy -> pendingCounts becomes 2; then deliver(1) rejects asynchronously.
		await pilot.messageBoard.createTopic(controller.space, { title: "Second", text: "body-2" });
		await Bun.sleep(150);
		firstReject!(new Error("omp busy"));
		await Promise.resolve();
		await Promise.resolve();

		await controller.fire("agent_end", { willContinue: false });
		controller.idle = () => true;
		for (const timer of controller.delayed.filter(t => !t.cleared)) await timer.run();
		expect(controller.sent.at(-1)).toEqual([unreadLine(2), { attribution: "agent" }]);
	});
});
