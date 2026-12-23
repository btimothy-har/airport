/**
 * Shared helpers for the controller's pushed-inbox notifier tests (`look.test.ts`, `look-moments.test.ts`, `look-guards.test.ts`, `window.test.ts`).
 */
import { createClient } from "../../../client/index.ts";
import type { Rig } from "../../../testing/extension-rig.ts";
import { UNREAD_CUSTOM_TYPE } from "../../controller/look.ts";
import { unreadLine } from "../../controller/updates.ts";
import { ASIDE_CUSTOM_DELIVERY } from "../../shared/turns.ts";

export const customUnread = (count: number) => [
	{ customType: UNREAD_CUSTOM_TYPE, content: unreadLine(count), display: true, attribution: "agent" },
	ASIDE_CUSTOM_DELIVERY,
];

export const activeTimers = (rig: Rig, ms?: number) =>
	rig.delayed.filter(t => !t.cleared && (ms === undefined || t.ms === ms));
export const pilotClient = async (rig: Rig, flightId = "a", terminal = "t7") => {
	const srv = rig.server!;
	const mint = await srv.admin.http.mintToken({ role: "pilot", tower_id: rig.space, flight_id: flightId, terminal_key: terminal });
	return createClient({ baseUrl: srv.running.url, tokenFile: mint.token_file });
};

export const waitFor = async (predicate: () => boolean, timeoutMs = 4000): Promise<void> => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(20);
	}
	throw new Error("timed out waiting for controller inbox push");
};

export const waitForLive = async (rig: Rig): Promise<void> => {
	const admin = rig.server!.admin.agents;
	const deadline = Date.now() + 4000;
	while (Date.now() < deadline) {
		const row = (await admin.listSessions(rig.space, `controller:${rig.space}`)).find(r => r.key === `controller:${rig.space}`);
		if (row?.presence === "live") return;
		await Bun.sleep(20);
	}
	throw new Error("controller SSE stream did not become live");
};
