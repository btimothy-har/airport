/**
 * Ordering-guard tests for the controller's pushed-inbox notifier (`look.ts` + `register.ts`).
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { unreadLine } from "../../controller/updates.ts";
import { CONTROLLER_ENV, boot, closeRigs } from "../../../testing/extension-rig.ts";
import { pilotClient, waitFor, waitForLive } from "./look-helpers.ts";

afterEach(closeRigs);
afterAll(closeRigs);

describe("the controller's pushed inbox notifier", () => {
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

	test("a failed post-read GET /inbox delivers a known pending count or retries once with a longer delay", async () => {
		// Case 1: known pendingCounts from SSE after read survives failed GET /inbox and is delivered immediately.
		const c1 = await boot(CONTROLLER_ENV);
		await c1.fire("session_start");
		await waitForLive(c1);
		const p1 = await pilotClient(c1);
		await p1.messageBoard.createTopic(c1.space, { title: "First", text: "body-1" });
		await waitFor(() => c1.sent.length === 1);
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
			for (const timer of c1.delayed.filter(t => !t.cleared)) await timer.run();
			await waitFor(() => c1.sent.length === 2, 1000);
			expect(c1.sent[1]).toEqual([unreadLine(1), { attribution: "agent" }]);
		} finally {
			globalThis.fetch = realFetch;
		}

		// Case 2: no known pendingCounts (coalesced SSE) + failed GET /inbox arms one longer-delay retry and delivers when retry succeeds.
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
			await waitFor(() => c2.sent.length === 1);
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
			const firstTimer = c2.delayed.filter(t => !t.cleared).at(-1)!;
			const beforeRetry = c2.delayed.length;
			await firstTimer.run();
			await waitFor(() => c2.delayed.length > beforeRetry, 1000);
			const retryTimer = c2.delayed.at(-1)!;
			expect(retryTimer.ms).toBeGreaterThan(firstTimer.ms);
			await retryTimer.run();
			await waitFor(() => c2.sent.length === 2, 1000);
			expect(c2.sent[1]).toEqual([unreadLine(1), { attribution: "agent" }]);
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});
