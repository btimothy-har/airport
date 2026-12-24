import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { ALPHA, CONTROLLER_ENV, boot, closeRigs, type Rig } from "../../../testing/extension-rig.ts";

afterEach(closeRigs);
afterAll(closeRigs);

const addFlight = async (rig: Rig, callsign = "a", title = "Work on auth", terminal = "t7") =>
	rig.server!.admin.agents.createFlight(rig.space, {
		callsign,
		title,
		charter: "c",
		repo: { key: ALPHA.main, label: ALPHA.label, main: ALPHA.main, folder: null },
		effort: "med",
		terminal,
		launched: Date.now(),
		copy: { kind: "full", path: `/work/wt/${callsign}`, branch: `feat/${callsign}`, base: "refs/remotes/origin/main" },
	});

const pilotClient = async (rig: Rig, flightId: string) => {
	const srv = rig.server!;
	const mint = await srv.admin.http.mintToken({ role: "pilot", tower_id: rig.space, flight_id: flightId });
	return createClient({ baseUrl: srv.running.url, tokenFile: mint.token_file });
};

async function runScriptedInbox(
	controller: Rig,
	inbox: Record<string, unknown>,
	flights: Record<string, unknown>[] = [],
	includeStatus = false,
): Promise<{ text: string; isError?: boolean }> {
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const method = init?.method ?? "GET";
		const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
		if (method === "GET" && url.endsWith(`/towers/${controller.space}`)) {
			return json({ id: controller.space, place_key: ALPHA.main, place_path: ALPHA.main, repo_label: ALPHA.label, label: "alpha", reports_enabled: true, created_at: 1000, ended_at: null });
		}
		if (method === "GET" && url.endsWith(`/towers/${controller.space}/flights`)) return json({ flights });
		if (method === "GET" && url.includes(`/towers/${controller.space}/inbox`)) return json(inbox);
		if (method === "POST" && url.includes(`/towers/${controller.space}/inbox/read`)) {
			return json({ total: 0, updates: 0, messages: 0, conditions: 0 });
		}
		return realFetch(input, init);
	}) as typeof fetch;
	try {
		return await controller.run("flight", { op: "updates", ...(includeStatus ? { status: true } : {}) });
	} finally {
		globalThis.fetch = realFetch;
	}
}

describe("controller updates view flight-id matching", () => {
	test.each([
		["without status", false, (oldId: string) => `Flight a (${oldId}) filed #`],
		["with status: true", true, (oldId: string) => `Flight a (${oldId}) (closed) filed #`],
	])("a closed flight whose callsign and terminal are reused keeps its own id %s", async (_case, includeStatus, expected) => {
		const controller = await boot(CONTROLLER_ENV);
		const oldFlight = await addFlight(controller, "a", "Old session title", "t7");
		const earlierPilot = await pilotClient(controller, oldFlight.id);
		await earlierPilot.tickets.create({ place_key: ALPHA.main, title: "Old session work", body: "b" });
		await controller.server!.admin.agents.deleteFlight(controller.space, oldFlight.id);
		const currentFlight = await addFlight(controller, "a", "Current session title", "t7");
		const out = await controller.run("flight", { op: "updates", ...(includeStatus ? { status: true } : {}) });
		expect(out.isError).toBeUndefined();
		expect(out.text).toContain(expected(oldFlight.id));
		expect(out.text).not.toContain(`Flight a (${currentFlight.id}) · Current session title filed`);
		expect(out.text).not.toContain(`Flight a (${currentFlight.id}) filed`);
		expect(out.text).not.toContain("(an earlier session)");
	});

	test("cross-tower filings use author_tower_id, session-end releases name no flight, and conditions match open flights by flight_id", async () => {
		const controller = await boot({ ...CONTROLLER_ENV, AIRPORT_SERVER_URL: "http://127.0.0.1:1" }, { server: false });
		const now = Date.now();
		const out = await runScriptedInbox(
			controller,
			{
				counts: { total: 4, updates: 2, messages: 0, conditions: 2 },
				updates: [
					{ id: 5, ticket_id: 3, state: "new", kind: "filed", author: `${controller.space}/owl-1@t9`, author_flight_id: "fl_0000000000000099", author_callsign: "owl-1", author_tower_id: "tw_other", text: "", closed_as: null, at: now },
					{ id: 6, ticket_id: 4, state: "ready", kind: "release_session_end", author: "program", text: "the flight was closed", closed_as: null, at: now },
				],
				messages: [],
				conditions: [
					{ flight_id: "fl_0000000000000002", callsign: "stale", terminal: "t0", condition: "blocked" },
					{ flight_id: "fl_0000000000000001", callsign: "owl-1", terminal: "t7", condition: "error" },
				],
				cursor: 6,
				message_cursor: 0,
				status: {
					tower_id: controller.space,
					label: "alpha",
					server_commit: "dev",
					flights: [{ id: "fl_0000000000000002", callsign: "owl-1", title: "New work", terminal: "t9", presence: "live", activity: "idle", holds: [], assigned: [] }],
					queue: { ready: [], fresh: [], done: [] },
				},
			},
			[{ id: "fl_0000000000000002", callsign: "owl-1", title: "New work", terminal: "t9", status: "open", repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main }, copy: { kind: "full", path: "/work/wt/owl-1", branch: "wt/owl-1", base: "main" } }],
			true,
		);
		expect(out.isError).toBeUndefined();
		expect(out.text).toContain("- A flight of another tower filed #3:");
		expect(out.text).toContain("- #4 went back to the queue: its flight's session ended;");
		expect(out.text).not.toContain("flight program");
		expect(out.text).toContain("- Flight owl-1 (fl_0000000000000002) is blocked: read its screen with `hc read t9 --lines 0`");
		expect(out.text).toContain("- Flight owl-1 (fl_0000000000000001) is error: read its screen with `hc read t7 --lines 0`");
	});

	test("registered controller ticket list succeeds against the real server", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		const filed = await controller.run("ticket", { op: "file", title: "Track me", text: "details" });
		expect(filed.isError).toBeUndefined();
		const listed = await controller.run("ticket", { op: "list" });
		expect(listed.isError).toBeUndefined();
		expect(listed.text).toContain("Track me");
	});
});
