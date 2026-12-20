/**
 * Tests of the controller's pushed-inbox notifier (`look.ts` + `register.ts`):
 * zero polling timers, real-server `inbox_unread_updated` count-only pushes, busy deferral + `afterTurn`,
 * total-0 cancellation, and `flight watch` mute/unmute.
 */
import { describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { unreadLine } from "../../controller/updates.ts";
import { AFTER_TURN_MS } from "../../shared/turns.ts";
import { ALPHA, CONTROLLER_ENV, SPACE, boot, type Rig } from "../../../testing/extension-rig.ts";

const pilotClient = async (rig: Rig, flightId = "a", terminal = "t7") => {
	const srv = rig.server!;
	const mint = await srv.admin.http.mintToken({ role: "pilot", tower_id: SPACE, flight_id: flightId, terminal_key: terminal });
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
		const row = (await admin.listSessions(SPACE, `controller:${SPACE}`)).find(r => r.key === `controller:${SPACE}`);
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
		// E1, R1: zero interval timers at start and after flight watch.
		expect(controller.timers).toEqual([]);
		expect(await controller.run("flight", { op: "watch", seconds: 10 })).toEqual({ text: "watching every 10 s" });
		expect(controller.timers).toEqual([]);

		// E2, R2: a pilot files a ticket and posts a board message; pushed line carries ONLY the count, zero item text.
		const pilot = await pilotClient(controller);
		const ticket = await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Secret ticket title XYZ", body: "Secret body" });
		await waitFor(() => controller.sent.length === 1);
		expect(controller.sent).toEqual([[unreadLine(1), { attribution: "agent" }]]);
		const [pushed] = controller.sent[0];
		expect(pushed).not.toContain("Secret ticket title XYZ");
		expect(pushed).not.toContain(`#${ticket.id}`);
		expect(pushed).not.toContain("flight a");

		// A pilot message with distinct secret text pushes count 2 with zero message text.
		await pilot.messageBoard.createTopic(SPACE, { title: "Question", text: "secret pilot body 999" });
		await waitFor(() => controller.sent.length === 2);
		expect(controller.sent[1]).toEqual([unreadLine(2), { attribution: "agent" }]);
		expect(controller.sent[1][0]).not.toContain("secret pilot body 999");
		expect(controller.calls()).toEqual([]);
	});

	test("defers pushes received while busy until AFTER_TURN_MS after terminal agent_end, cancels when total drops to 0 or on shutdown, and ignores non-terminal agent_end", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		await waitForLive(controller);
		// E3, R3: busy controller receives zero pushes mid-turn.
		controller.idle = () => false;
		const pilot = await pilotClient(controller);
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "First", body: "b" });
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Second", body: "b" });
		await Bun.sleep(150); // Let SSE inbox_unread_updated(2) arrive while busy.
		expect(controller.sent).toEqual([]);

		// Non-terminal agent_end arms no timer.
		await controller.fire("agent_end", { willContinue: true });
		expect(controller.delayed.filter(t => !t.cleared)).toEqual([]);

		// Terminal agent_end arms one AFTER_TURN_MS timeout; firing it once idle sends unreadLine(2).
		await controller.fire("agent_end", { willContinue: false });
		const armed = controller.delayed.filter(t => !t.cleared);
		expect(armed).toHaveLength(1);
		expect(armed[0].ms).toBe(AFTER_TURN_MS);
		controller.idle = () => true;
		await armed[0].run();
		expect(controller.sent).toEqual([[unreadLine(2), { attribution: "agent" }]]);

		// Clearing unread (total -> 0) before afterTurn fires cancels the deferred notice.
		controller.idle = () => false;
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Third", body: "b" });
		await Bun.sleep(150); // Let SSE inbox_unread_updated(3) arrive while busy.
		const before2 = controller.delayed.length;
		await controller.fire("agent_end", { willContinue: false });
		expect(controller.delayed).toHaveLength(before2 + 1);
		const armed2 = controller.delayed.at(-1)!;
		await controller.run("flight", { op: "updates" });
		await Bun.sleep(100); // Let markInboxRead + SSE total=0 clear the pending timer.
		expect(armed2.cleared).toBe(true);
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

		// E4: mute with watch 0.
		expect(await controller.run("flight", { op: "watch", seconds: 0 })).toEqual({ text: "the watch is off" });
		const pilot = await pilotClient(controller);
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Muted", body: "b" });
		await Bun.sleep(150); // Confirm no push while muted.
		expect(controller.sent).toEqual([]);

		// Re-enable with watch 5; unmuting immediately surfaces the already-unread item without waiting for another change.
		expect(await controller.run("flight", { op: "watch", seconds: 5 })).toEqual({ text: "watching every 5 s" });
		await waitFor(() => controller.sent.length === 1);
		expect(controller.sent[0]).toEqual([unreadLine(1), { attribution: "agent" }]);

		// Firing the 60 s footer/repair tick while healthy does NOT reconnect or re-send the same unread count.
		for (const timer of controller.footer) await timer.run();
		await Bun.sleep(150);
		expect(controller.sent).toHaveLength(1);
	});
});
