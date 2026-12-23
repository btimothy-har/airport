/**
 * Shared helpers for the controller's pushed-inbox notifier tests (`look.test.ts`, `look-moments.test.ts`, `look-guards.test.ts`, `window.test.ts`).
 */
import { createClient, type AirportClient } from "../../../client/index.ts";
import { ALPHA, type Rig } from "../../../testing/extension-rig.ts";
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
	await srv.admin.agents.upsertFlight(rig.space, flightId, {
		callsign: flightId,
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

export async function withMockSse(
	controller: Rig,
	body: (push: (updates: number, messages: number, conditions?: number) => Promise<void>) => Promise<void>,
): Promise<void> {
	const realFetch = globalThis.fetch;
	const encoder = new TextEncoder();
	let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
	let intercepted = false;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url.includes("/api/v1/events") && !intercepted) {
			intercepted = true;
			return new Response(new ReadableStream<Uint8Array>({ start(ctrl) { stream = ctrl; } }), {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		}
		return realFetch(input, init);
	}) as typeof fetch;

	try {
		await controller.fire("session_start");
		await waitFor(() => stream !== undefined);
		await body(async (updates, messages, conditions = 0) => {
			const total = updates + messages + conditions;
			const frame = `event: inbox_unread_updated\ndata: ${JSON.stringify({ type: "inbox_unread_updated", data: { tower_id: controller.space, total, updates, messages, conditions } })}\n\n`;
			stream!.enqueue(encoder.encode(frame));
			await Bun.sleep(30);
		});
	} finally {
		try { stream?.close(); } catch { /* already closed */ }
		globalThis.fetch = realFetch;
	}
}
