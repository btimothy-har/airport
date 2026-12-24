/**
 * Tests of server-backed `flight updates` (`updates.ts` + `server/news.ts`):
 * `/inbox` + `/inbox/read` only (zero CLI subprocesses),
 * optional `status: true`, all 6 server `InboxCondition` kinds, `PULL_COUNT` & `PULL_LIMIT` cursor safety, and abort safety.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createClient, type InboxCondition } from "../../../client/index.ts";
import { PULL_COUNT } from "../../controller/updates.ts";
import { ALPHA, CONTROLLER_ENV, boot, closeRigs, type Rig } from "../../../testing/extension-rig.ts";

afterEach(closeRigs);
afterAll(closeRigs);
const pilotClient = async (rig: Rig, flightId = "a", terminal = "t7", space = rig.space) => {
	const srv = rig.server!;
	let flight = (await srv.admin.agents.listFlights(space)).find(f => f.callsign === flightId);
	if (!flight) {
		await addFlight(rig, flightId, `Work on ${flightId}`, terminal);
		flight = (await srv.admin.agents.listFlights(space)).find(f => f.callsign === flightId);
	}
	if (!flight) throw new Error(`flight ${flightId} not found in tower ${space}`);
	const mint = await srv.admin.http.mintToken({ role: "pilot", tower_id: space, flight_id: flight.id });
	return createClient({ baseUrl: srv.running.url, tokenFile: mint.token_file });
};

const addFlight = async (rig: Rig, id = "a", title = "Work on auth", terminal = "t7") =>
	rig.server!.admin.agents.createFlight(rig.space, {
		callsign: id,
		title,
		charter: "c",
		repo: { key: ALPHA.main, label: ALPHA.label, main: ALPHA.main, folder: null },
		effort: "med",
		terminal,
		launched: Date.now(),
		copy: { kind: "full", path: `/work/wt/${id}`, branch: `feat/${id}`, base: "refs/remotes/origin/main" },
	});

describe("server-backed flight updates", () => {
	test("flight updates without status uses /inbox and /inbox/read with zero CLI calls, and omits status", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const flightA = await addFlight(controller, "a", "Work on auth", "t7");
		const pilot = await pilotClient(controller);
		const ticket = await pilot.tickets.create({ place_key: ALPHA.main, title: "Fix auth", body: "b" });
		await pilot.machine.sendMessage(controller.space, { to: "controller", text: "Need a ruling." });

		const urls: string[] = [];
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			urls.push(`${init?.method ?? "GET"} ${url}`);
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			const first = await controller.run("flight", { op: "updates" });
			expect(first.isError).toBeUndefined();
			expect(urls.some(u => u.includes(`/towers/${controller.space}/inbox`) && !u.includes("include_status=true"))).toBe(true);
			expect(urls.some(u => u.includes(`POST`) && u.includes(`/towers/${controller.space}/inbox/read`))).toBe(true);

			expect(first.text).toStartWith("2 unread updates, now marked read ");
			expect(first.text).toContain(`Flight a (${flightA.id}) filed #${ticket.id}:`);
			expect(first.text).toContain(`- From flight a (${flightA.id}) · Work on auth,`);
			expect(first.text).toContain("  | Need a ruling.");
			expect(first.text).not.toContain("Queue (");

			const second = await controller.run("flight", { op: "updates" });
			expect(second).toEqual({ text: "No unread updates." });
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("flight updates with status: true requests include_status=true and includes server status above updates", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const flightA = await addFlight(controller, "a", "Work on auth", "t7");
		const pilot = await pilotClient(controller);
		await pilot.tickets.create({ place_key: ALPHA.main, title: "Task", body: "b" });

		const urls: string[] = [];
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			urls.push(`${init?.method ?? "GET"} ${url}`);
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			const out = await controller.run("flight", { op: "updates", status: true });
			expect(out.isError).toBeUndefined();
			expect(urls.some(u => u.includes(`/towers/${controller.space}/inbox?include_status=true`))).toBe(true);
			expect(out.text).toContain("1 flight");
			expect(out.text).toContain(`- a (${flightA.id}) (t7) · Work on auth`);
			expect(out.text).toContain(`Flight a (${flightA.id}) · Work on auth filed #`);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("renders all 6 server InboxCondition kinds and marks them read via /inbox/read", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const allConditions: InboxCondition[] = ["ended", "blocked", "error", "unregistered", "held", "idle"];
		let markedBody: unknown;
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if ((init?.method ?? "GET") === "GET" && url.includes(`/towers/${controller.space}/inbox`)) {
				return new Response(
					JSON.stringify({
						counts: { total: allConditions.length, updates: 0, messages: 0, conditions: allConditions.length },
						updates: [],
						messages: [],
						conditions: allConditions.map((condition, i) => ({
							flight_id: `fl_${String(i).padStart(16, "0")}`,
							flight_terminal: `f${i}@t${i}`,
							condition,
							...(condition === "held" ? { hold_number: 2 } : {}),
						})),
						cursor: 0,
						message_cursor: 0,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (init?.method === "POST" && url.includes(`/towers/${controller.space}/inbox/read`)) {
				markedBody = JSON.parse(String(init.body));
				return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			const out = await controller.run("flight", { op: "updates" });
			expect(out.isError).toBeUndefined();
			expect(out.text).toContain("6 unread updates, now marked read");
			expect(out.text).toContain("- Flight f0 (fl_0000000000000000) is ended: bring it to the user with whether you would start it again");
			expect(out.text).toContain("- Flight f1 (fl_0000000000000001) is blocked: read its screen with `hc read t1 --lines 0`");
			expect(out.text).toContain("- Flight f2 (fl_0000000000000002) is error: read its screen with `hc read t2 --lines 0`");
			expect(out.text).toContain("- Flight f3 (fl_0000000000000003) is unregistered: close it and make it again");
			expect(out.text).toContain("- Flight f4 (fl_0000000000000004) is held 2: read its plan with `flightplan status` (using the plan id from `flight status`): a plan is held when the pilot declined a blocking item, a third or later look left blocking items, a checker failed, or the pilot asked for a plan change.");
			expect(out.text).toContain("- Flight f5 (fl_0000000000000005) is idle: read its ticket's log");
			expect(markedBody).toMatchObject({
				conditions: allConditions.map((condition, i) => ({
					flight_id: `fl_${String(i).padStart(16, "0")}`,
					flight_terminal: `f${i}@t${i}`,
					condition,
					...(condition === "held" ? { hold_number: 2 } : {}),
				})),
			});
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("caps partial pulls at PULL_COUNT and advances cursors only past shown items", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await addFlight(controller, "a");
		const pilot = await pilotClient(controller);
		for (let i = 1; i <= PULL_COUNT + 2; i++) {
			await pilot.tickets.create({ place_key: ALPHA.main, title: `Task ${i}`, body: "b" });
		}
		const first = await controller.run("flight", { op: "updates" });
		expect(first.text).toStartWith(`${PULL_COUNT} unread updates, now marked read`);
		expect(first.text).toContain("2 more unread: run `flight updates` again.");

		const second = await controller.run("flight", { op: "updates" });
		expect(second.text).toStartWith("2 unread updates, now marked read");
		expect(second.text).not.toContain("more unread");

		const third = await controller.run("flight", { op: "updates" });
		expect(third).toEqual({ text: "No unread updates." });
	});

	test("caps partial message pulls at PULL_COUNT and advances message_cursor only past shown messages", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await addFlight(controller, "a");
		const pilot = await pilotClient(controller);
		for (let i = 1; i <= PULL_COUNT + 2; i++) {
			await pilot.machine.sendMessage(controller.space, { to: "controller", text: `Message ${i}` });
		}
		const first = await controller.run("flight", { op: "updates" });
		expect(first.text).toStartWith(`${PULL_COUNT} unread updates, now marked read`);
		expect(first.text).toContain("2 more unread: run `flight updates` again.");
		expect((await controller.server!.admin.agents.getControllerState(controller.space)).message_cursor).toBe(PULL_COUNT);

		const second = await controller.run("flight", { op: "updates" });
		expect(second.text).toStartWith("2 unread updates, now marked read");
		expect(second.text).not.toContain("more unread");
		expect((await controller.server!.admin.agents.getControllerState(controller.space)).message_cursor).toBe(PULL_COUNT + 2);

		const third = await controller.run("flight", { op: "updates" });
		expect(third).toEqual({ text: "No unread updates." });
	});

	async function runScriptedInbox(
		controller: Rig,
		inbox: Record<string, unknown>,
		flights: Record<string, unknown>[] = [],
		includeStatus = false,
	): Promise<{ text: string; isError?: boolean; markedBody: unknown }> {
		let markedBody: unknown;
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
				markedBody = JSON.parse(String(init?.body));
				return json({ total: 0, updates: 0, messages: 0, conditions: 0 });
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			const out = await controller.run("flight", { op: "updates", ...(includeStatus ? { status: true } : {}) });
			return { ...out, markedBody };
		} finally {
			globalThis.fetch = realFetch;
		}
	}

	test.each([
		["a message without a sender id uses its callsign alone", undefined, "owl-1"],
		["a closed sender keeps its id after callsign reuse", "fl_0000000000000001", "owl-1 (fl_0000000000000001)"],
	])("pilot and program message headings: %s", async (_case, senderFlightId, senderLabel) => {
		const controller = await boot({ ...CONTROLLER_ENV, AIRPORT_SERVER_URL: "http://127.0.0.1:1" }, { server: false });
		const now = Date.now();
		const out = await runScriptedInbox(
			controller,
			{
				counts: { total: 2, updates: 0, messages: 2, conditions: 0 },
				updates: [],
				messages: [
					{ id: 10, tower_id: controller.space, sender_kind: "pilot", sender: "owl-1", sender_flight_id: senderFlightId, recipient: "controller", text: "Need a ruling.", at: now },
					{ id: 11, tower_id: controller.space, sender_kind: "program", recipient: "controller", text: "Flight owl-1 build passed its estimate.\nCheck the diff size.", at: now },
				],
				conditions: [],
				cursor: 0,
				message_cursor: 11,
			},
			[{ id: "fl_0000000000000002", callsign: "owl-1", title: "New flight's work", terminal: "t9", status: "open", repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main }, copy: { kind: "full", path: "/work/wt/owl-1", branch: "wt/owl-1", base: "main" } }],
		);
		expect(out.isError).toBeUndefined();
		expect(out.text).toContain("2 unread updates, now marked read");
		expect(out.text).toContain(`- From flight ${senderLabel}, just now:\n  | Need a ruling.`);
		expect(out.text).not.toContain("fl_0000000000000002");
		expect(out.text).not.toContain("New flight's work");
		expect(out.text).toContain("- From airport, just now:\n  | Flight owl-1 build passed its estimate.\n  | Check the diff size.");
		expect(out.markedBody).toEqual({ cursor: 0, message_cursor: 11, conditions: [] });
	});

	test("stops showing long multi-byte messages before PULL_LIMIT bytes and reports remaining unread", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await addFlight(controller, "a");
		const pilot = await pilotClient(controller);
		const hugeBody = "𐐷".repeat(1950); // 1950 Unicode scalar values = 7800 UTF-8 bytes each; 4 messages exceed 30 KiB PULL_LIMIT
		for (let i = 1; i <= 6; i++) {
			await pilot.machine.sendMessage(controller.space, { to: "controller", text: hugeBody });
		}
		const out = await controller.run("flight", { op: "updates" });
		const shown = Number(out.text.match(/^(\d+) unread updates?, now marked read/)?.[1] ?? 0);
		expect(shown).toBeGreaterThan(0);
		expect(shown).toBeLessThan(PULL_COUNT);
		expect(Buffer.byteLength(out.text)).toBeLessThan(31_000);
		expect(out.text).toContain(`${6 - shown} more unread: run \`flight updates\` again.`);
	});

	test.each([
		["without status", false, (oldId: string) => `Flight a (${oldId}) filed #`],
		["with status: true", true, (oldId: string) => `Flight a (${oldId}) (closed) filed #`],
	])("a closed flight whose callsign and terminal are reused keeps its own id %s", async (_case, includeStatus, expected) => {
		const controller = await boot(CONTROLLER_ENV);
		const oldFlight = await addFlight(controller, "a", "Old session title", "t7");
		const earlierPilot = await pilotClient(controller, "a", "t7");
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

	test("cross-tower filings use author_tower_id, program session-end releases name no flight, and conditions match open flights by flight_id", async () => {
		const controller = await boot({ ...CONTROLLER_ENV, AIRPORT_SERVER_URL: "http://127.0.0.1:1" }, { server: false });
		const now = Date.now();
		const out = await runScriptedInbox(
			controller,
			{
				counts: { total: 4, updates: 2, messages: 0, conditions: 2 },
				updates: [
					{ id: 5, ticket_id: 3, state: "new", kind: "filed", author: `${controller.space}/owl-1@t9`, author_flight_id: "fl_0000000000000099", author_tower_id: "tw_other", text: "", closed_as: null, at: now },
					{ id: 6, ticket_id: 4, state: "ready", kind: "release_session_end", author: "program", text: "the flight was closed", closed_as: null, at: now },
				],
				messages: [],
				conditions: [
					{ flight_id: "fl_0000000000000002", flight_terminal: "stale@t0", condition: "blocked" },
					{ flight_id: "fl_0000000000000001", flight_terminal: "owl-1@t7", condition: "error" },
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

	test("controller ticket list queries placesFiledBy with its controller agent_id, never controller:<tower>", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		const filed = await controller.run("ticket", { op: "file", title: "Track me", text: "details" });
		expect(filed.isError).toBeUndefined();
		const placeUrls: string[] = [];
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/tickets/places")) placeUrls.push(url);
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			const listed = await controller.run("ticket", { op: "list" });
			expect(listed.isError).toBeUndefined();
			expect(listed.text).toContain("Track me");
			expect(placeUrls.length).toBeGreaterThan(0);
			expect(placeUrls[0]).toMatch(/filed_by=ag_[0-9a-f]{16}/);
			expect(placeUrls[0]).not.toContain("controller%3A");
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("an aborted flight updates call throws without marking anything read", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await addFlight(controller, "a");
		const pilot = await pilotClient(controller);
		await pilot.tickets.create({ place_key: ALPHA.main, title: "Keep unread", body: "b" });

		const ac = new AbortController();
		ac.abort();
		const flightTool = controller.tools.find(t => t.name === "flight")!;
		const aborted = await flightTool.execute("c1", { op: "updates" }, ac.signal, undefined, controller.ctx());
		expect({ text: aborted.content[0].text, isError: aborted.isError }).toEqual({ text: "the call was stopped: nothing was marked read", isError: true });
		// The update is still unread on the next call.
		const next = await controller.run("flight", { op: "updates" });
		expect(next.text).toStartWith("1 unread update, now marked read");
	});
});
