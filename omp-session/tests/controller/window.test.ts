/**
 * Controlled-clock session-interface tests for the controller's 10-second unread-count window
 * timing, coalescing, reset, and event-order invariants (`window.ts` + `look.ts`).
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { WINDOW_MS } from "../../controller/window.ts";
import { ALPHA, CONTROLLER_ENV, boot, closeRigs } from "../../../testing/extension-rig.ts";
import { activeTimers, customUnread, pilotClient, waitFor, waitForLive, withMockSse } from "./look-helpers.ts";

afterEach(closeRigs);
afterAll(closeRigs);

describe("the controller's 10-second unread-count window", () => {
	test("an unread count arriving while idle lands immediately as a displayed custom aside message and opens a 10-second window", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "First", body: "b" });
		await waitFor(() => controller.messages.length === 1);

		expect(controller.sent).toEqual([]);
		expect(controller.messages).toEqual([customUnread(1)]);
		expect(activeTimers(controller, WINDOW_MS)).toHaveLength(1);
	});

	test("updates arriving during an open 10-second window coalesce to the latest count at window end and open a new window", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "First", body: "b" });
		await waitFor(() => controller.messages.length === 1);
		const firstWindow = activeTimers(controller, WINDOW_MS)[0];

		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Second", body: "b" });
		await pilot.messageBoard.createTopic(controller.space, { title: "Third", text: "body" });
		await Bun.sleep(150);
		expect(controller.messages).toHaveLength(1);

		await firstWindow.run();
		expect(controller.messages).toEqual([customUnread(1), customUnread(3)]);
		expect(activeTimers(controller, WINDOW_MS).filter(t => t !== firstWindow)).toHaveLength(1);
	});

	test("a window ending with nothing new closes so the next unread count lands immediately", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "First", body: "b" });
		await waitFor(() => controller.messages.length === 1);
		const firstWindow = activeTimers(controller, WINDOW_MS)[0];

		await firstWindow.run();
		expect(controller.messages).toHaveLength(1);
		expect(activeTimers(controller, WINDOW_MS).filter(t => t !== firstWindow)).toEqual([]);

		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Second", body: "b" });
		await waitFor(() => controller.messages.length === 2);
		expect(controller.messages[1]).toEqual(customUnread(2));
		expect(activeTimers(controller, WINDOW_MS).filter(t => t !== firstWindow)).toHaveLength(1);
	});

	test("returning to the last sent tuple before window end sends nothing, while a different tuple with the same total notifies", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withMockSse(controller, async push => {
			await push(1, 0);
			expect(controller.messages).toEqual([customUnread(1)]);
			const firstWindow = activeTimers(controller, WINDOW_MS)[0];

			await push(2, 0);
			await push(1, 0);
			await firstWindow.run();
			expect(controller.messages).toHaveLength(1);
			expect(activeTimers(controller, WINDOW_MS).filter(t => t !== firstWindow)).toEqual([]);

			await push(0, 1);
			expect(controller.messages).toEqual([customUnread(1), customUnread(1)]);
		});
	});

	test("reading updates does not cancel an open 10-second window so a subsequent arrival waits for window end", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "First", body: "b" });
		await waitFor(() => controller.messages.length === 1);
		const firstWindow = activeTimers(controller, WINDOW_MS)[0];

		controller.idle = () => false;
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await controller.run("flight", { op: "updates" });
		expect(firstWindow.cleared).toBe(false);

		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Second", body: "b" });
		await Bun.sleep(150);
		expect(controller.messages).toHaveLength(1);

		await firstWindow.run();
		expect(controller.messages).toEqual([customUnread(1), customUnread(1)]);
		expect(activeTimers(controller, WINDOW_MS).filter(t => t !== firstWindow)).toHaveLength(1);
	});

	test("muting, shutdown, and session_switch clear an open 10-second window so unmute or /new notifies immediately", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		const pilot = await pilotClient(controller);

		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "First", body: "b" });
		await waitFor(() => controller.messages.length === 1);
		const win1 = activeTimers(controller, WINDOW_MS)[0];

		await controller.run("flight", { op: "watch", seconds: 0 });
		expect(win1.cleared).toBe(true);
		await controller.run("flight", { op: "watch", seconds: 5 });
		await waitFor(() => controller.messages.length === 2);
		const win2 = activeTimers(controller, WINDOW_MS).filter(t => t !== win1)[0];

		controller.sessionId = "omp-2";
		await controller.fire("session_switch");
		expect(win2.cleared).toBe(true);
		await waitFor(() => controller.messages.length === 3);
		const win3 = activeTimers(controller, WINDOW_MS).filter(t => t !== win1 && t !== win2)[0];

		await controller.fire("session_shutdown");
		expect(win3.cleared).toBe(true);
	});

	test.each([
		["idle burst, window close, second burst, empty close, immediate send", ["push:1:0", "push:2:0", "push:3:0", "win", "push:4:0", "win", "win", "push:5:0"], [1, 3, 4, 5]],
		["mid-turn aside, read during open window, arrival during window, window close", ["turn_start", "push:1:0", "push:0:0", "push:1:0", "win"], [1, 1]],
		["mute clears open window and suppresses pushes until unmute", ["push:1:0", "push:2:0", "mute", "push:3:0", "unmute"], [1]],
	] as const)("window invariants hold across event orders: %s", async (_name, steps, expectedCounts) => {
		const controller = await boot(CONTROLLER_ENV);
		await withMockSse(controller, async push => {
			let sendsInWindow = 0;
			let muted = false;
			let prevLen = 0;
			for (const step of steps) {
				if (step.startsWith("push:")) {
					const [, u, m] = step.split(":");
					await push(Number(u), Number(m));
				} else if (step === "win") {
					const open = activeTimers(controller, WINDOW_MS);
					sendsInWindow = 0;
					if (open.length > 0) await open.at(-1)!.run();
				} else if (step === "turn_start") {
					controller.idle = () => false;
					await controller.fire("before_agent_start", { systemPrompt: [] });
				} else if (step === "mute") {
					muted = true;
					await controller.run("flight", { op: "watch", seconds: 0 });
					sendsInWindow = 0;
				} else if (step === "unmute") {
					muted = false;
					await controller.run("flight", { op: "watch", seconds: 5 });
					await Bun.sleep(30);
				}
				const delta = controller.messages.length - prevLen;
				prevLen = controller.messages.length;
				if (muted) expect(delta).toBe(0);
				sendsInWindow += delta;
				expect(sendsInWindow).toBeLessThanOrEqual(1);
			}
			expect(controller.sent).toEqual([]);
			expect(controller.messages).toEqual(expectedCounts.map(customUnread));
		});
	});
});
