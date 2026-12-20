/**
 * Tests of server-backed `flight updates` (`updates.ts` + `server/news.ts`):
 * `/inbox` + `/inbox/read` only (zero CLI subprocesses, zero `markControllerRead` / `getControllerNews`),
 * optional `status: true`, all 7 server `InboxCondition` kinds with `airport check`, `PULL_COUNT` & `PULL_LIMIT` cursor safety, and abort safety.
 */
import { describe, expect, test } from "bun:test";
import { createClient, type InboxCondition } from "../../../client/index.ts";
import { PULL_COUNT } from "../../controller/updates.ts";
import { ALPHA, CONTROLLER_ENV, SPACE, boot, type Rig } from "../../../testing/extension-rig.ts";

const pilotClient = async (rig: Rig, flightId = "a", terminal = "t7", space = SPACE) => {
	const srv = rig.server!;
	const mint = await srv.admin.http.mintToken({ role: "pilot", tower_id: space, flight_id: flightId, terminal_key: terminal });
	return createClient({ baseUrl: srv.running.url, tokenFile: mint.token_file });
};

const addFlight = async (rig: Rig, id = "a", title = "Work on auth", terminal = "t7") => {
	await rig.server!.admin.agents.upsertFlight(SPACE, id, {
		id,
		title,
		charter: "c",
		repo: { key: ALPHA.main, label: ALPHA.label, main: ALPHA.main, folder: null },
		effort: "med",
		terminal,
		launched: 1000,
		copy: { kind: "full", path: `/work/wt/${id}`, branch: `feat/${id}`, base: "refs/remotes/origin/main", custom: null },
	});
};

describe("server-backed flight updates", () => {
	test("flight updates without status uses /inbox and /inbox/read with zero CLI calls or earlier controller/read calls, and omits status", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const pilot = await pilotClient(controller);
		const ticket = await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Fix auth", body: "b" });
		await pilot.messageBoard.createTopic(SPACE, { title: "Check", text: "Need a ruling." });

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
			expect(controller.calls()).toEqual([]);
			expect(urls.some(u => u.includes("/controller/read") || u.includes("/controller/news"))).toBe(false);
			expect(urls.some(u => u.includes(`/towers/${SPACE}/inbox`) && !u.includes("include_status=true"))).toBe(true);
			expect(urls.some(u => u.includes(`POST`) && u.includes(`/towers/${SPACE}/inbox/read`))).toBe(true);

			expect(first.text).toStartWith("2 unread updates, now marked read ");
			expect(first.text).toContain(`Flight a filed #${ticket.id}:`);
			expect(first.text).toContain("Need a ruling.");
			expect(first.text).not.toContain("Queue (");

			const second = await controller.run("flight", { op: "updates" });
			expect(second).toEqual({ text: "No unread updates." });
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("flight updates with status: true requests include_status=true and includes server status above updates", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await addFlight(controller, "a", "Work on auth", "t7");
		const pilot = await pilotClient(controller);
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Task", body: "b" });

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
			expect(controller.calls()).toEqual([]);
			expect(urls.some(u => u.includes(`/towers/${SPACE}/inbox?include_status=true`))).toBe(true);
			expect(out.text).toContain("1 flight");
			expect(out.text).toContain("- a (t7) · Work on auth");
			expect(out.text).toContain("Flight a · Work on auth filed #");
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("renders all 7 server InboxCondition kinds including out_of_contact naming airport check, and marks them read via /inbox/read", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const allConditions: InboxCondition[] = ["ended", "out_of_contact", "blocked", "error", "unregistered", "held", "idle"];
		let markedBody: unknown;
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if ((init?.method ?? "GET") === "GET" && url.includes(`/towers/${SPACE}/inbox`)) {
				return new Response(
					JSON.stringify({
						counts: { total: allConditions.length, updates: 0, messages: 0, conditions: allConditions.length },
						updates: [],
						messages: [],
						conditions: allConditions.map((condition, i) => ({
							flight_terminal: `f${i}@t${i}`,
							condition,
							...(condition === "held" ? { hold_number: 2 } : {}),
						})),
						cursor: 0,
						post_cursor: 0,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (init?.method === "POST" && url.includes(`/towers/${SPACE}/inbox/read`)) {
				markedBody = JSON.parse(String(init.body));
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			const out = await controller.run("flight", { op: "updates" });
			expect(out.isError).toBeUndefined();
			expect(out.text).toContain("7 unread updates, now marked read");
			expect(out.text).toContain("- Flight f0 is ended: run `airport check` in bash");
			expect(out.text).toContain("- Flight f1 is out_of_contact: run `airport check` in bash");
			expect(out.text).toContain("- Flight f2 is blocked: read its screen with `hc read t2 --lines 0`");
			expect(out.text).toContain("- Flight f3 is error: read its screen with `hc read t3 --lines 0`");
			expect(out.text).toContain("- Flight f4 is unregistered: close it and make it again");
			expect(out.text).toContain("- Flight f5 is held 2: read its plan with `flightplan show`");
			expect(out.text).toContain("- Flight f6 is idle: read its ticket's log");
			expect(markedBody).toMatchObject({
				conditions: allConditions.map((condition, i) => ({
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
		const pilot = await pilotClient(controller);
		for (let i = 1; i <= PULL_COUNT + 2; i++) {
			await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: `Task ${i}`, body: "b" });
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

	test("caps partial message pulls at PULL_COUNT and advances post_cursor only past shown messages", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const pilot = await pilotClient(controller);
		for (let i = 1; i <= PULL_COUNT + 2; i++) {
			await pilot.messageBoard.createTopic(SPACE, { title: `Thread ${i}`, text: `Message ${i}` });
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

	test("stops showing long multi-byte messages before PULL_LIMIT bytes and reports remaining unread", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const pilot = await pilotClient(controller);
		const hugeBody = "𐐷".repeat(1950); // 1950 Unicode scalar values = 7800 UTF-8 bytes each; 4 messages exceed 30 KiB PULL_LIMIT
		for (let i = 1; i <= 6; i++) {
			await pilot.messageBoard.createTopic(SPACE, { title: `Wide ${i}`, text: hugeBody });
		}
		const out = await controller.run("flight", { op: "updates" });
		const shown = Number(out.text.match(/^(\d+) unread updates?, now marked read/)?.[1] ?? 0);
		expect(shown).toBeGreaterThan(0);
		expect(shown).toBeLessThan(PULL_COUNT);
		expect(Buffer.byteLength(out.text)).toBeLessThan(31_000);
		expect(out.text).toContain(`${6 - shown} more unread: run \`flight updates\` again.`);
	});

	test("an earlier-session author never gets a currently listed flight's title when status: true", async () => {
		const controller = await boot(CONTROLLER_ENV);
		// Flight 'a' is currently listed in terminal t9, while the pilot entry came from an earlier session at t7.
		await addFlight(controller, "a", "Current session title", "t9");
		const earlierPilot = await pilotClient(controller, "a", "t7");
		await earlierPilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Old session work", body: "b" });
		const out = await controller.run("flight", { op: "updates", status: true });
		expect(out.text).toContain("Flight a (an earlier session) filed #");
		expect(out.text).not.toContain("Flight a · Current session title filed");
	});

	test("an aborted flight updates call throws without marking anything read", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const pilot = await pilotClient(controller);
		await pilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Keep unread", body: "b" });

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
