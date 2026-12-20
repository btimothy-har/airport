/**
 * The controller's pull of updates with `flight updates`.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient, type AirportClient, type ControllerNewsResponse, type ControllerState } from "../../../client/index.ts";
import { gitSandbox } from "../../../testing/world.ts";
import { mintTokenFile } from "../../../testing/server.ts";
import { SPACE, FOOTER, ALPHA, BRAVO, CONTROLLER_ENV, type FlightStatus, type Rig, boot, polling, unread, blocked, roundOver, closeRigs } from "../../../testing/extension-rig.ts";
import { pulled, pulledMessages, statusBlock, statusWithText, conditionLine, asked, pullOver, more, pullAll, shownLines, listed } from "../../../testing/extension-poll.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

async function pilotClient(rig: Rig, flightId: string, terminal: string, towerId = SPACE): Promise<AirportClient> {
	const { token } = await mintTokenFile(rig.server!.running, { role: "pilot", tower_id: towerId, flight_id: flightId, terminal_key: terminal });
	return createClient({ baseUrl: rig.server!.running.url, token });
}

function controllerClient(rig: Rig): AirportClient {
	return createClient({ baseUrl: rig.server!.running.url, token: fs.readFileSync(rig.server!.tokenFile, "utf8").trim() });
}

async function marked(rig: Rig): Promise<Record<string, string>> {
	const state = await rig.server!.admin.agents.getControllerState(SPACE);
	return Object.fromEntries(
		state.conditions.map(entry => [
			entry.flight_terminal,
			entry.hold_number !== undefined && entry.hold_number !== null ? `${entry.condition} ${entry.hold_number}` : entry.condition,
		]),
	);
}

async function cursorOf(rig: Rig): Promise<{ log_cursor: number; post_cursor: number }> {
	const state = await rig.server!.admin.agents.getControllerState(SPACE);
	return { log_cursor: state.log_cursor, post_cursor: state.post_cursor };
}

async function registerFlightA(rig: Rig): Promise<void> {
	await rig.server!.admin.agents.upsertFlight(SPACE, "a", {
		id: "a",
		title: "A",
		charter: "A",
		repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main },
		terminal: "t7",
		launched: 1_000,
		copy: { path: path.join(rig.dir, "wt-a"), branch: "wt/a", base: "main" },
	});
}

async function pilotDone(rig: Rig, flightId = "a", terminal = "t7"): Promise<number> {
	const admin = rig.server!.admin.tickets;
	const pilot = await pilotClient(rig, flightId, terminal);
	const ticket = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Fix the parser", body: "Make it accept tabs." });
	await admin.postUpdate(ticket.id, { state: "ready", text: "" });
	await pilot.tickets.postUpdate(ticket.id, { state: "claimed", text: "" });
	await pilot.tickets.postUpdate(ticket.id, { state: "done", text: "SECRET report" });
	return ticket.id;
}

async function reportedDone(rig: Rig, count: number, closeIndices: number[] = []): Promise<number[]> {
	const admin = rig.server!.admin.tickets;
	const pilot = await pilotClient(rig, "a", "t7");
	const ids: number[] = [];
	for (let i = 0; i < count; i++) {
		const ticket = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: `Task ${i + 1}`, body: "Body" });
		await admin.postUpdate(ticket.id, { state: "ready", text: "" });
		await pilot.tickets.postUpdate(ticket.id, { state: "claimed", text: "" });
		await pilot.tickets.postUpdate(ticket.id, { state: "done", text: "SECRET report" });
		ids.push(ticket.id);
	}
	for (const index of closeIndices) {
		await admin.postUpdate(ids[index], { state: "closed", text: "merged", closed_as: "merged" });
	}
	return ids;
}

async function doneEntryId(rig: Rig, ticketId: number): Promise<number> {
	const view = await rig.server!.admin.tickets.get(ticketId);
	const entry = view.updates.findLast(u => u.state === "done");
	if (!entry) throw new Error(`no done entry on #${ticketId}`);
	return entry.id;
}

describe("the poll", () => {
	test("a pull shows one line for each news entry of a kind it knows, in order, naming the flight as the text between the first / and the last @ of the author, or the whole name when it has no such part", async () => {
		const controller = await polling();
		const rows = [
			["done", "sp1/a@t7", 5, "Flight a reports done on #5."],
			["release", "sp1/b@t3", 6, "#6 went back to the queue: flight b let it go."],
			["file", "sp1/a@t7", 7, "Flight a filed #7."],
			["release_session_end", "sp1/c@t9", 8, "#8 went back to the queue: the session of flight c ended."],
			["file", "sp2/x@t1", 9, "A flight of another tower filed #9."],
			["file", "sp10/a@t7", 10, "A flight of another tower filed #10."],
			["done", "sp1/a@b@t7", 12, "Flight a@b reports done on #12."],
			["release", "sp1/x/y@t7", 13, "#13 went back to the queue: flight x/y let it go."],
			["file", "SP1/a@t7", 14, "A flight of another tower filed #14."],
			["release_session_end", "controller:sp1", 15, "#15 went back to the queue: its flight's session ended."],
			["done", "sp1/a", 16, "Flight sp1/a (an earlier session) reports done on #16."],
			["release", "a@t7", 17, "#17 went back to the queue: flight a@t7 let it go."],
			["done", "lonely", 18, "Flight lonely reports done on #18."],
			["file", "sp1", 19, "A flight of another tower filed #19."],
			["file", "xsp1/a@t1", 20, "A flight of another tower filed #20."],
			["file", "controller:sp1", 21, "A flight of another tower filed #21."],
			["done", "sp1/a@t2", 22, "Flight a (an earlier session) reports done on #22."],
		] as const;
		const entries = rows.map(([kind, author, id]) => ({ id, ticket_id: id, kind, author, at: 1_000, text: "" }));
		const newsUrl = `${controller.server!.running.url}/api/v1/towers/${SPACE}/controller/news`;
		const fetchFromServer = globalThis.fetch;
		// Some author spellings cannot be minted as tokens; script only the news payload and keep the real read cursor.
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: URL | RequestInfo, init?: RequestInit) => {
			const response = await fetchFromServer(input, init);
			if (String(input) !== newsUrl || !response.ok) return response;
			const news: ControllerNewsResponse = await response.json();
			const { log_cursor } = await cursorOf(controller);
			return Response.json({ ...news, updates: entries.filter(entry => entry.id > log_cursor), cursor: 22 });
		}) as typeof fetch);
		try {
			const flights = listed("a", "b", "c", "a@b", "x/y", "sp1/a");
			const answers = [await pullOver(controller, flights), await pullOver(controller, flights), await pullOver(controller, flights), await pullOver(controller, flights)];
			expect(shownLines(answers)).toEqual(rows.map(([, , , line]) => asked(line)));
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("a released entry by the controller whose text starts with `its tower's workspace is gone` shows the line for an earlier tower's closed flight; another text keeps the session line", async () => {
		const controller = await polling();
		const admin = controller.server!.admin.tickets;
		const ctrl = controllerClient(controller);
		const pilot = await pilotClient(controller, "a", "t7");
		const reasons = [
			"its tower's workspace is gone: flight a was closed",
			"its tower's workspace is gone: flight a was closed; branch wt/x",
			"the flight was closed",
			"an earlier note: its tower's workspace is gone",
		];
		const ids: number[] = [];
		for (const reason of reasons) {
			const ticket = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Task", body: "Body" });
			await admin.postUpdate(ticket.id, { state: "ready", text: "" });
			await pilot.tickets.postUpdate(ticket.id, { state: "claimed", text: "" });
			await ctrl.tickets.releaseAll({ holder: `${SPACE}/a@t7`, reason });
			ids.push(ticket.id);
		}
		const lines = [
			`#${ids[0]} went back to the queue: a flight of an earlier tower of this folder was closed, its workspace being gone.`,
			`#${ids[1]} went back to the queue: a flight of an earlier tower of this folder was closed, its workspace being gone.`,
			`#${ids[2]} went back to the queue: its flight's session ended.`,
			`#${ids[3]} went back to the queue: its flight's session ended.`,
		];
		expect(await roundOver(controller, [])).toEqual([unread(lines.length)]);
		expect(shownLines(await pullAll(controller, []))).toEqual(lines.map(asked));
	});

	test("a pull shows a line for each news entry whatever their number, two that read the same included: an entry given twice and a long pull lose none", async () => {
		const controller = await polling();
		const admin = controller.server!.admin.tickets;
		const pilotA = await pilotClient(controller, "a", "t7");
		const pilotB = await pilotClient(controller, "b", "t3");
		const expected: string[] = [];
		const first = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Repeated", body: "Body" });
		await admin.postUpdate(first.id, { state: "ready", text: "" });
		await registerFlightA(controller);
		for (let i = 0; i < 2; i++) {
			if (i > 0) await admin.assign(first.id, { terminal_key: "t7", text: "" });
			await pilotA.tickets.postUpdate(first.id, { state: "claimed", text: "" });
			await pilotA.tickets.postUpdate(first.id, { state: "done", text: "done" });
			expected.push(`Flight a reports done on #${first.id}.`);
		}
		const second = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Let go twice", body: "Body" });
		await admin.postUpdate(second.id, { state: "ready", text: "" });
		for (let i = 0; i < 2; i++) {
			await pilotA.tickets.postUpdate(second.id, { state: "claimed", text: "" });
			await pilotA.tickets.postUpdate(second.id, { state: "ready", text: "letting go" });
			expected.push(`#${second.id} went back to the queue: flight a let it go.`);
		}
		for (let i = 0; i < 12; i++) {
			const ticket = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: `More ${i}`, body: "Body" });
			await admin.postUpdate(ticket.id, { state: "ready", text: "" });
			await pilotB.tickets.postUpdate(ticket.id, { state: "claimed", text: "" });
			await pilotB.tickets.postUpdate(ticket.id, { state: "done", text: "done" });
			expected.push(`Flight b reports done on #${ticket.id}.`);
		}
		expect(shownLines(await pullAll(controller, listed("a", "b")))).toEqual(expected.map(asked));
	});

	test("a pull starts with the status of every flight, whatever its condition, and marks read the conditions of the flights whose session is known: each of the eight, and not a flight with no condition or with a session that is unknown", async () => {
		const flights = [
			{ id: "a", terminal: "t1", session: "ended", condition: "ended" },
			{ id: "b", terminal: "t2", session: "live", condition: "blocked" },
			{ id: "c", terminal: "t3", session: "live", condition: "error" },
			{ id: "d", terminal: "t4", session: "live", condition: "unplaced" },
			{ id: "h", terminal: "t8", session: "live", condition: "shared" },
			{ id: "e", terminal: "t5", session: "starting", condition: "unregistered" },
			{ id: "i", terminal: "t9", session: "live", condition: "held" },
			{ id: "j", terminal: "t10", session: "live", condition: "idle" },
			{ id: "f", terminal: "t6", session: "live" },
			{ id: "g", terminal: "t7", session: "unknown", condition: "error" },
		];
		const controller = await polling();
		const id = await pilotDone(controller, "a", "t1");
		expect(await pullOver(controller, flights)).toEqual(pulled(...flights.filter(flight => flight.condition && flight.session !== "unknown").map(conditionLine), `Flight a reports done on #${id}.`));
		expect(await marked(controller)).toEqual({ "a@t1": "ended", "b@t2": "blocked", "c@t3": "error", "d@t4": "unplaced", "h@t8": "shared", "e@t5": "unregistered", "i@t9": "held", "j@t10": "idle" });
	});

	test("a condition the answers do not know is named and left to the status, and is still unread once and marked read", async () => {
		const controller = await polling();
		const odd: FlightStatus[] = [{ id: "a", terminal: "t1", session: "live", condition: "adrift" }];
		const stateUrl = `${controller.server!.running.url}/api/v1/towers/${SPACE}/controller`;
		const fetchFromServer = globalThis.fetch;
		const marks: unknown[] = [];
		// The server's enum predates "adrift". Translate at the HTTP boundary so the real server persists the mark.
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: URL | RequestInfo, init?: RequestInit) => {
			if (String(input) === `${stateUrl}/read`) {
				const body = JSON.parse(String(init?.body));
				marks.push(...body.conditions);
				const conditions = body.conditions.map((entry: { condition: string }) => entry.condition === "adrift" ? { ...entry, condition: "idle" } : entry);
				return fetchFromServer(input, { ...init, body: JSON.stringify({ ...body, conditions }) });
			}
			const response = await fetchFromServer(input, init);
			if (String(input) !== stateUrl || !response.ok) return response;
			const state: ControllerState = await response.json();
			return Response.json({ ...state, conditions: state.conditions.map(entry => entry.condition === "idle" ? { ...entry, condition: "adrift" } : entry) });
		}) as typeof fetch);
		try {
			expect(await pullOver(controller, odd)).toBe(pulled("Flight a is adrift, shown in the status above."));
			expect(marks).toEqual([{ flight_terminal: "a@t1", condition: "adrift" }]);
			expect(await marked(controller)).toEqual({ "a@t1": "idle" });
			expect(await pullOver(controller, odd)).toBe(pulled());
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("a plan held again after a lift is unread again though no pull saw the flight without the condition between, and the same hold stays read", async () => {
		const controller = await polling();
		const held = (planHolds: number): FlightStatus[] => [{ id: "a", terminal: "t1", session: "live", condition: "held", planHolds }];
		expect(await pullOver(controller, held(1))).toEqual(pulled(conditionLine(held(1)[0])));
		expect(await marked(controller)).toEqual({ "a@t1": "held 1" });
		expect(await pullOver(controller, held(1))).toEqual(pulled());
		expect(await pullOver(controller, held(2))).toEqual(pulled(conditionLine(held(2)[0])));
		expect(await marked(controller)).toEqual({ "a@t1": "held 2" });
	});

	test("an idle flight is one unread update for its spell: a pull that marked it does not count it again, a look that saw the flight with no condition forgets it, and the next idle spell counts", async () => {
		const controller = await polling();
		const flight = (condition?: string): FlightStatus[] => [{ id: "a", terminal: "t1", session: "live", ...(condition !== undefined && { condition }) }];
		expect(await roundOver(controller, flight("idle"))).toEqual([unread(1)]);
		expect(await pullOver(controller, flight("idle"))).toBe(pulled(conditionLine(flight("idle")[0])));
		expect(await marked(controller)).toEqual({ "a@t1": "idle" });
		expect(await roundOver(controller, flight("idle"))).toEqual([]);
		expect(await roundOver(controller, flight())).toEqual([]);
		expect(await marked(controller)).toEqual({});
		expect(await roundOver(controller, flight("idle"))).toEqual([unread(1)]);
	});

	test("a flight the status lists is named with its title in the news lines, a flight of this tower it no longer lists as closed, and a flight of another tower by its id alone, never with this tower's title", async () => {
		const controller = await polling();
		const admin = controller.server!.admin.tickets;
		await controller.server!.admin.agents.createTower({ id: "sp2", place_key: ALPHA.main, place_path: ALPHA.main, repo_label: ALPHA.label });
		const kestrel = await pilotClient(controller, "kestrel-42", "t1");
		const heron = await pilotClient(controller, "heron-21", "t2");
		const foreignKestrel = await pilotClient(controller, "kestrel-42", "t9", "sp2");

		const tDone = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Done", body: "Body" });
		const tLetGo = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Let go", body: "Body" });
		const tHeron = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Heron", body: "Body" });
		await admin.postUpdate(tDone.id, { state: "ready", text: "" });
		await admin.postUpdate(tLetGo.id, { state: "ready", text: "" });
		await admin.postUpdate(tHeron.id, { state: "ready", text: "" });

		await kestrel.tickets.postUpdate(tDone.id, { state: "claimed", text: "" });
		await kestrel.tickets.postUpdate(tDone.id, { state: "done", text: "done" });
		await kestrel.tickets.postUpdate(tLetGo.id, { state: "claimed", text: "" });
		await kestrel.tickets.postUpdate(tLetGo.id, { state: "ready", text: "let go" });
		const tFiled = await kestrel.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Filed by kestrel", body: "Body" });
		await heron.tickets.postUpdate(tHeron.id, { state: "claimed", text: "" });
		await heron.tickets.postUpdate(tHeron.id, { state: "done", text: "done" });
		const tForeign = await foreignKestrel.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Filed by foreign", body: "Body" });
		// Another flight of kestrel's tower reports done to give 6 log lines total.
		const tDone2 = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Done 2", body: "Body" });
		await admin.postUpdate(tDone2.id, { state: "ready", text: "" });
		await kestrel.tickets.postUpdate(tDone2.id, { state: "claimed", text: "" });
		await kestrel.tickets.postUpdate(tDone2.id, { state: "done", text: "done" });

		const flights = [
			{ id: "kestrel-42", title: "Ticket panel for Herdr", terminal: "t1", session: "ended", condition: "ended" },
			{ id: "wren-10", title: "Docs", terminal: "t3", session: "live", condition: "blocked" },
			{ id: "osprey-77", title: "Lint", terminal: "t4", session: "starting", condition: "unregistered" },
		];
		const lines = [
			`Flight kestrel-42 · Ticket panel for Herdr reports done on #${tDone.id}.`,
			`#${tLetGo.id} went back to the queue: flight kestrel-42 · Ticket panel for Herdr let it go.`,
			`Flight kestrel-42 · Ticket panel for Herdr filed #${tFiled.id}.`,
			`Flight heron-21 (closed) reports done on #${tHeron.id}.`,
			`A flight of another tower filed #${tForeign.id}.`,
			`Flight kestrel-42 · Ticket panel for Herdr reports done on #${tDone2.id}.`,
		];
		// Five of the six lines come with the status and the three conditions in it, the last line in the next pull.
		expect(await pullOver(controller, flights)).toEqual(pulled(...flights.map(conditionLine), ...lines.slice(0, 5)).replace(FOOTER, more(1)));
		expect(await pullOver(controller, flights)).toEqual(pulled(lines[5]));
	});

	test("a condition is read for a flight id and terminal, read again when it changes, and unread for the flight in another terminal or another flight in the same one; a condition already read is shown in every status and not counted again by the line", async () => {
		const controller = await polling();
		const error = { id: "a", terminal: "t9", session: "live", condition: "error" };
		expect(await roundOver(controller, [blocked("a", "t1")])).toEqual([unread(1)]);
		await pullOver(controller, [blocked("a", "t1")]);
		expect(await marked(controller)).toEqual({ "a@t1": "blocked" });
		expect(await roundOver(controller, [blocked("a", "t1")])).toEqual([]);
		expect(await pullOver(controller, [blocked("a", "t1")])).toBe("No unread updates.");
		await pullOver(controller, [blocked("a", "t9")]);
		expect(await marked(controller)).toEqual({ "a@t1": "blocked", "a@t9": "blocked" });
		await pullOver(controller, [blocked("a", "t9"), blocked("b", "t9")]);
		expect(await marked(controller)).toEqual({ "a@t1": "blocked", "a@t9": "blocked", "b@t9": "blocked" });
		await pullOver(controller, [error, blocked("b", "t9")]);
		expect(await marked(controller)).toEqual({ "a@t1": "blocked", "a@t9": "error", "b@t9": "blocked" });
		await pullOver(controller, [blocked("a", "t9"), blocked("b", "t9")]);
		expect(await marked(controller)).toEqual({ "a@t1": "blocked", "a@t9": "blocked", "b@t9": "blocked" });
		// What is read is the condition for a flight id and terminal, whatever the flight's session says next.
		const kept = await polling();
		const as = (session: string): FlightStatus => ({ id: "a", terminal: "t1", session, condition: "blocked" });
		for (const session of ["live", "starting", "ended"]) {
			await pullOver(kept, [as(session)]);
			expect(await marked(kept)).toEqual({ "a@t1": "blocked" });
		}
	});

	test("a flight whose session is known and has no condition is forgotten at once, by a pull or by any round, so its condition is unread again when it returns", async () => {
		const controller = await polling();
		await pullOver(controller, [blocked("a", "t1")]);
		expect(await marked(controller)).toEqual({ "a@t1": "blocked" });
		await pullOver(controller, [{ id: "a", terminal: "t1", session: "live" }]);
		expect(await marked(controller)).toEqual({});
		await pullOver(controller, [blocked("a", "t1")]);
		expect(await marked(controller)).toEqual({ "a@t1": "blocked" });

		// A round forgets just the same.
		expect(await roundOver(controller, [{ id: "a", terminal: "t1", session: "live" }])).toEqual([]);
		expect(await marked(controller)).toEqual({});
		expect(await roundOver(controller, [blocked("a", "t1")])).toEqual([unread(1)]);
	});

	test("a flight whose session is unknown marks no condition, and what was read of it stays as it is", async () => {
		const controller = await polling();
		const unknown = (condition?: string): FlightStatus => ({ id: "a", terminal: "t1", session: "unknown", ...(condition && { condition }) });
		await pullOver(controller, [unknown("blocked")]);
		expect(await marked(controller)).toEqual({});
		await pullOver(controller, [blocked("a", "t1")]);
		for (const flights of [[unknown("error")], [unknown()], [blocked("a", "t1")]]) {
			await pullOver(controller, flights);
			expect(await marked(controller)).toEqual({ "a@t1": "blocked" });
		}
		await pullOver(controller, [{ id: "a", terminal: "t1", session: "live" }]);
		expect(await marked(controller)).toEqual({});
		await pullOver(controller, [blocked("a", "t1")]);
		expect(await marked(controller)).toEqual({ "a@t1": "blocked" });
	});

	test("a pull moves the cursor to the newest entries its news were read against and marks the conditions it showed read; a pull whose marks cannot be written shows and marks nothing", async () => {
		const controller = await polling();
		const id = await pilotDone(controller, "a", "t1");
		expect(await pullOver(controller, [blocked("a", "t1")])).toEqual(pulled(conditionLine(blocked("a", "t1")), `Flight a reports done on #${id}.`));
		expect(await marked(controller)).toEqual({ "a@t1": "blocked" });
		expect((await cursorOf(controller)).log_cursor).toBe(await doneEntryId(controller, id));
		expect(await pullOver(controller, [blocked("a", "t1")])).toEqual(pulled());

		const failing = await polling();
		const second = await pilotDone(failing, "a", "t1");
		const realFetch = globalThis.fetch;
		let blockedMark = false;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
			if (method === "POST" && url.endsWith("/controller/read")) {
				blockedMark = true;
				return new Response(JSON.stringify({ code: "internal", message: "mark failed" }), { status: 500, headers: { "content-type": "application/json" } });
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			failing.program({ out: statusWithText([blocked("a", "t1")]) });
			const outcome = await failing.run("flight", { op: "updates" });
			expect(outcome.isError).toBe(true);
		} finally {
			globalThis.fetch = realFetch;
		}
		expect(blockedMark).toBe(true);
		expect(await marked(failing)).toEqual({});
		expect(await pullOver(failing, [blocked("a", "t1")])).toEqual(pulled(conditionLine(blocked("a", "t1")), `Flight a reports done on #${second}.`));
	});

	test("a pull whose status cannot be read says so in place of the status, shows the log updates and messages, and marks read only what it showed: no condition", async () => {
		const unreadable = "The flights' conditions could not be read: `flight status` shows why.";
		// A program that fails and one that prints no JSON give no status text: the answer says so, and no condition is marked.
		for (const [reply, block] of [[{ err: "herdr-core is not running", exit: 1 }, unreadable], [{ out: "not json" }, unreadable]] as const) {
			const controller = await polling();
			await controller.round();
			const one = await pilotDone(controller, "a", "t7");
			const pilot = await pilotClient(controller, "a", "t7");
			await pilot.messageBoard.createTopic(SPACE, { title: "Q", text: "A question" });
			controller.program(reply);
			expect(await controller.run("flight", { op: "updates" })).toEqual({ text: `${block}\n\n${pulledMessages([{ from: "a", ago: "just now", text: "A question" }], `Flight a reports done on #${one}.`)}` });
			expect(await marked(controller)).toEqual({});
			// What it showed is read, and the condition it could not see is marked when the status can be read.
			expect(await pullOver(controller, [blocked("a", "t1")])).toEqual(pulled(conditionLine(blocked("a", "t1"))));
			expect(await marked(controller)).toEqual({ "a@t1": "blocked" });
			controller.program(reply);
			expect(await controller.run("flight", { op: "updates" })).toEqual({ text: `${block}\n\nNo unread updates.` });
		}
	});

	test("a pull that was stopped answers nothing and marks nothing read: the cursor and the condition marks stay, and the next pull shows what was unread", async () => {
		const controller = await polling();
		await controller.server!.admin.agents.markControllerRead(SPACE, { cursor: 0, conditions: [{ flight_terminal: "a@t7", condition: "error" }] });
		const one = await pilotDone(controller, "a", "t7");
		const [cursor, marks] = [await cursorOf(controller), await marked(controller)];
		// The program is started under a signal that is aborted, as omp does when it stops the call.
		const tool = controller.tools.find(found => found.name === "flight")!;
		const stopped = await tool.execute("call", { op: "updates" }, AbortSignal.abort(), undefined, controller.ctx());
		expect(stopped).toEqual({ content: [{ type: "text", text: "the call was stopped: nothing was marked read" }], isError: true });
		expect(await cursorOf(controller)).toEqual(cursor);
		expect(await marked(controller)).toEqual(marks);
		expect(await pullOver(controller, [blocked("a", "t7")])).toEqual(pulled(conditionLine(blocked("a", "t7")), `Flight a reports done on #${one}.`));
	});

	test("a pull whose status cannot be read at the session's first pull reads the news for the tower's own places: another workspace's filing there is shown, not skipped and marked read", async () => {
		const controller = await polling();
		await controller.server!.admin.agents.createTower({ id: "sp2", place_key: ALPHA.main, place_path: ALPHA.main, repo_label: ALPHA.label });
		const foreign = await pilotClient(controller, "z", "t1", "sp2");
		const ticket = await foreign.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Foreign task", body: "Body" });
		controller.program({ err: "herdr-core is not running", exit: 1 });
		const unreadable = "The flights' conditions could not be read: `flight status` shows why.";
		expect(await controller.run("flight", { op: "updates" })).toEqual({ text: `${unreadable}\n\n${pulled(`A flight of another tower filed #${ticket.id}.`)}` });
		expect(await pullOver(controller)).toBe("No unread updates.");
	});

	test("twelve short log updates come five at a time: each pull marks what it showed, nothing is shown twice or skipped, and the stale entries between are passed", async () => {
		const controller = await polling();
		// Tickets 1 to 15 are reported done; 3, 7 and 11 are closed since, which leaves twelve lines.
		await reportedDone(controller, 15, [2, 6, 10]);
		const line = (id: number): string => `Flight a reports done on #${id}.`;
		const flights = listed("a");
		expect(await roundOver(controller, flights)).toEqual([unread(12)]);
		expect(await pullOver(controller, flights)).toBe(pulled(...[1, 2, 4, 5, 6].map(line)).replace(FOOTER, more(7)));
		expect(await cursorOf(controller)).toEqual({ log_cursor: (await doneEntryId(controller, 8)) - 1, post_cursor: 0 });
		// The count line goes on counting what is left.
		expect(await roundOver(controller, flights)).toEqual([unread(7)]);
		expect(await pullOver(controller, flights)).toBe(pulled(...[8, 9, 10, 12, 13].map(line)).replace(FOOTER, more(2)));
		expect(await cursorOf(controller)).toEqual({ log_cursor: (await doneEntryId(controller, 14)) - 1, post_cursor: 0 });
		expect(await pullOver(controller, flights)).toBe(pulled(line(14), line(15)));
		expect((await cursorOf(controller)).log_cursor).toBe((await controller.server!.admin.agents.getControllerNews(SPACE)).cursor);
		expect(await pullOver(controller, flights)).toBe("No unread updates.");
	});

	test("a ticket reported done twice gives two lines, and a pull cut short between them shows neither again", async () => {
		const controller = await polling();
		const [first] = await reportedDone(controller, 6);
		const pilot = await pilotClient(controller, "a", "t7");
		await registerFlightA(controller);
		await controller.server!.admin.tickets.assign(first, { terminal_key: "t7", text: "" });
		await pilot.tickets.postUpdate(first, { state: "claimed", text: "" });
		await pilot.tickets.postUpdate(first, { state: "done", text: "x" });
		const line = (id: number): string => `Flight a reports done on #${id}.`;
		const flights = listed("a");
		expect(await roundOver(controller, flights)).toEqual([unread(7)]);
		expect(await pullOver(controller, flights)).toBe(pulled(...[1, 2, 3, 4, 5].map(line)).replace(FOOTER, more(2)));
		expect(await pullOver(controller, flights)).toBe(pulled(line(6), line(1)));
		expect(await pullOver(controller, flights)).toBe("No unread updates.");
	});

	test("two conditions and six log lines: the first pull shows the status and five lines and marks both conditions and those lines, the next pull the sixth", async () => {
		const controller = await polling();
		await reportedDone(controller, 6);
		const flights = [blocked("a", "t7"), { id: "b", terminal: "t3", session: "live", condition: "error" }];
		const line = (id: number): string => `Flight a reports done on #${id}.`;
		expect(await pullOver(controller, flights)).toBe(pulled(conditionLine(flights[0]), conditionLine(flights[1]), ...[1, 2, 3, 4, 5].map(line)).replace(FOOTER, more(1)));
		expect(await marked(controller)).toEqual({ "a@t7": "blocked", "b@t3": "error" });
		expect(await pullOver(controller, flights)).toBe(pulled(line(6)));
	});

	test("more than five conditions are all marked read in the first pull, whatever the cap of updates, which still shows five", async () => {
		const controller = await polling();
		await reportedDone(controller, 6);
		const flights = [{ id: "a", terminal: "t7", session: "live" }, ...Array.from({ length: 7 }, (_, n) => blocked(`f${n}`, `t${20 + n}`))];
		const line = (id: number): string => `Flight a reports done on #${id}.`;
		expect(await pullOver(controller, flights)).toBe(pulled(...flights.slice(1).map(conditionLine), ...[1, 2, 3, 4, 5].map(line)).replace(FOOTER, more(1)));
		expect(Object.keys(await marked(controller)).sort()).toEqual(Array.from({ length: 7 }, (_, n) => `f${n}@t${20 + n}`));
		expect(await pullOver(controller, flights)).toBe(pulled(line(6)));
	});

	test("a pull with nothing unread shows the status and says there are no unread updates; one with updates shows the status, a heading line with their count, the updates and the footer", async () => {
		const controller = await polling();
		const flights = [{ id: "a", terminal: "t7", session: "live" }];
		controller.program({ out: statusWithText(flights) });
		expect(await controller.run("flight", { op: "updates" })).toEqual({ text: `${statusBlock(flights)}\n\nNo unread updates.` });
		const id = await pilotDone(controller, "a", "t7");
		expect(await controller.run("flight", { op: "updates" })).toEqual({ text: `${statusBlock(flights)}\n\n${pulled(`Flight a reports done on #${id}.`)}` });
	});

	test("a pull shows and marks from one run of the program: the status text it shows is the one the run that gave the conditions printed, and no second status runs", async () => {
		const controller = await polling();
		const before = controller.calls().length;
		// The run with the conditions carries its own text; a plain `status` would print another, which the pull must not show.
		controller.program({ out: statusWithText([blocked("a", "t1")], undefined, "the text of the run that saw a blocked"), listing: "the text of a later run that saw a clear" });
		expect(await controller.run("flight", { op: "updates" })).toEqual({ text: `the text of the run that saw a blocked\n\n${pulled(conditionLine(blocked("a", "t1")))}` });
		expect(controller.calls().slice(before).map(call => call.args)).toEqual([["status", "--json", "--with-text"]]);
		expect(await marked(controller)).toEqual({ "a@t1": "blocked" });
	});

	test("two new conditions and one log line, which the line counted as 3, are 3 unread updates in the pull: each condition names its flight by id, the status says what it is", async () => {
		const controller = await polling();
		const id = await pilotDone(controller, "a", "t7");
		const flights = [blocked("a", "t7"), { id: "b", terminal: "t3", session: "ended", condition: "ended" }];
		expect(await roundOver(controller, flights)).toEqual([unread(3)]);
		const answer = await pullOver(controller, flights);
		expect(answer).toBe(pulled(conditionLine(flights[0]), conditionLine(flights[1]), `Flight a reports done on #${id}.`));
		expect(answer).toStartWith("3 unread updates, now marked read");
	});

	test("the byte guard counts the status: under a long status the first update still goes and the next is left for another pull", async () => {
		const controller = await polling();
		await reportedDone(controller, 2);
		// A status just under the bound: alone it leaves no room for a second line.
		const text = "x".repeat(29_950);
		controller.program({ out: statusWithText(listed("a"), undefined, text) });
		const answer = (await controller.run("flight", { op: "updates" })).text;
		expect(answer).toStartWith(`${text}\n\n`);
		expect(answer.slice(text.length + 2)).toBe(pulled("Flight a reports done on #1.").replace(FOOTER, more(1)));
	});

	test("the byte guard stops a pull of long messages before five: messages of multi-byte text are cut where the answer would pass the byte bound", async () => {
		const controller = await polling();
		const pilot = await pilotClient(controller, "a", "t7");
		// 10 messages of 2000 characters, 3 bytes each: 6 KB a message.
		const topic = await pilot.messageBoard.createTopic(SPACE, { title: "Long", text: "MSG-1 ".padEnd(2000, "漢") });
		for (let n = 2; n <= 10; n++) await pilot.messageBoard.postMessage(topic.id, { text: `MSG-${n} `.padEnd(2000, "漢") });
		const first = await pullOver(controller, listed("a"));
		const shown = [...first.matchAll(/MSG-(\d+) /g)].length;
		expect(shown).toBeGreaterThan(0);
		expect(shown).toBeLessThan(5);
		expect(Buffer.byteLength(first)).toBeLessThan(31_000);
		expect(first).toContain(`${10 - shown} more unread: run \`flight updates\` again.`);
		expect((await cursorOf(controller)).post_cursor).toBe(shown);
	});

	test("over the real server the line counts what the flights did and sent and quotes nothing, the pull shows it, moves the cursor over it and marks it read, and nothing is shown or counted twice", async () => {
		const controller = await polling();
		const admin = controller.server!.admin.tickets;
		await controller.server!.admin.agents.createTower({ id: "sp2", place_key: ALPHA.main, place_path: ALPHA.main, repo_label: ALPHA.label });
		const pilotA = await pilotClient(controller, "a", "t7");
		const pilotB = await pilotClient(controller, "b", "t3");
		const pilotC = await pilotClient(controller, "c", "t9");
		const foreignPilot = await pilotClient(controller, "x", "t1", "sp2");
		const ctrl = controllerClient(controller);

		const reported = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "SECRET title one", body: "SECRET body one" });
		const filedByFlight = await pilotA.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "SECRET title two", body: "Body" });
		const working = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "SECRET title three", body: "Body" });
		const released = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "SECRET title four", body: "Body" });
		const foreign = await foreignPilot.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "SECRET title five", body: "Body" });
		const gone = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "SECRET title six", body: "Body" });

		for (const id of [reported.id, working.id, released.id, gone.id]) await admin.postUpdate(id, { state: "ready", text: "" });
		await pilotA.tickets.postUpdate(reported.id, { state: "claimed", text: "" });
		await pilotA.tickets.postUpdate(reported.id, { state: "done", text: "SECRET report" });
		await pilotB.tickets.postUpdate(working.id, { state: "claimed", text: "" });
		await pilotB.tickets.postUpdate(working.id, { state: "claimed", text: "SECRET progress" });
		await pilotC.tickets.postUpdate(released.id, { state: "claimed", text: "" });
		await ctrl.tickets.releaseAll({ holder: `${SPACE}/c@t9`, reason: "SECRET reason" });
		await ctrl.tickets.postUpdate(foreign.id, { state: "new", text: "SECRET controller note" });
		await pilotC.tickets.postUpdate(gone.id, { state: "claimed", text: "" });
		await pilotC.tickets.postUpdate(gone.id, { state: "ready", text: "SECRET reason", branch: "feature/x" });
		await pilotB.messageBoard.createTopic(SPACE, { title: "Name", text: "Which name should it have?" });

		const flights = [...listed("a", "b", "c"), blocked("d", "t2")];
		const told = await roundOver(controller, flights);
		expect(told).toEqual([unread(7)]);
		expect(told[0]).not.toContain("Which");
		const first = await pullOver(controller, flights);
		// Five log lines come with the status and its one condition; the message comes in the next pull.
		expect(first).toEqual(
			pulled(
				conditionLine(flights[3]),
				`Flight a filed #${filedByFlight.id}.`,
				`A flight of another tower filed #${foreign.id}.`,
				`Flight a reports done on #${reported.id}.`,
				`#${released.id} went back to the queue: its flight's session ended.`,
				`#${gone.id} went back to the queue: flight c let it go.`,
			).replace(FOOTER, more(1)),
		);
		const second = await pullOver(controller, flights);
		expect(second).toEqual(pulledMessages([{ from: "b", ago: "just now", text: "Which name should it have?" }]));
		expect(`${told.join("\n")}\n${first}\n${second}`).not.toContain("SECRET");
		expect(await pullOver(controller, flights)).toEqual(pulled());
		expect(await roundOver(controller, flights)).toEqual([]);
	});

	test("a pull shows each message below the messages marking line, naming its flight, quoted line by line and not merged with another that says the same, and marks it read", async () => {
		const controller = await polling();
		const pilotA = await pilotClient(controller, "a", "t7");
		const pilotB = await pilotClient(controller, "b", "t3");
		const pilotZ = await pilotClient(controller, "z", "t4");
		await controller.server!.admin.agents.createTower({ id: "sp2", place_key: BRAVO.main, place_path: BRAVO.main, repo_label: BRAVO.label });
		const foreignPilot = await pilotClient(controller, "x", "t1", "sp2");
		const ctrl = controllerClient(controller);

		const topic = await pilotB.messageBoard.createTopic(SPACE, { title: "Thread", text: "Which name should it have?\nI need it by Friday." });
		await pilotA.messageBoard.postMessage(topic.id, { text: "Done pushing." });
		await pilotA.messageBoard.postMessage(topic.id, { text: "Done pushing." });
		await pilotZ.messageBoard.postMessage(topic.id, { text: "Closed since." });
		await foreignPilot.messageBoard.createTopic("sp2", { title: "Other", text: "Another tower's." });
		await ctrl.messageBoard.postMessage(topic.id, { text: "The controller's own." });

		const flights = [{ id: "a", title: "Ticket panel", terminal: "t7", session: "unknown" }, { id: "b", terminal: "t3", session: "unknown" }];
		expect(await pullOver(controller, flights)).toEqual(
			pulledMessages([
				{ from: "b", ago: "just now", text: "Which name should it have?\nI need it by Friday." },
				{ from: "a · Ticket panel", ago: "just now", text: "Done pushing." },
				{ from: "a · Ticket panel", ago: "just now", text: "Done pushing." },
				{ from: "z (closed)", ago: "just now", text: "Closed since." },
			]),
		);
		expect(await pullOver(controller, flights)).toBe("No unread updates.");
		expect(await roundOver(controller, flights)).toEqual([]);
	});

	test("a done entry of a flight's earlier session (the flight started again, or a closed one whose id a new flight took) is named as an earlier session's, never under the listed flight's title and never as closed", async () => {
		const controller = await polling();
		const done = await pilotDone(controller, "a", "t7");
		// Flight `a` was started again and runs in terminal t9 now; its earlier session ran in t7.
		const flights = [{ id: "a", title: "Docs pass", terminal: "t9", session: "live" }];
		expect(await pullOver(controller, flights)).toEqual(pulled(`Flight a (an earlier session) reports done on #${done}.`));
	});

	test("a message of another workspace's flight counts and shows nothing for this controller, though it is the server's newest", async () => {
		const controller = await polling();
		await controller.server!.admin.agents.createTower({ id: "sp2", place_key: BRAVO.main, place_path: BRAVO.main, repo_label: BRAVO.label });
		const pilotA = await pilotClient(controller, "a", "t7");
		const pilotB = await pilotClient(controller, "b", "t3");
		const foreign = await pilotClient(controller, "x", "t1", "sp2");
		await pilotA.messageBoard.createTopic(SPACE, { title: "Q1", text: "Which name should it have?" });
		expect(await roundOver(controller, listed("a"))).toEqual([unread(1)]);
		await foreign.messageBoard.createTopic("sp2", { title: "Q2", text: "Another tower's question." });
		expect(await roundOver(controller, listed("a"))).toEqual([unread(1)]);
		await pilotB.messageBoard.createTopic(SPACE, { title: "Q3", text: "Mine, too." });
		expect(await roundOver(controller, listed("a", "b"))).toEqual([unread(2)]);
		expect(await pullOver(controller, listed("a", "b"))).not.toContain("Another tower's");
	});

	test("a flight's notes raise no update, on a claimed ticket or on one it reported done: nothing is counted, shown or sent", async () => {
		const controller = await polling();
		const admin = controller.server!.admin.tickets;
		const pilotA = await pilotClient(controller, "a", "t7");
		const pilotC = await pilotClient(controller, "c", "t9");
		const working = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Working", body: "Body" });
		const finished = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Finished", body: "Body" });
		await admin.postUpdate(working.id, { state: "ready", text: "" });
		await admin.postUpdate(finished.id, { state: "ready", text: "" });
		await pilotA.tickets.postUpdate(working.id, { state: "claimed", text: "" });
		await pilotC.tickets.postUpdate(finished.id, { state: "claimed", text: "" });
		await pilotC.tickets.postUpdate(finished.id, { state: "done", text: "SECRET report" });
		const flights = listed("a", "c");
		expect(await pullOver(controller, flights)).toEqual(pulled(`Flight c reports done on #${finished.id}.`));

		const ctrl = controllerClient(controller);
		await pilotA.tickets.postUpdate(working.id, { state: "claimed", text: "SECRET progress" });
		await ctrl.tickets.postUpdate(finished.id, { state: "done", text: "SECRET the demo is up" });
		await ctrl.tickets.postUpdate(finished.id, { state: "done", text: "SECRET kept the name" });
		expect(await roundOver(controller, flights)).toEqual([]);
		expect(await pullOver(controller, flights)).toEqual(pulled());
	});

	test("a pull answers from the state at its moment: nothing on a ticket closed since, a done shown once whatever came after it on its ticket (a send-back, its own pilot's claim again), a message never left out, and a flight closed since named so", async () => {
		const controller = await polling();
		const admin = controller.server!.admin.tickets;
		const pilotA = await pilotClient(controller, "a", "t7");
		const pilotC = await pilotClient(controller, "c", "t9");
		const closed = await pilotDone(controller, "a", "t7");
		const sentBack = await pilotDone(controller, "a", "t7");
		const reclaimed = await pilotDone(controller, "a", "t7");
		const orphan = await pilotDone(controller, "c", "t9");
		await registerFlightA(controller);
		await admin.postUpdate(closed, { state: "closed", text: "merged", closed_as: "merged" });
		await admin.assign(sentBack, { terminal_key: "t7", text: "" });
		await admin.assign(reclaimed, { terminal_key: "t7", text: "" });
		await pilotA.tickets.postUpdate(reclaimed, { state: "claimed", text: "" });
		await pilotC.messageBoard.createTopic(SPACE, { title: "Orphan", text: "Still waiting for an answer" });
		const flights = listed("a", "b");
		expect(await roundOver(controller, flights)).toEqual([unread(4)]);
		expect(await pullOver(controller, flights)).toEqual(
			pulledMessages(
				[{ from: "c (closed)", ago: "just now", text: "Still waiting for an answer" }],
				`Flight a reports done on #${sentBack}.`,
				`Flight a reports done on #${reclaimed}.`,
				`Flight c (closed) reports done on #${orphan}.`,
			),
		);
		expect(await pullOver(controller, flights)).toEqual(pulled());
	});

	test("a round whose status was asked for before a pull marked a condition does not forget that mark", async () => {
		const controller = await polling();
		const admin = controller.server!.admin;
		await admin.agents.markControllerRead(SPACE, { cursor: 0, conditions: [{ flight_terminal: "a@t1", condition: "error" }] });
		const realFetch = globalThis.fetch;
		let injected = false;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const response = await realFetch(input, init);
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
			if (!injected && method === "GET" && url.includes("/controller") && !url.endsWith("/news")) {
				injected = true;
				// A pull marks the flight's new condition read while the round's status, which still shows it clear, is being asked for.
				await admin.agents.markControllerRead(SPACE, { cursor: 0, conditions: [{ flight_terminal: "a@t1", condition: "blocked" }] });
			}
			return response;
		}) as typeof fetch;
		try {
			expect(await roundOver(controller, [{ id: "a", terminal: "t1", session: "live" }])).toEqual([]);
		} finally {
			globalThis.fetch = realFetch;
		}
		expect(injected).toBe(true);
		expect(await marked(controller)).toEqual({ "a@t1": "blocked" });
		expect(await pullOver(controller, [blocked("a", "t1")])).toEqual(pulled());
	});

	test("an update or a message written while a pull reads stays unread: the next pull shows it", async () => {
		const controller = await polling();
		const admin = controller.server!.admin.tickets;
		const pilotA = await pilotClient(controller, "a", "t7");
		const pilotB = await pilotClient(controller, "b", "t3");
		const one = await pilotDone(controller, "a", "t7");
		const twoTicket = await admin.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Second task", body: "Body" });
		await admin.postUpdate(twoTicket.id, { state: "ready", text: "" });
		await pilotB.tickets.postUpdate(twoTicket.id, { state: "claimed", text: "" });
		await pilotA.messageBoard.createTopic(SPACE, { title: "First", text: "First question" });
		const realFetch = globalThis.fetch;
		let injected = false;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const response = await realFetch(input, init);
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
			if (!injected && method === "GET" && url.endsWith("/news")) {
				injected = true;
				await pilotB.tickets.postUpdate(twoTicket.id, { state: "done", text: "SECRET report" });
				await pilotB.messageBoard.createTopic(SPACE, { title: "Second", text: "Second question" });
			}
			return response;
		}) as typeof fetch;
		const flights = listed("a", "b");
		try {
			expect(await pullOver(controller, flights)).toEqual(pulledMessages([{ from: "a", ago: "just now", text: "First question" }], `Flight a reports done on #${one}.`));
		} finally {
			globalThis.fetch = realFetch;
		}
		expect(injected).toBe(true);
		expect(await pullOver(controller, flights)).toEqual(pulledMessages([{ from: "b", ago: "just now", text: "Second question" }], `Flight b reports done on #${twoTicket.id}.`));
		expect(await pullOver(controller, flights)).toEqual(pulled());
	});

	test("two controller sessions of one workspace: a pull marks read for both what it showed, news, messages and conditions, and nothing it did not show", async () => {
		const first = await polling();
		const second = await boot(CONTROLLER_ENV, { server: { running: first.server!.running } });
		await second.fire("session_start");
		const one = await pilotDone(first, "a", "t7");
		const pilotA = await pilotClient(first, "a", "t7");
		await pilotA.messageBoard.createTopic(SPACE, { title: "First", text: "First question" });
		const flights = [...listed("a", "b"), blocked("d", "t2")];
		expect(await pullOver(first, flights)).toEqual(pulledMessages([{ from: "a", ago: "just now", text: "First question" }], conditionLine(flights[2]), `Flight a reports done on #${one}.`));
		const two = await pilotDone(first, "b", "t3");
		const pilotB = await pilotClient(first, "b", "t3");
		await pilotB.messageBoard.createTopic(SPACE, { title: "Second", text: "Second question" });
		expect(await pullOver(second, flights)).toEqual(pulledMessages([{ from: "b", ago: "just now", text: "Second question" }], `Flight b reports done on #${two}.`));
		expect(await pullOver(first, flights)).toEqual(pulled());
	});

	test("a pull in a tower without a repository shows a ticket another workspace's session filed in its folder's place, as another tower's, and one filed in another place is no news", async () => {
		const controller = await boot(CONTROLLER_ENV, { tower: false });
		const folder = `${controller.dir}/plain`;
		await controller.server!.admin.agents.createTower({ id: SPACE, place_key: folder, place_path: folder, repo_label: "alpha" });
		await controller.server!.admin.agents.updateTower(SPACE, { label: "alpha", folder, space_folder: folder });
		await controller.fire("session_start");
		await controller.server!.admin.agents.createTower({ id: "sp2", place_key: folder, place_path: folder, repo_label: "alpha" });
		const foreignPilot = await pilotClient(controller, "x", "t1", "sp2");
		const ctrl = controllerClient(controller);
		await controller.server!.admin.agents.createTower({ id: "sp3", place_key: "/elsewhere", place_path: "/elsewhere", repo_label: "elsewhere" });
		const elsewherePilot = await pilotClient(controller, "y", "t2", "sp3");
		const foreign = await foreignPilot.tickets.create({ place_key: folder, place_label: "alpha", title: "SECRET title", body: "Body" });
		await ctrl.tickets.create({ place_key: folder, place_label: "alpha", title: "Own", body: "Body" });
		await elsewherePilot.tickets.create({ place_key: "/elsewhere", place_label: "elsewhere", title: "Elsewhere", body: "Body" });
		expect(await pullOver(controller, [], [folder])).toEqual(pulled(`A flight of another tower filed #${foreign.id}.`));
	});

	test("a condition that was read stays read across a new conversation and a restart of the controller, and a new condition of the same flight is unread", async () => {
		const controller = await polling();
		await pullOver(controller, [blocked("a", "t1")]);
		expect(await marked(controller)).toEqual({ "a@t1": "blocked" });
		await controller.fire("session_switch");
		expect(await roundOver(controller, [blocked("a", "t1")])).toEqual([]);
		await controller.fire("session_shutdown");
		const again = await boot(CONTROLLER_ENV, { server: { running: controller.server!.running } });
		await again.fire("session_start");
		expect(await marked(controller)).toEqual({ "a@t1": "blocked" });
		expect(await roundOver(again, [blocked("a", "t1")])).toEqual([]);
		const error = { id: "a", terminal: "t1", session: "live", condition: "error" };
		expect(await roundOver(again, [error])).toEqual([unread(1)]);
	});
});
