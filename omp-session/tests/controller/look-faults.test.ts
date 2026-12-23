/**
 * Ordering-fault and retry regression tests for the controller's pushed-inbox notifier (`look.ts` + `window.ts` + `register.ts`).
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { WINDOW_MS } from "../../controller/window.ts";
import { AFTER_TURN_MS } from "../../shared/turns.ts";
import { ALPHA, CONTROLLER_ENV, boot, closeRigs } from "../../../testing/extension-rig.ts";
import { activeTimers, customUnread, pilotClient, waitFor, waitForLive } from "./look-helpers.ts";

afterEach(closeRigs);
afterAll(closeRigs);

describe("the controller's pushed inbox notifier ordering faults", () => {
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

	test("a synchronous pi.sendMessage throw at window close arms one bounded afterTurn retry", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "First", body: "b" });
		await waitFor(() => controller.messages.length === 1);
		const firstWindow = activeTimers(controller, WINDOW_MS)[0];

		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Second", body: "b" });
		await Bun.sleep(150);
		let failuresLeft = 2;
		const origPush = controller.messages.push.bind(controller.messages);
		controller.messages.push = ((...items: Parameters<typeof origPush>) => {
			if (failuresLeft > 0) {
				failuresLeft--;
				throw new Error("omp busy");
			}
			return origPush(...items);
		}) as typeof controller.messages.push;

		await firstWindow.run();
		expect(controller.messages).toHaveLength(1);
		const retry1 = activeTimers(controller, AFTER_TURN_MS);
		expect(retry1).toHaveLength(1);

		await retry1[0].run();
		expect(controller.messages).toHaveLength(1);
		expect(activeTimers(controller, AFTER_TURN_MS).filter(t => t !== retry1[0])).toEqual([]);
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
