/**
 * Shared helpers for the controller's pushed-inbox notifier tests (`look.test.ts`, `look-moments.test.ts`, `look-guards.test.ts`).
 */
import { createClient, type AirportClient } from "../../../client/index.ts";
import { ALPHA, type Rig } from "../../../testing/extension-rig.ts";

export const pilotClient = async (rig: Rig, flightId = "a", terminal = "t7") => {
	const srv = rig.server!;
	await srv.admin.agents.upsertFlight(rig.space, flightId, {
		id: flightId,
		title: `Flight ${flightId}`,
		charter: "c",
		repo: { key: ALPHA.main, label: ALPHA.label, main: ALPHA.main, folder: null },
		effort: "med",
		terminal,
		launched: Date.now(),
		copy: { kind: "full", path: `/work/wt/${flightId}`, branch: `feat/${flightId}`, base: "refs/remotes/origin/main" },
	});
	const mint = await srv.admin.http.mintToken({ role: "pilot", tower_id: rig.space, flight_id: flightId, terminal_key: terminal });
	return createClient({ baseUrl: srv.running.url, tokenFile: mint.token_file });
};

export const sendToController = (pilot: AirportClient, space: string, text: string) =>
	pilot.machine.sendMessage(space, { to: "controller", text });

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
