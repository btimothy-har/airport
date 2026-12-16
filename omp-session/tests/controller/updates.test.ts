/**
 * The controller's pull of updates with `flight updates`.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { gitSandbox } from "../../../testing/world.ts";
import { type LogEntry, type Tickets } from "../../../core/store/tickets/types.ts";
import { NOW, SPACE, CONTROLLER_NAME, FOOTER, FIVE_MINUTES, ALPHA, BRAVO, CONTROLLER_ENV, type FlightStatus, type Rig, boot, filed, claimed, plainTower, newsNote, polling, cursorAt, answerNews, answerPagedNews, unread, blocked, roundOver, closeRigs } from "../../../testing/extension-rig.ts";
import { newsCalls, pulled, pulledMessages, statusBlock, statusWithText, conditionLine, asked, pullOver, marked, more, pullAll, shownLines, doneEntry, reportedDone, listed } from "../../../testing/extension-poll.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("the poll", () => {
	test("a pull shows one line for each news entry of a kind it knows, in order, naming the flight as the text between the first / and the last @ of the author, or the whole name when it has no such part", async () => {
		const controller = await polling();
		answerPagedNews(controller, [
			newsNote("done", "sp1/a@t7", 5),
			newsNote("let go", "sp1/b@t3", 6),
			newsNote("filed", "sp1/a@t7", 7),
			newsNote("released", "sp1/c@t9", 8),
			newsNote("filed", "sp2/x@t1", 9),
			newsNote("filed", "sp10/a@t7", 10),
			newsNote("claimed", "sp1/a@t7", 11),
			newsNote("done", "sp1/a@b@t7", 12),
			newsNote("let go", "sp1/x/y@t7", 13),
			newsNote("filed", "SP1/a@t7", 14),
			newsNote("released", "controller:sp1", 15),
			newsNote("done", "sp1/a", 16),
			newsNote("let go", "a@t7", 17),
			newsNote("done", "lonely", 18),
			newsNote("filed", "sp1", 19),
			newsNote("filed", "xsp1/a@t1", 20),
			newsNote("filed", "controller:sp1", 21),
		]);
		const lines = [
			"Flight a reports done on #5.",
			"#6 went back to the queue: flight b let it go.",
			"Flight a filed #7.",
			"#8 went back to the queue: the session of flight c ended.",
			"A flight of another tower filed #9.",
			"A flight of another tower filed #10.",
			"Flight a@b reports done on #12.",
			"#13 went back to the queue: flight x/y let it go.",
			"A flight of another tower filed #14.",
			"#15 went back to the queue: the session of flight controller:sp1 ended.",
			"Flight sp1/a (an earlier session) reports done on #16.",
			"#17 went back to the queue: flight a@t7 let it go.",
			"Flight lonely reports done on #18.",
			"A flight of another tower filed #19.",
			"A flight of another tower filed #20.",
			"A flight of another tower filed #21.",
		];
		const flights = listed("a", "b", "c", "a@b", "x/y", "sp1/a");
		expect(await roundOver(controller, flights)).toEqual([unread(lines.length)]);
		const answers = await pullAll(controller, flights);
		expect(shownLines(answers)).toEqual(lines.map(asked));
		expect(answers).toHaveLength(4);
	});

	test("a released entry by the controller whose text starts with `its tower's workspace is gone` shows the line for an earlier tower's closed flight; another text keeps the session line", async () => {
		const controller = await polling();
		const said = (ticket: number, text: string): LogEntry & { id: number } => ({ ...newsNote("released", "controller:sp1", ticket), text });
		answerPagedNews(controller, [
			said(30, "its tower's workspace is gone: flight a was closed"),
			said(31, "its tower's workspace is gone: flight a was closed; branch wt/x"),
			said(32, "the flight was closed"),
			said(33, "an earlier note: its tower's workspace is gone"),
		]);
		const lines = [
			"#30 went back to the queue: a flight of an earlier tower of this folder was closed, its workspace being gone.",
			"#31 went back to the queue: a flight of an earlier tower of this folder was closed, its workspace being gone.",
			"#32 went back to the queue: the session of flight controller:sp1 ended.",
			"#33 went back to the queue: the session of flight controller:sp1 ended.",
		];
		expect(await roundOver(controller, [])).toEqual([unread(lines.length)]);
		expect(shownLines(await pullAll(controller, []))).toEqual(lines.map(asked));
	});

	test("a pull shows a line for each news entry whatever their number, two that read the same included: an entry given twice and a long pull lose none", async () => {
		const controller = await polling();
		const notes = [newsNote("done", "sp1/a@t7", 5), newsNote("done", "sp1/a@t7", 5), newsNote("let go", "sp1/a@t7", 6), newsNote("let go", "sp1/a@t7", 6)];
		for (let ticket = 20; ticket < 50; ticket++) notes.push(newsNote("done", "sp1/b@t3", ticket));
		answerPagedNews(controller, notes);
		const lines = notes.map(note => (note.kind === "done" ? `Flight ${note.author.slice(4, 5)} reports done on #${note.ticket}.` : `#${note.ticket} went back to the queue: flight a let it go.`));
		expect(shownLines(await pullAll(controller, listed("a", "b")))).toEqual(lines.map(asked));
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
		answerNews(controller, [newsNote("done", "sp1/a@t1", 5)]);
		expect(await pullOver(controller, flights)).toEqual(pulled(...flights.filter(flight => flight.condition && flight.session !== "unknown").map(conditionLine), "Flight a reports done on #5."));
		expect(marked(controller)).toEqual({ "a@t1": "ended", "b@t2": "blocked", "c@t3": "error", "d@t4": "unplaced", "h@t8": "shared", "e@t5": "unregistered", "i@t9": "held", "j@t10": "idle" });
	});

	test("a plan held again after a lift is unread again though no pull saw the flight without the condition between, and the same hold stays read", async () => {
		const controller = await polling();
		answerNews(controller, []);
		const held = (planHolds: number): FlightStatus[] => [{ id: "a", terminal: "t1", session: "live", condition: "held", planHolds }];
		expect(await pullOver(controller, held(1))).toEqual(pulled(conditionLine(held(1)[0])));
		expect(marked(controller)).toEqual({ "a@t1": "held 1" });
		expect(await pullOver(controller, held(1))).toEqual(pulled());
		expect(await pullOver(controller, held(2))).toEqual(pulled(conditionLine(held(2)[0])));
		expect(marked(controller)).toEqual({ "a@t1": "held 2" });
	});

	test("an idle flight is one unread update for its spell: a pull that marked it does not count it again, a look that saw the flight with no condition forgets it, and the next idle spell counts", async () => {
		const controller = await polling();
		answerNews(controller, []);
		const flight = (condition?: string): FlightStatus[] => [{ id: "a", terminal: "t1", session: "live", ...(condition !== undefined && { condition }) }];
		expect(await roundOver(controller, flight("idle"))).toEqual([unread(1)]);
		expect(await pullOver(controller, flight("idle"))).toBe(pulled(conditionLine(flight("idle")[0])));
		expect(marked(controller)).toEqual({ "a@t1": "idle" });
		expect(await roundOver(controller, flight("idle"))).toEqual([]);
		expect(await roundOver(controller, flight())).toEqual([]);
		expect(marked(controller)).toEqual({});
		expect(await roundOver(controller, flight("idle"))).toEqual([unread(1)]);
	});

	test("a condition the answers do not know is named and left to the status, and is still unread once and marked read", async () => {
		const controller = await polling();
		answerNews(controller, []);
		const odd: FlightStatus[] = [{ id: "a", terminal: "t1", session: "live", condition: "adrift" }];
		expect(await pullOver(controller, odd)).toBe(pulled("Flight a is adrift, shown in the status above."));
		expect(marked(controller)).toEqual({ "a@t1": "adrift" });
		expect(await pullOver(controller, odd)).toBe(pulled());
	});

	test("a flight the status lists is named with its title in the news lines, a flight of this tower it no longer lists as closed, and a flight of another tower by its id alone, never with this tower's title", async () => {
		const controller = await polling();
		answerPagedNews(controller, [
			newsNote("done", "sp1/kestrel-42@t1", 5),
			newsNote("let go", "sp1/kestrel-42@t1", 6),
			newsNote("filed", "sp1/kestrel-42@t1", 7),
			newsNote("released", "sp1/kestrel-42@t1", 8),
			newsNote("done", "sp1/heron-21@t2", 9),
			newsNote("done", "sp2/kestrel-42@t9", 10),
		]);
		const flights = [
			{ id: "kestrel-42", title: "Ticket panel for Herdr", terminal: "t1", session: "ended", condition: "ended" },
			{ id: "wren-10", title: "Docs", terminal: "t3", session: "live", condition: "blocked" },
			{ id: "osprey-77", title: "Lint", terminal: "t4", session: "starting", condition: "unregistered" },
		];
		const lines = [
			"Flight kestrel-42 · Ticket panel for Herdr reports done on #5.",
			"#6 went back to the queue: flight kestrel-42 · Ticket panel for Herdr let it go.",
			"Flight kestrel-42 · Ticket panel for Herdr filed #7.",
			"#8 went back to the queue: the session of flight kestrel-42 · Ticket panel for Herdr ended.",
			"Flight heron-21 (closed) reports done on #9.",
			"Flight kestrel-42 reports done on #10.",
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
		expect(marked(controller)).toEqual({ "a@t1": "blocked" });
		expect(await roundOver(controller, [blocked("a", "t1")])).toEqual([]);
		expect(await pullOver(controller, [blocked("a", "t1")])).toBe("No unread updates.");
		await pullOver(controller, [blocked("a", "t9")]);
		expect(marked(controller)).toEqual({ "a@t1": "blocked", "a@t9": "blocked" });
		await pullOver(controller, [blocked("a", "t9"), blocked("b", "t9")]);
		expect(marked(controller)).toEqual({ "a@t1": "blocked", "a@t9": "blocked", "b@t9": "blocked" });
		await pullOver(controller, [error, blocked("b", "t9")]);
		expect(marked(controller)).toEqual({ "a@t1": "blocked", "a@t9": "error", "b@t9": "blocked" });
		await pullOver(controller, [blocked("a", "t9"), blocked("b", "t9")]);
		expect(marked(controller)).toEqual({ "a@t1": "blocked", "a@t9": "blocked", "b@t9": "blocked" });
		// What is read is the condition for a flight id and terminal, whatever the flight's session says next.
		const kept = await polling();
		const as = (session: string): FlightStatus => ({ id: "a", terminal: "t1", session, condition: "blocked" });
		for (const session of ["live", "starting", "ended"]) {
			await pullOver(kept, [as(session)]);
			expect(marked(kept)).toEqual({ "a@t1": "blocked" });
		}
	});

	test("a flight whose session is known and has no condition is forgotten at once, by a pull or by any round, so its condition is unread again when it returns", async () => {
		const controller = await polling();
		await pullOver(controller, [blocked("a", "t1")]);
		expect(marked(controller)).toEqual({ "a@t1": "blocked" });
		await pullOver(controller, [{ id: "a", terminal: "t1", session: "live" }]);
		expect(marked(controller)).toEqual({});
		await pullOver(controller, [blocked("a", "t1")]);
		expect(marked(controller)).toEqual({ "a@t1": "blocked" });

		// A round forgets just the same.
		expect(await roundOver(controller, [{ id: "a", terminal: "t1", session: "live" }])).toEqual([]);
		expect(marked(controller)).toEqual({});
		expect(await roundOver(controller, [blocked("a", "t1")])).toEqual([unread(1)]);
	});

	test("a flight whose session is unknown marks no condition, and what was read of it stays as it is", async () => {
		const controller = await polling();
		const unknown = (condition?: string): FlightStatus => ({ id: "a", terminal: "t1", session: "unknown", ...(condition && { condition }) });
		await pullOver(controller, [unknown("blocked")]);
		expect(marked(controller)).toEqual({});
		await pullOver(controller, [blocked("a", "t1")]);
		for (const flights of [[unknown("error")], [unknown()], [blocked("a", "t1")]]) {
			await pullOver(controller, flights);
			expect(marked(controller)).toEqual({ "a@t1": "blocked" });
		}
		await pullOver(controller, [{ id: "a", terminal: "t1", session: "live" }]);
		expect(marked(controller)).toEqual({});
		await pullOver(controller, [blocked("a", "t1")]);
		expect(marked(controller)).toEqual({ "a@t1": "blocked" });
	});

	test("a pull moves the cursor to the newest entries its news were read against and marks the conditions it showed read, in one call of the store; a pull whose marks cannot be written shows and marks nothing", async () => {
		const markCalls = (rig: Rig): unknown[][] => rig.hooks.calls.filter(call => call[0] === "markRead");
		const controller = await polling();
		answerNews(controller, [newsNote("done", "sp1/a@t1", 5)], 41);
		expect(await pullOver(controller, [blocked("a", "t1")])).toEqual(pulled(conditionLine(blocked("a", "t1")), "Flight a reports done on #5."));
		expect(controller.hooks.calls.map(call => call[0]).filter(name => name === "news" || name === "markRead")).toEqual(["news", "markRead"]);
		expect(markCalls(controller)).toEqual([["markRead", SPACE, cursorAt(41), new Map([["a@t1", "blocked"]])]]);
		answerNews(controller, [], 41);
		expect(await pullOver(controller, [blocked("a", "t1")])).toEqual(pulled());

		const failing = await polling();
		answerNews(failing, [newsNote("done", "sp1/a@t1", 5)], 41);
		failing.hooks.override.markRead = () => {
			throw new Error("database is locked");
		};
		failing.program({ out: statusWithText([blocked("a", "t1")]) });
		await expect(failing.run("flight", { op: "updates" })).rejects.toThrow("database is locked");
		delete failing.hooks.override.markRead;
		expect(markCalls(failing)).toHaveLength(1);
		expect(await pullOver(failing, [blocked("a", "t1")])).toEqual(pulled(conditionLine(blocked("a", "t1")), "Flight a reports done on #5."));
	});

	test("a pull whose status cannot be read says so in place of the status, shows the log updates and messages, and marks read only what it showed: no condition", async () => {
		const unreadable = "The flights' conditions could not be read: `flight status` shows why.";
		// A program that fails and one that prints no JSON give no status text: the answer says so, and no condition is marked.
		for (const [reply, block] of [[{ err: "herdr-core is not running", exit: 1 }, unreadable], [{ out: "not json" }, unreadable]] as const) {
			const controller = await polling();
			await controller.round();
			const store = controller.tickets;
			const one = claimed(store, "sp1/a@t7");
			store.done([one], "sp1/a@t7", "x", {}, NOW);
			store.message("sp1/a@t7", "A question", Date.now() - FIVE_MINUTES - 30_000);
			controller.program(reply);
			expect(await controller.run("flight", { op: "updates" })).toEqual({ text: `${block}\n\n${pulledMessages([{ from: "a", ago: "5m ago", text: "A question" }], `Flight a reports done on #${one}.`)}` });
			expect(marked(controller)).toEqual({});
			// What it showed is read, and the condition it could not see is marked when the status can be read.
			expect(await pullOver(controller, [blocked("a", "t1")])).toEqual(pulled(conditionLine(blocked("a", "t1"))));
			expect(marked(controller)).toEqual({ "a@t1": "blocked" });
			controller.program(reply);
			expect(await controller.run("flight", { op: "updates" })).toEqual({ text: `${block}\n\nNo unread updates.` });
		}
	});

	test("a pull that was stopped answers nothing and marks nothing read: the cursor and the condition marks stay, and the next pull shows what was unread", async () => {
		const controller = await polling();
		const store = controller.tickets;
		store.markRead(SPACE, cursorAt(0), new Map([["a@t7", "error"]]));
		const one = claimed(store, "sp1/a@t7");
		store.done([one], "sp1/a@t7", "x", {}, NOW);
		const [cursor, marks] = [controller.cursor(), store.readConditions(SPACE)];
		// The program is started under a signal that is aborted, as omp does when it stops the call.
		const tool = controller.tools.find(found => found.name === "flight")!;
		const stopped = await tool.execute("call", { op: "updates" }, AbortSignal.abort(), undefined, controller.ctx());
		expect(stopped).toEqual({ content: [{ type: "text", text: "the call was stopped: nothing was marked read" }], isError: true });
		expect(controller.cursor()).toEqual(cursor);
		expect(store.readConditions(SPACE)).toEqual(marks);
		expect(await pullOver(controller, [blocked("a", "t7")])).toEqual(pulled(conditionLine(blocked("a", "t7")), `Flight a reports done on #${one}.`));
	});

	test("a pull whose status cannot be read at the session's first pull reads the news for the tower's own places: another workspace's filing there is shown, not skipped and marked read", async () => {
		const controller = await polling();
		const id = filed(controller.tickets, { by: "sp2/z@t1" });
		controller.program({ err: "herdr-core is not running", exit: 1 });
		const unreadable = "The flights' conditions could not be read: `flight status` shows why.";
		expect(await controller.run("flight", { op: "updates" })).toEqual({ text: `${unreadable}\n\n${pulled(`A flight of another tower filed #${id}.`)}` });
		expect(await pullOver(controller)).toBe("No unread updates.");
	});

	test("twelve short log updates come five at a time: each pull marks what it showed, nothing is shown twice or skipped, and the stale entries between are passed", async () => {
		const controller = await polling();
		const store = controller.tickets;
		// Tickets 1 to 15 are reported done; 3, 7 and 11 are closed since, which leaves twelve lines.
		reportedDone(store, 15, [2, 6, 10]);
		const line = (id: number): string => `Flight a reports done on #${id}.`;
		const flights = listed("a");
		expect(await roundOver(controller, flights)).toEqual([unread(12)]);
		expect(await pullOver(controller, flights)).toBe(pulled(...[1, 2, 4, 5, 6].map(line)).replace(FOOTER, more(7)));
		expect(controller.cursor()).toEqual({ log: doneEntry(controller, 7), messages: 0 });
		// The count line goes on counting what is left.
		expect(await roundOver(controller, flights)).toEqual([unread(7)]);
		expect(await pullOver(controller, flights)).toBe(pulled(...[8, 9, 10, 12, 13].map(line)).replace(FOOTER, more(2)));
		expect(controller.cursor()).toEqual({ log: doneEntry(controller, 13), messages: 0 });
		expect(await pullOver(controller, flights)).toBe(pulled(line(14), line(15)));
		expect(controller.cursor()?.log).toBe(store.news(SPACE, []).cursor.log);
		expect(await pullOver(controller, flights)).toBe("No unread updates.");
	});

	test("a ticket reported done twice gives two lines, and a pull cut short between them shows neither again", async () => {
		const controller = await polling();
		const store = controller.tickets;
		const [first] = reportedDone(store, 6);
		store.claim(first, "sp1/a@t7", NOW + 1);
		store.done([first], "sp1/a@t7", "x", {}, NOW + 2);
		const line = (id: number): string => `Flight a reports done on #${id}.`;
		const flights = listed("a");
		expect(await roundOver(controller, flights)).toEqual([unread(7)]);
		expect(await pullOver(controller, flights)).toBe(pulled(...[1, 2, 3, 4, 5].map(line)).replace(FOOTER, more(2)));
		expect(await pullOver(controller, flights)).toBe(pulled(line(6), line(1)));
		expect(await pullOver(controller, flights)).toBe("No unread updates.");
	});

	test("two conditions and six log lines: the first pull shows the status and five lines and marks both conditions and those lines, the next pull the sixth", async () => {
		const controller = await polling();
		const store = controller.tickets;
		reportedDone(store, 6);
		const flights = [blocked("a", "t7"), { id: "b", terminal: "t3", session: "live", condition: "error" }];
		const line = (id: number): string => `Flight a reports done on #${id}.`;
		expect(await pullOver(controller, flights)).toBe(pulled(conditionLine(flights[0]), conditionLine(flights[1]), ...[1, 2, 3, 4, 5].map(line)).replace(FOOTER, more(1)));
		expect(marked(controller)).toEqual({ "a@t7": "blocked", "b@t3": "error" });
		expect(await pullOver(controller, flights)).toBe(pulled(line(6)));
	});

	test("more than five conditions are all marked read in the first pull, whatever the cap of updates, which still shows five", async () => {
		const controller = await polling();
		reportedDone(controller.tickets, 6);
		const flights = [{ id: "a", terminal: "t7", session: "live" }, ...Array.from({ length: 7 }, (_, n) => blocked(`f${n}`, `t${20 + n}`))];
		const line = (id: number): string => `Flight a reports done on #${id}.`;
		expect(await pullOver(controller, flights)).toBe(pulled(...flights.slice(1).map(conditionLine), ...[1, 2, 3, 4, 5].map(line)).replace(FOOTER, more(1)));
		expect(Object.keys(marked(controller)).sort()).toEqual(Array.from({ length: 7 }, (_, n) => `f${n}@t${20 + n}`));
		expect(await pullOver(controller, flights)).toBe(pulled(line(6)));
	});

	test("a pull with nothing unread shows the status and says there are no unread updates; one with updates shows the status, a heading line with their count, the updates and the footer", async () => {
		const controller = await polling();
		const flights = [{ id: "a", terminal: "t7", session: "live" }];
		controller.program({ out: statusWithText(flights) });
		expect(await controller.run("flight", { op: "updates" })).toEqual({ text: `${statusBlock(flights)}\n\nNo unread updates.` });
		const id = claimed(controller.tickets, "sp1/a@t7");
		controller.tickets.done([id], "sp1/a@t7", "x", {}, NOW);
		expect(await controller.run("flight", { op: "updates" })).toEqual({ text: `${statusBlock(flights)}\n\n${pulled(`Flight a reports done on #${id}.`)}` });
	});

	test("a pull shows and marks from one run of the program: the status text it shows is the one the run that gave the conditions printed, and no second status runs", async () => {
		const controller = await polling();
		const before = controller.calls().length;
		// The run with the conditions carries its own text; a plain `status` would print another, which the pull must not show.
		controller.program({ out: statusWithText([blocked("a", "t1")], undefined, "the text of the run that saw a blocked"), listing: "the text of a later run that saw a clear" });
		expect(await controller.run("flight", { op: "updates" })).toEqual({ text: `the text of the run that saw a blocked\n\n${pulled(conditionLine(blocked("a", "t1")))}` });
		expect(controller.calls().slice(before).map(call => call.args)).toEqual([["status", "--json", "--with-text"]]);
		expect(marked(controller)).toEqual({ "a@t1": "blocked" });
	});

	test("two new conditions and one log line, which the line counted as 3, are 3 unread updates in the pull: each condition names its flight by id, the status says what it is", async () => {
		const controller = await polling();
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		const flights = [blocked("a", "t7"), { id: "b", terminal: "t3", session: "ended", condition: "ended" }];
		expect(await roundOver(controller, flights)).toEqual([unread(3)]);
		const answer = await pullOver(controller, flights);
		expect(answer).toBe(pulled(conditionLine(flights[0]), conditionLine(flights[1]), "Flight a reports done on #5."));
		expect(answer).toStartWith("3 unread updates, now marked read");
	});

	test("the byte guard counts the status: under a long status the first update still goes and the next is left for another pull", async () => {
		const controller = await polling();
		reportedDone(controller.tickets, 2);
		// A status just under the bound: alone it leaves no room for a second line.
		const text = "x".repeat(29_950);
		controller.program({ out: statusWithText(listed("a"), undefined, text) });
		const answer = (await controller.run("flight", { op: "updates" })).text;
		expect(answer).toStartWith(`${text}\n\n`);
		expect(answer.slice(text.length + 2)).toBe(pulled("Flight a reports done on #1.").replace(FOOTER, more(1)));
	});

	test("the byte guard stops a pull of long messages before five: messages of multi-byte text are cut where the answer would pass the byte bound", async () => {
		const controller = await polling();
		const sentAt = Date.now() - FIVE_MINUTES - 30_000;
		// 10 messages of 2000 characters, 3 bytes each: 6 KB a message.
		for (let n = 1; n <= 10; n++) controller.tickets.message("sp1/a@t7", `MSG-${n} `.padEnd(2000, "漢"), sentAt + n);
		const first = await pullOver(controller, listed("a"));
		const shown = [...first.matchAll(/MSG-(\d+) /g)].length;
		expect(shown).toBeGreaterThan(0);
		expect(shown).toBeLessThan(5);
		expect(Buffer.byteLength(first)).toBeLessThan(31_000);
		expect(first).toContain(`${10 - shown} more unread: run \`flight updates\` again.`);
		expect(controller.cursor()?.messages).toBe(shown);
	});

	test("a round whose status was asked for before a pull marked a condition does not forget that mark", async () => {
		const controller = await polling();
		controller.tickets.markRead(SPACE, cursorAt(0), new Map([["a@t1", "error"]]));
		controller.hooks.override.readConditions = function (this: Tickets, ...args: unknown[]) {
			const marks = this.readConditions(...(args as [string]));
			// A pull marks the flight's new condition read while the round's status, which still shows it clear, is being asked for.
			controller.tickets.markRead(SPACE, cursorAt(0), new Map([["a@t1", "blocked"]]));
			return marks;
		};
		expect(await roundOver(controller, [{ id: "a", terminal: "t1", session: "live" }])).toEqual([]);
		delete controller.hooks.override.readConditions;
		expect(await pullOver(controller, [blocked("a", "t1")])).toEqual(pulled());
	});

	test("over the real ticket file the line counts what the flights did and sent and quotes nothing, the pull shows it, moves the cursor over it and marks it read, and nothing is shown or counted twice", async () => {
		const controller = await polling();
		const store = controller.tickets;
		const [reported, filedByFlight, working, released, foreign] = [
			filed(store, { title: "SECRET title one", body: "SECRET body one" }),
			filed(store, { title: "SECRET title two", by: "sp1/a@t7" }),
			filed(store, { title: "SECRET title three" }),
			filed(store, { title: "SECRET title four" }),
			filed(store, { title: "SECRET title five", by: "sp2/x@t1" }),
		];
		const elsewhere = filed(store, { repo: BRAVO.key, repoLabel: "o", by: "sp1/a@t7" });
		const gone = filed(store, { title: "SECRET title six" });
		store.ready(ALPHA.key, [reported, working, released, gone], CONTROLLER_NAME, NOW);
		store.claim(reported, "sp1/a@t7", NOW + 1);
		store.done([reported], "sp1/a@t7", "SECRET report", {}, NOW + 1);
		store.claim(working, "sp1/b@t3", NOW + 2);
		store.note(working, "sp1/b@t3", "SECRET progress", NOW + 2);
		store.claim(released, "sp1/c@t9", NOW + 3);
		store.release(released, "sp1/c@t9", "sp1/c@t9", "SECRET reason", NOW + 3);
		store.note(foreign, "controller:sp1", "SECRET controller note", NOW + 4);
		store.claim(gone, "sp1/c@t9", NOW + 5);
		store.letGo(gone, "sp1/c@t9", "SECRET reason", "feature/x", NOW + 5);
		store.message("sp1/b@t3", "Which name should it have?", Date.now() - FIVE_MINUTES);

		const flights = [...listed("a", "b", "c"), blocked("d", "t2")];
		const told = await roundOver(controller, flights);
		expect(told).toEqual([unread(8)]);
		expect(told[0]).not.toContain("Which");
		const first = await pullOver(controller, flights);
		// Five of the six lines come with the status and its one condition; the last line and the message come in the next pull.
		expect(first).toEqual(
			pulled(
				conditionLine(flights[3]),
				`Flight a filed #${filedByFlight}.`,
				`A flight of another tower filed #${foreign}.`,
				`Flight a filed #${elsewhere}.`,
				`Flight a reports done on #${reported}.`,
				`#${released} went back to the queue: the session of flight c ended.`,
			).replace(FOOTER, more(2)),
		);
		const second = await pullOver(controller, flights);
		expect(second).toEqual(pulledMessages([{ from: "b", ago: "5m ago", text: "Which name should it have?" }], `#${gone} went back to the queue: flight c let it go.`));
		expect(`${told.join("\n")}\n${first}\n${second}`).not.toContain("SECRET");
		const tickets = store.list([ALPHA.key, BRAVO.key]).map(ticket => store.get(ticket.id));
		// Log ids count the entries one by one: none is deleted.
		expect(controller.cursor()).toEqual({ log: tickets.flatMap(ticket => ticket.log).length, messages: 1 });
		expect(elsewhere).toBeGreaterThan(foreign);
		expect(await pullOver(controller, flights)).toEqual(pulled());
		expect(await roundOver(controller, flights)).toEqual([]);
	});

	test("a pull shows each message below the messages marking line, naming its flight, quoted line by line and not merged with another that says the same, and marks it read", async () => {
		const controller = await polling();
		const store = controller.tickets;
		// Half a minute past five, so every message reads `5m ago` however fast the pull runs.
		const sentAt = Date.now() - FIVE_MINUTES - 30_000;
		store.message("sp1/b@t3", "Which name should it have?\nI need it by Friday.", sentAt);
		store.message("sp1/a@t7", "Done pushing.", sentAt + 1);
		store.message("sp1/a@t7", "Done pushing.", sentAt + 2);
		store.message("sp1/z@t4", "Closed since.", sentAt + 3);
		store.message("sp2/x@t1", "Another tower's.", sentAt + 4);
		store.message(CONTROLLER_NAME, "The controller's own.", sentAt + 5);
		const flights = [{ id: "a", title: "Ticket panel", terminal: "t7", session: "unknown" }, { id: "b", terminal: "t3", session: "unknown" }];
		expect(await pullOver(controller, flights)).toEqual(
			pulledMessages([
				{ from: "b", ago: "5m ago", text: "Which name should it have?\nI need it by Friday." },
				{ from: "a · Ticket panel", ago: "5m ago", text: "Done pushing." },
				{ from: "a · Ticket panel", ago: "5m ago", text: "Done pushing." },
				{ from: "z (closed)", ago: "5m ago", text: "Closed since." },
			]),
		);
		expect(await pullOver(controller, flights)).toBe("No unread updates.");
		expect(await roundOver(controller, flights)).toEqual([]);
	});

	test("a message and a done entry of a flight's earlier session (the flight started again, or a closed one whose id a new flight took) are named as an earlier session's, never under the listed flight's title and never as closed", async () => {
		const controller = await polling();
		const store = controller.tickets;
		const done = claimed(store, "sp1/a@t7");
		store.done([done], "sp1/a@t7", "SECRET report", {}, NOW);
		const sentAt = Date.now() - FIVE_MINUTES - 30_000;
		store.message("sp1/a@t7", "Asked before the restart.", sentAt);
		store.message("sp1/a@t9", "Asked by the session that runs now.", sentAt + 1);
		// Flight `a` was started again and runs in terminal t9 now; its earlier session ran in t7.
		const flights = [{ id: "a", title: "Docs pass", terminal: "t9", session: "live" }];
		expect(await pullOver(controller, flights)).toEqual(
			pulledMessages(
				[
					{ from: "a (an earlier session)", ago: "5m ago", text: "Asked before the restart." },
					{ from: "a · Docs pass", ago: "5m ago", text: "Asked by the session that runs now." },
				],
				`Flight a (an earlier session) reports done on #${done}.`,
			),
		);
	});

	test("a message of another workspace's flight counts and shows nothing for this controller, though it is the file's newest", async () => {
		const controller = await polling();
		const store = controller.tickets;
		store.message("sp1/a@t7", "Which name should it have?", Date.now());
		expect(await roundOver(controller, listed("a"))).toEqual([unread(1)]);
		store.message("sp2/x@t1", "Another tower's question.", Date.now());
		expect(await roundOver(controller, listed("a"))).toEqual([unread(1)]);
		store.message("sp1/b@t3", "Mine, too.", Date.now());
		expect(await roundOver(controller, listed("a", "b"))).toEqual([unread(2)]);
		expect(await pullOver(controller, listed("a", "b"))).not.toContain("Another tower's");
	});

	test("a flight's notes raise no update, on a claimed ticket or on one it reported done: nothing is counted, shown or sent", async () => {
		const controller = await polling();
		const store = controller.tickets;
		const [working, finished] = [claimed(store, "sp1/a@t7"), claimed(store, "sp1/c@t9")];
		store.done([finished], "sp1/c@t9", "SECRET report", {}, NOW);
		const flights = listed("a", "c");
		expect(await pullOver(controller, flights)).toEqual(pulled(`Flight c reports done on #${finished}.`));

		store.note(working, "sp1/a@t7", "SECRET progress", NOW);
		store.note(finished, "sp1/c@t9", "SECRET the demo is up", NOW);
		store.note(finished, "sp1/c@t9", "SECRET kept the name", NOW);
		expect(await roundOver(controller, flights)).toEqual([]);
		expect(await pullOver(controller, flights)).toEqual(pulled());
	});

	test("a pull answers from the state at its moment: nothing on a ticket closed since, a done shown once whatever came after it on its ticket (a send-back, its own pilot's claim again), a message never left out, and a flight closed since named so", async () => {
		const controller = await polling();
		const store = controller.tickets;
		const [closed, sentBack, reclaimed, orphan] = [claimed(store, "sp1/a@t7"), claimed(store, "sp1/a@t7"), claimed(store, "sp1/a@t7"), claimed(store, "sp1/c@t9")];
		store.done([closed], "sp1/a@t7", "SECRET report", {}, NOW + 1);
		store.closeTicket(closed, CONTROLLER_NAME, "merged", NOW + 2);
		store.done([sentBack], "sp1/a@t7", "SECRET report", {}, NOW + 1);
		expect(store.give(sentBack, "sp1/a@t7", true, "", NOW + 2, null).recorded).toBe(true);
		store.done([reclaimed], "sp1/a@t7", "SECRET report", {}, NOW + 1);
		store.claim(reclaimed, "sp1/a@t7", NOW + 2);
		store.done([orphan], "sp1/c@t9", "SECRET report", {}, NOW + 5);
		// The message of a flight the tower no longer lists is shown too, under the name it had.
		store.message("sp1/c@t9", "Still waiting for an answer", Date.now() - FIVE_MINUTES);
		const flights = listed("a", "b");
		expect(await roundOver(controller, flights)).toEqual([unread(4)]);
		expect(await pullOver(controller, flights)).toEqual(
			pulledMessages(
				[{ from: "c (closed)", ago: "5m ago", text: "Still waiting for an answer" }],
				`Flight a reports done on #${sentBack}.`,
				`Flight a reports done on #${reclaimed}.`,
				`Flight c (closed) reports done on #${orphan}.`,
			),
		);
		expect(await pullOver(controller, flights)).toEqual(pulled());
	});

	test("an update or a message written while a pull reads stays unread: the next pull shows it", async () => {
		const controller = await polling();
		const store = controller.tickets;
		const [one, two] = [claimed(store, "sp1/a@t7"), claimed(store, "sp1/b@t3")];
		store.done([one], "sp1/a@t7", "SECRET report", {}, NOW);
		store.message("sp1/a@t7", "First question", Date.now() - FIVE_MINUTES);
		controller.hooks.override.news = function (this: Tickets, ...args: unknown[]) {
			const read = this.news(...(args as [string, string[]]));
			store.done([two], "sp1/b@t3", "SECRET report", {}, NOW);
			store.message("sp1/b@t3", "Second question", Date.now() - FIVE_MINUTES);
			return read;
		};
		const flights = listed("a", "b");
		expect(await pullOver(controller, flights)).toEqual(pulledMessages([{ from: "a", ago: "5m ago", text: "First question" }], `Flight a reports done on #${one}.`));
		delete controller.hooks.override.news;
		expect(await pullOver(controller, flights)).toEqual(pulledMessages([{ from: "b", ago: "5m ago", text: "Second question" }], `Flight b reports done on #${two}.`));
		expect(await pullOver(controller, flights)).toEqual(pulled());
	});

	test("two controller sessions of one workspace: a pull marks read for both what it showed, news, messages and conditions, and nothing it did not show", async () => {
		const first = await polling();
		const second = await boot({ ...CONTROLLER_ENV, AIRPORT_HOME: first.home });
		await second.fire("session_start");
		const store = first.tickets;
		const [one, two] = [claimed(store, "sp1/a@t7"), claimed(store, "sp1/b@t3")];
		store.done([one], "sp1/a@t7", "SECRET report", {}, NOW);
		store.message("sp1/a@t7", "First question", Date.now() - FIVE_MINUTES);
		const flights = [...listed("a", "b"), blocked("d", "t2")];
		expect(await pullOver(first, flights)).toEqual(pulledMessages([{ from: "a", ago: "5m ago", text: "First question" }], conditionLine(flights[2]), `Flight a reports done on #${one}.`));
		store.done([two], "sp1/b@t3", "SECRET report", {}, NOW);
		store.message("sp1/b@t3", "Second question", Date.now() - FIVE_MINUTES);
		expect(await pullOver(second, flights)).toEqual(pulledMessages([{ from: "b", ago: "5m ago", text: "Second question" }], `Flight b reports done on #${two}.`));
		expect(await pullOver(first, flights)).toEqual(pulled());
	});

	test("a pull in a tower without a repository shows a ticket another workspace's session filed in its folder's place, as another tower's, and one filed in a place the status does not list is no news", async () => {
		const controller = await polling();
		const place = plainTower(controller);
		const store = controller.tickets;
		const foreign = filed(store, { repo: place.key, repoLabel: place.label, title: "SECRET title", by: "sp2/x@t1" });
		filed(store, { repo: place.key, repoLabel: place.label, by: CONTROLLER_NAME });
		filed(store, { repo: "folder:/elsewhere", repoLabel: "elsewhere", by: "sp2/x@t1" });
		expect(await pullOver(controller, [], [place.key])).toEqual(pulled(`A flight of another tower filed #${foreign}.`));
		expect(newsCalls(controller).at(-1)).toEqual(["news", SPACE, [place.key]]);
	});

	test("a condition that was read stays read across a new conversation and a restart of the controller, and a new condition of the same flight is unread", async () => {
		const controller = await polling();
		await pullOver(controller, [blocked("a", "t1")]);
		expect(marked(controller)).toEqual({ "a@t1": "blocked" });
		await controller.fire("session_switch");
		expect(await roundOver(controller, [blocked("a", "t1")])).toEqual([]);
		await controller.fire("session_shutdown");
		const again = await boot({ ...CONTROLLER_ENV, AIRPORT_HOME: controller.home });
		await again.fire("session_start");
		expect(marked(controller)).toEqual({ "a@t1": "blocked" });
		expect(await roundOver(again, [blocked("a", "t1")])).toEqual([]);
		const error = { id: "a", terminal: "t1", session: "live", condition: "error" };
		expect(await roundOver(again, [error])).toEqual([unread(1)]);
	});
});
