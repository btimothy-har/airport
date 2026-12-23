/**
 * Controlled-clock session-interface tests for mid-turn aside delivery, postTurn window deferral,
 * post-read non-duplication, and synchronous sendMessage throws (`window.ts` + `look.ts`).
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { WINDOW_MS } from "../../controller/window.ts";
import { AFTER_TURN_MS } from "../../shared/turns.ts";
import { ALPHA, CONTROLLER_ENV, boot, closeRigs } from "../../../testing/extension-rig.ts";
import { activeTimers, customUnread, pilotClient, waitFor, waitForLive, withMockSse } from "./look-helpers.ts";

afterEach(closeRigs);
afterAll(closeRigs);

describe("the controller's mid-turn unread-count aside and error handling", () => {
	test("mid-turn counts deliver immediately as an aside when no window is open and queue when a window is open", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });

		await pilot.messageBoard.createTopic(controller.space, { title: "Mid 1", text: "body" });
		await waitFor(() => controller.messages.length === 1);
		expect(controller.sent).toEqual([]);
		expect(controller.messages[0]).toEqual(customUnread(1));
		const firstWindow = activeTimers(controller, WINDOW_MS)[0];

		await pilot.messageBoard.createTopic(controller.space, { title: "Mid 2", text: "body" });
		await Bun.sleep(150);
		expect(controller.messages).toHaveLength(1);

		await firstWindow.run();
		expect(controller.messages).toEqual([customUnread(1), customUnread(2)]);
	});

	test("a window expiring during postTurn before idle defers to afterTurn without opening a premature window", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await pilot.messageBoard.createTopic(controller.space, { title: "One", text: "body" });
		await waitFor(() => controller.messages.length === 1);
		const firstWindow = activeTimers(controller, WINDOW_MS)[0];

		await pilot.messageBoard.createTopic(controller.space, { title: "Two", text: "body" });
		await Bun.sleep(150);
		await controller.fire("agent_end", { willContinue: false });

		await firstWindow.run();
		expect(controller.messages).toHaveLength(1);
		expect(activeTimers(controller, WINDOW_MS).filter(t => t !== firstWindow)).toEqual([]);
		const afterTurn = activeTimers(controller, AFTER_TURN_MS);
		expect(afterTurn).toHaveLength(1);

		controller.idle = () => true;
		await afterTurn[0].run();
		expect(controller.messages).toEqual([customUnread(1), customUnread(2)]);
		expect(activeTimers(controller, WINDOW_MS).filter(t => t !== firstWindow)).toHaveLength(1);
	});

	test("a mid-turn aside after flight updates is not duplicated by the post-turn inbox refresh", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		await pilot.messageBoard.createTopic(controller.space, { title: "One", text: "body" });
		await waitFor(() => controller.messages.length === 1);
		const firstWindow = activeTimers(controller, WINDOW_MS)[0];

		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await controller.run("flight", { op: "updates" });
		await firstWindow.run();

		await pilot.messageBoard.createTopic(controller.space, { title: "Two", text: "body" });
		await waitFor(() => controller.messages.length === 2);
		const secondWindow = activeTimers(controller, WINDOW_MS).filter(t => t !== firstWindow)[0];

		await controller.fire("agent_end", { willContinue: false });
		controller.idle = () => true;
		for (const timer of activeTimers(controller, AFTER_TURN_MS)) await timer.run();
		await Bun.sleep(100);
		await secondWindow.run();
		expect(controller.messages).toHaveLength(2);
	});

	test.each([
		["same-tuple SSE push", "sse"],
		["subsequent terminal agent_end + afterTurn", "afterTurn"],
	] as const)("a synchronous pi.sendMessage throw opens no 10-second window and retries on %s", async (_label, trigger) => {
		let failOnce = true;
		const controller = await boot(CONTROLLER_ENV);
		const origPush = controller.messages.push.bind(controller.messages);
		controller.messages.push = ((...items: Parameters<typeof origPush>) => {
			if (failOnce) {
				failOnce = false;
				throw new Error("omp busy");
			}
			return origPush(...items);
		}) as typeof controller.messages.push;

		if (trigger === "sse") {
			await withMockSse(controller, async push => {
				await push(1, 0);
				expect(controller.messages).toEqual([]);
				expect(activeTimers(controller, WINDOW_MS)).toEqual([]);
				await push(1, 0);
				expect(controller.messages).toEqual([customUnread(1)]);
				expect(activeTimers(controller, WINDOW_MS)).toHaveLength(1);
			});
			return;
		}
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Retry me", body: "b" });
		await Bun.sleep(150);
		expect(controller.messages).toEqual([]);
		expect(activeTimers(controller, WINDOW_MS)).toEqual([]);

		await controller.fire("agent_end", { willContinue: false });
		const afterTurn = activeTimers(controller, AFTER_TURN_MS);
		expect(afterTurn).toHaveLength(1);
		await afterTurn[0].run();
		expect(controller.messages).toEqual([customUnread(1)]);
		expect(activeTimers(controller, WINDOW_MS)).toHaveLength(1);
	});
});
