/**
 * Ordering-guard tests for the controller's pushed-inbox notifier (`look.ts` + `register.ts`).
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { WINDOW_MS } from "../../controller/window.ts";
import { AFTER_TURN_MS } from "../../shared/turns.ts";
import { CONTROLLER_ENV, boot, closeRigs } from "../../../testing/extension-rig.ts";
import { activeTimers, customUnread, pilotClient, waitFor, waitForLive } from "./look-helpers.ts";

afterEach(closeRigs);
afterAll(closeRigs);

describe("the controller's pushed inbox notifier", () => {
	test("an idle delivery of a newer count clears any stale deferred count from an earlier postTurn push", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);
		// Push 1 arrives during postTurn (before idle) and is deferred in pendingCounts.
		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await controller.fire("agent_end", { willContinue: false });
		await pilot.messageBoard.createTopic(controller.space, { title: "First", text: "body-1" });
		await Bun.sleep(150);
		expect(controller.messages).toEqual([]);

		// Controller becomes idle and push 2 arrives, delivering unreadLine(2) immediately.
		controller.idle = () => true;
		await pilot.messageBoard.createTopic(controller.space, { title: "Second", text: "body-2" });
		await waitFor(() => controller.messages.length === 1);
		expect(controller.messages[0]).toEqual(customUnread(2));

		// Ending that turn must NOT deliver the stale deferred unreadLine(1).
		controller.idle = () => false;
		await controller.fire("agent_end", { willContinue: false });
		controller.idle = () => true;
		for (const timer of activeTimers(controller, AFTER_TURN_MS)) await timer.run();
		expect(controller.messages).toEqual([customUnread(2)]);
	});

	test("a slow GET /inbox refresh superseded by a newer SSE push is discarded", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);
		await pilot.messageBoard.createTopic(controller.space, { title: "First", text: "body-1" });
		await waitFor(() => controller.messages.length === 1);
		const firstWindow = activeTimers(controller, WINDOW_MS)[0];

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
			for (const timer of activeTimers(controller, AFTER_TURN_MS)) await timer.run();
			await inboxEntered.promise;
			await pilot.messageBoard.createTopic(controller.space, { title: "Third", text: "body-3" });
			await Bun.sleep(150);
			await firstWindow.run();
			await waitFor(() => controller.messages.length === 2);
			expect(controller.messages[1]).toEqual(customUnread(2));
			// Now release the stale GET /inbox (total=1); it must be discarded.
			releaseInbox.resolve();
			await Bun.sleep(100);
			const secondWindow = activeTimers(controller, WINDOW_MS).filter(t => t !== firstWindow).at(-1)!;
			await secondWindow.run();
			expect(controller.messages).toHaveLength(2);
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
		await waitFor(() => controller.messages.length === 1);
		const firstWindow = activeTimers(controller, WINDOW_MS)[0];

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
		for (const timer of activeTimers(controller, AFTER_TURN_MS)) await timer.run();
		await Bun.sleep(100);
		await firstWindow.run();
		await waitFor(() => controller.messages.length === 2);
		expect(controller.messages[1]).toEqual(customUnread(2));
	});

	test("starting a new turn during postTurn cancels any armed afterTurn timer and prevents mid-turn afterTurn arming", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		// Turn 1 ends (postTurn=true) with no armed timer yet, then Turn 2 starts immediately before idle.
		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await controller.fire("agent_end", { willContinue: false });
		await controller.fire("before_agent_start", { systemPrompt: [] });

		// A push arriving mid-Turn 2 delivers as a mid-turn aside and must NOT arm an afterTurn timer before Turn 2's own agent_end.
		await pilot.messageBoard.createTopic(controller.space, { title: "Mid-turn 2", text: "body" });
		await waitFor(() => controller.messages.length === 1);
		expect(activeTimers(controller, AFTER_TURN_MS)).toEqual([]);
		expect(controller.messages).toEqual([customUnread(1)]);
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
			await waitFor(() => controller.messages.length === 1);
			const firstWindow = activeTimers(controller, WINDOW_MS)[0];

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
			expect(activeTimers(controller, AFTER_TURN_MS)).toHaveLength(1);

			controller.idle = () => true;
			for (const timer of activeTimers(controller, AFTER_TURN_MS)) await timer.run();
			await Bun.sleep(100);
			await firstWindow.run();
			await waitFor(() => controller.messages.length === 2);
			expect(controller.messages[1]).toEqual(customUnread(1));
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("a failed post-read GET /inbox delivers a known pending count or retries once with a longer delay", async () => {
		// Case 1: known count queued in open window survives failed GET /inbox and delivers at window end.
		const c1 = await boot(CONTROLLER_ENV);
		await c1.fire("session_start");
		await waitForLive(c1);
		const p1 = await pilotClient(c1);
		await p1.messageBoard.createTopic(c1.space, { title: "First", text: "body-1" });
		await waitFor(() => c1.messages.length === 1);
		const c1Window = activeTimers(c1, WINDOW_MS)[0];
		c1.idle = () => false;
		await c1.fire("before_agent_start", { systemPrompt: [] });
		await c1.run("flight", { op: "updates" });
		await p1.messageBoard.createTopic(c1.space, { title: "Second", text: "body-2" });
		await Bun.sleep(150);
		await c1.fire("agent_end", { willContinue: false });

		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/inbox")) return new Response("boom", { status: 503 });
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			c1.idle = () => true;
			for (const timer of activeTimers(c1, AFTER_TURN_MS)) await timer.run();
			await c1Window.run();
			await waitFor(() => c1.messages.length === 2, 1000);
			expect(c1.messages[1]).toEqual(customUnread(1));
		} finally {
			globalThis.fetch = realFetch;
		}

		// Case 2: no known pendingCounts (coalesced SSE) + failed GET /inbox arms one longer-delay retry and delivers at window end.
		const c2 = await boot(CONTROLLER_ENV);
		let dropSse = false;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const resp = await realFetch(input, init);
			if (!url.includes("/api/v1/events") || !resp.body) return resp;
			return new Response(
				resp.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, ctrl) { if (!dropSse) ctrl.enqueue(chunk); } })),
				{ status: resp.status, headers: resp.headers },
			);
		}) as typeof fetch;
		try {
			await c2.fire("session_start");
			await waitForLive(c2);
			const p2 = await pilotClient(c2);
			await p2.messageBoard.createTopic(c2.space, { title: "First", text: "body-1" });
			await waitFor(() => c2.messages.length === 1);
			const c2Window = activeTimers(c2, WINDOW_MS)[0];
			c2.idle = () => false;
			await c2.fire("before_agent_start", { systemPrompt: [] });
			dropSse = true;
			await c2.run("flight", { op: "updates" });
			await p2.messageBoard.createTopic(c2.space, { title: "Second", text: "body-2" });
			await c2.fire("agent_end", { willContinue: false });

			const sseFetch = globalThis.fetch;
			let failOnce = true;
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (url.endsWith("/inbox") && failOnce) {
					failOnce = false;
					return new Response("boom", { status: 503 });
				}
				return sseFetch(input, init);
			}) as typeof fetch;
			c2.idle = () => true;
			const firstTimer = activeTimers(c2, AFTER_TURN_MS).at(-1)!;
			const beforeRetry = c2.delayed.length;
			await firstTimer.run();
			await waitFor(() => c2.delayed.length > beforeRetry, 1000);
			const retryTimer = c2.delayed.at(-1)!;
			expect(retryTimer.ms).toBeGreaterThan(firstTimer.ms);
			await retryTimer.run();
			await Bun.sleep(100);
			await c2Window.run();
			await waitFor(() => c2.messages.length === 2, 1000);
			expect(c2.messages[1]).toEqual(customUnread(1));
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("a failed post-read GET /inbox falls back to the latest mid-turn push rather than an older read remaining count", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		// Send count 3 idle (window opens).
		await pilot.messageBoard.createTopic(controller.space, { title: "1", text: "b" });
		await pilot.messageBoard.createTopic(controller.space, { title: "2", text: "b" });
		await pilot.messageBoard.createTopic(controller.space, { title: "3", text: "b" });
		await waitFor(() => controller.messages.length === 1);
		await Bun.sleep(100);
		await activeTimers(controller, WINDOW_MS).at(-1)!.run();
		await waitFor(() => controller.messages.length === 2);
		const openWindow = activeTimers(controller, WINDOW_MS).at(-1)!;

		// Mid-turn: 4 more arrive (total 7), so flight updates (PULL_COUNT=5) leaves remaining=2.
		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });
		for (let i = 4; i <= 7; i++) {
			await pilot.messageBoard.createTopic(controller.space, { title: `${i}`, text: "b" });
		}
		await controller.run("flight", { op: "updates" });
		// Now 1 more arrives mid-turn (total 3), queued in openWindow.
		await pilot.messageBoard.createTopic(controller.space, { title: "8", text: "b" });
		await Bun.sleep(150);
		await controller.fire("agent_end", { willContinue: false });

		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/inbox")) return new Response("boom", { status: 503 });
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			controller.idle = () => true;
			for (const timer of activeTimers(controller, AFTER_TURN_MS)) await timer.run();
			await Bun.sleep(50);
			await openWindow.run();
			expect(controller.messages.at(-1)).toEqual(customUnread(3));
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("a window closing during postTurn does not overwrite a newer count held in the postTurn gap", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		// Count 1 sent idle, window opens.
		await pilot.messageBoard.createTopic(controller.space, { title: "1", text: "b" });
		await waitFor(() => controller.messages.length === 1);
		const openWindow = activeTimers(controller, WINDOW_MS)[0];

		// Mid-turn: count 2 waits in openWindow.
		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await pilot.messageBoard.createTopic(controller.space, { title: "2", text: "b" });
		await Bun.sleep(150);

		// Turn ends (postTurn); count 3 arrives in the gap.
		await controller.fire("agent_end", { willContinue: false });
		await pilot.messageBoard.createTopic(controller.space, { title: "3", text: "b" });
		await Bun.sleep(150);

		// openWindow (holding 2) expires during postTurn; it must NOT overwrite held 3 with 2.
		await openWindow.run();
		controller.idle = () => true;
		for (const timer of activeTimers(controller, AFTER_TURN_MS)) await timer.run();
		expect(controller.messages).toEqual([customUnread(1), customUnread(3)]);
	});

	test("an afterTurn timer firing while the session is still not idle keeps postTurn active and re-arms", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await controller.fire("agent_end", { willContinue: false });
		await pilot.messageBoard.createTopic(controller.space, { title: "1", text: "b" });
		await Bun.sleep(150);
		const firstAfterTurn = activeTimers(controller, AFTER_TURN_MS).at(-1)!;

		// Timer fires while session is still not idle (slow listeners): must re-arm and keep postTurn true.
		await firstAfterTurn.run();
		expect(controller.messages).toEqual([]);
		const rearmed = activeTimers(controller, AFTER_TURN_MS).filter(t => t !== firstAfterTurn);
		expect(rearmed).toHaveLength(1);

		// A second push arriving in the same pre-idle gap must NOT send while !isIdle.
		await pilot.messageBoard.createTopic(controller.space, { title: "2", text: "b" });
		await Bun.sleep(150);
		expect(controller.messages).toEqual([]);

		// Once idle, the re-armed afterTurn delivers count 2.
		controller.idle = () => true;
		await activeTimers(controller, AFTER_TURN_MS).at(-1)!.run();
		expect(controller.messages).toEqual([customUnread(2)]);
	});

	test("session_switch clears an open window before awaiting session recording so the old window cannot fire into the new session", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		await pilot.messageBoard.createTopic(controller.space, { title: "1", text: "b" });
		await waitFor(() => controller.messages.length === 1);
		const openWindow = activeTimers(controller, WINDOW_MS)[0];
		await pilot.messageBoard.createTopic(controller.space, { title: "2", text: "b" });
		await Bun.sleep(150);

		// Hold session recording (PUT /sessions/...) during session_switch and verify openWindow is already cleared before the await resolves.
		const realFetch = globalThis.fetch;
		const releaseRecord = Promise.withResolvers<void>();
		const recordEntered = Promise.withResolvers<void>();
		let held = false;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (!held && url.includes("/sessions")) {
				held = true;
				recordEntered.resolve();
				await releaseRecord.promise;
			}
			return realFetch(input, init);
		}) as typeof fetch;

		try {
			controller.sessionId = "omp-2";
			const switching = controller.fire("session_switch");
			await recordEntered.promise;
			expect(openWindow.cleared).toBe(true);
			releaseRecord.resolve();
			await switching;
			await waitFor(() => controller.messages.length === 2);
			expect(controller.messages).toEqual([customUnread(1), customUnread(2)]);
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});
