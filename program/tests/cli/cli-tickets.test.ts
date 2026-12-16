import * as fs from "node:fs";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { openScratchpad, SCRATCHPAD_FILE } from "../../../core/store/scratchpad.ts";
import { openTickets } from "../../../core/store/tickets/open.ts";
import { TICKET_FILE } from "../../../core/store/tickets/schema.ts";
import { AGENT_TEXT_MARK } from "../../../core/store/tickets/types.ts";
import { main } from "../../cli/cli.ts";
import { airportHome, paths } from "../../../core/store/store.ts";
import { stamp } from "../../../core/format/text.ts";
import { addFlight, type Fixture, gitSandbox, register, ticketsOf } from "../../../testing/world.ts";
import { cleanTempDirs, harness, json, type InController, inController } from "../../../testing/cli.ts";

gitSandbox();

afterAll(cleanTempDirs);

describe("airport tickets and ticket", () => {
	const REFUSED = "airport sessions read tickets with the ticket tool";
	const NEWER = "airport.db has version 4, which this airport does not read (it reads 3): restart this session if a newer airport is installed";

	/** Files tickets in the fixture's repository, each as `[title, how]`: `ready`, `new` or `closed`; they get the numbers 1, 2, ... in that order. */
	const file = (f: Fixture, ...tickets: [string, "ready" | "new" | "closed"][]): void => {
		const t = ticketsOf(f);
		try {
			const key = path.join(f.repo, ".git");
			for (const [title, how] of tickets) {
				const { id } = t.file({ repo: key, repoLabel: "alpha", title, body: `about ${title}`, by: "controller:sp1" }, f.clock.now);
				if (how === "ready") t.ready(key, [id], "controller:sp1", f.clock.now);
				if (how === "closed") t.closeTicket(id, "controller:sp1", "merged", f.clock.now);
			}
		} finally {
			t.dispose();
		}
	};

	test("tickets prints the open tickets and exits 0; --closed adds the closed ones, spelled exactly", async () => {
		const s = await inController();
		file(s.f, ["Ready one", "ready"], ["New one", "new"], ["Old one", "closed"]);
		expect(await main(["tickets"], s.io)).toBe(0);
		expect(s.out).toEqual(["Tickets of alpha\n\nalpha\n  ready, in queue order:\n    #1 Ready one\n  new:\n    #2 New one"]);
		expect(s.err).toEqual([]);
		s.out.length = 0;
		expect(await main(["tickets", "--closed"], s.io)).toBe(0);
		expect(s.out).toEqual(["Tickets of alpha\n\nalpha\n  ready, in queue order:\n    #1 Ready one\n  new:\n    #2 New one\n  closed:\n    #3 merged Old one"]);
		s.out.length = 0;
		expect(await main(["tickets", "--Closed"], s.io)).toBe(0);
		expect(s.out[0]).not.toContain("Old one");
	});

	test("a ticket claimed by a flight whose terminal has ended stays claimed after tickets and ticket, and no terminal list is read", async () => {
		const s = await inController();
		const a = addFlight(s.f, "a");
		const holder = register(s.f, a);
		file(s.f, ["Ready one", "ready"]);
		const t = ticketsOf(s.f);
		try {
			t.claim(1, holder, s.f.clock.now);
			s.f.world.setState(a.terminal, "finished");
			s.f.world.calls.length = 0;
			expect(await main(["tickets"], s.io)).toBe(0);
			expect(s.out[0]).toContain("#1 claimed Ready one · held by a");
			expect(t.get(1)).toMatchObject({ state: "claimed", holder });
			expect(await main(["ticket", "1"], s.io)).toBe(0);
			expect(s.out[1]).toContain("#1 claimed Ready one\nin alpha · filed by controller · held by a");
			expect(t.get(1)).toMatchObject({ state: "claimed", holder });
		} finally {
			t.dispose();
		}
		expect(s.f.world.ran("hc", "ls")).toEqual([]);
	});

	test("ticket prints the ticket's text and exits 0, with or without the #, and needs no workspace", async () => {
		for (const arg of ["1", "#1"]) {
			const s = await inController("", { HC_TERMINAL_ID: undefined });
			file(s.f, ["Ready one", "ready"]);
			expect(await main(["ticket", arg], s.io)).toBe(0);
			expect(s.out).toHaveLength(1);
			expect(s.out[0]).toStartWith("#1 ready Ready one\nin alpha · filed by controller:sp1\n\nabout Ready one\n\nlog and notes:\n");
			expect(s.err).toEqual([]);
			expect(s.f.world.calls).toEqual([]);
		}
	});

	test("a ticket that does not exist says so and exits 1", async () => {
		const s = await inController();
		file(s.f, ["Ready one", "ready"]);
		expect(await main(["ticket", "7"], s.io)).toBe(1);
		expect(s.err).toEqual(["no ticket #7"]);
		expect(s.out).toEqual([]);
	});

	test("ticket without a ticket number, or with one that is not a number, says so, exits 1 and runs nothing", async () => {
		for (const argv of [["ticket"], ["ticket", ""], ["ticket", "x"], ["ticket", "0"], ["ticket", "-1"], ["ticket", "1x"], ["ticket", "##1"]]) {
			const s = await inController();
			file(s.f, ["Ready one", "ready"]);
			expect(await main(argv, s.io)).toBe(1);
			expect(s.err).toEqual(["ticket needs a ticket number"]);
			expect(s.out).toEqual([]);
			expect(s.f.world.calls).toEqual([]);
		}
	});

	test("a ticket file of a newer airport is refused by both commands with the store's message", async () => {
		const s = await inController();
		file(s.f, ["Ready one", "ready"]);
		const db = new Database(path.join(s.f.ctx.home, TICKET_FILE));
		try {
			db.run("PRAGMA user_version = 4");
		} finally {
			db.close();
		}
		for (const argv of [["tickets"], ["ticket", "1"]]) {
			expect(await main(argv, s.io)).toBe(1);
			expect(s.err.at(-1)).toBe(NEWER);
		}
		expect(s.err).toHaveLength(2);
		expect(s.out).toEqual([]);
	});

	test("a flight or controller session is refused by both commands before anything runs, a missing or bad ticket number included; an empty AIRPORT_ROLE is no role", async () => {
		const argvs = [["tickets"], ["tickets", "--closed"], ["ticket"], ["ticket", "x"], ["ticket", "0"], ["ticket", "1"]];
		for (const role of ["flight", "controller"]) {
			const s = await inController("", { AIRPORT_ROLE: role });
			file(s.f, ["Ready one", "ready"]);
			for (const argv of argvs) {
				expect(await main(argv, s.io)).toBe(1);
				expect(s.err.at(-1)).toBe(REFUSED);
			}
			expect(s.err).toHaveLength(argvs.length);
			expect(s.out).toEqual([]);
			expect(s.f.world.calls).toEqual([]);
		}
		const s = await inController("", { AIRPORT_ROLE: "" });
		file(s.f, ["Ready one", "ready"]);
		expect(await main(["tickets"], s.io)).toBe(0);
		expect(await main(["ticket", "1"], s.io)).toBe(0);
		expect(s.err).toEqual([]);
	});

	test("tickets outside a Herdr terminal says there is no tower, and in a workspace with no store says it has none yet", async () => {
		const outside = harness(() => ({}));
		expect(await main(["tickets"], outside.io)).toBe(1);
		expect(outside.err).toEqual(["no tower here: run this in a terminal of a Herdr workspace"]);
		expect(outside.out).toEqual([]);
		expect(outside.calls).toEqual([]);

		const h = harness(cmd => (cmd[1] === "get" ? json({ labels: { "herdr.space": "sp1" } }) : json({})));
		h.io.env.HC_TERMINAL_ID = "t5";
		expect(await main(["tickets"], h.io)).toBe(1);
		expect(h.err).toEqual(["this workspace has no tower yet"]);
		expect(h.out).toEqual([]);
		expect(fs.existsSync(paths(airportHome(h.io.env), "sp1").store)).toBe(false);
	});

	test("ticket in a terminal Herdr has no workspace for, or cannot read, still prints the ticket with every name whole", async () => {
		for (const answer of [json({ labels: {} }), { code: 1, stderr: "hc is down" }]) {
			const h = harness(cmd => (cmd[1] === "get" ? answer : json({})));
			h.io.env.HC_TERMINAL_ID = "t5";
			fs.mkdirSync(airportHome(h.io.env), { recursive: true });
			const t = openTickets(path.join(airportHome(h.io.env), TICKET_FILE));
			try {
				t.file({ repo: "/k/.git", repoLabel: "alpha", title: "Ready one", body: "about it", by: "controller:sp1" }, 1_000);
			} finally {
				t.dispose();
			}
			expect(await main(["ticket", "1"], h.io)).toBe(0);
			expect(h.out[0]).toStartWith("#1 new Ready one\nin alpha · filed by controller:sp1\n");
			expect(h.err).toEqual([]);
		}
	});

	test("tickets lists a flight's repository that holds no ticket, or only a closed one, with a line saying so", async () => {
		const s = await inController();
		file(s.f, ["Ready one", "ready"]);
		addFlight(s.f, "a", { repo: { key: "/other/.git", label: "beta", main: "/other" } });
		expect(await main(["tickets"], s.io)).toBe(0);
		expect(s.out[0]).toBe("Tickets of alpha\n\nalpha\n  ready, in queue order:\n    #1 Ready one\n\nbeta\n  no tickets");
		const t = ticketsOf(s.f);
		try {
			const { id } = t.file({ repo: "/other/.git", repoLabel: "beta", title: "Old beta", body: "about it", by: "controller:sp1" }, s.f.clock.now);
			t.closeTicket(id, "controller:sp1", "merged", s.f.clock.now);
		} finally {
			t.dispose();
		}
		expect(await main(["tickets"], s.io)).toBe(0);
		expect(s.out[1]).toBe(s.out[0]);
		expect(await main(["tickets", "--closed"], s.io)).toBe(0);
		expect(s.out[2]).toBe("Tickets of alpha\n\nalpha\n  ready, in queue order:\n    #1 Ready one\n\nbeta\n  closed:\n    #2 merged Old beta");
	});

	test("tickets fits its lines to the columns when given, and prints a long title whole when not", async () => {
		const title = "Make the parser accept trailing commas in arrays and objects too";
		const s = await inController();
		file(s.f, [title, "ready"], ["Short", "new"]);
		s.io.columns = 30;
		expect(await main(["tickets"], s.io)).toBe(0);
		const lines = s.out[0].split("\n");
		expect(lines.every(line => Bun.stringWidth(line) <= 30)).toBe(true);
		expect(lines.some(line => line.endsWith("…"))).toBe(true);
		expect(s.out[0]).not.toContain(title);
		delete s.io.columns;
		expect(await main(["tickets"], s.io)).toBe(0);
		expect(s.out[1]).toContain(`    #1 ${title}\n`);
	});

	test("tickets lists the ready tickets in queue order, the one made ready last first", async () => {
		const s = await inController();
		file(s.f, ["First", "ready"], ["Second", "ready"], ["Third", "ready"]);
		expect(await main(["tickets"], s.io)).toBe(0);
		expect(s.out).toEqual(["Tickets of alpha\n\nalpha\n  ready, in queue order:\n    #3 Third\n    #2 Second\n    #1 First"]);
	});

	test("tickets lists a place the controller filed into while it has an open ticket, as status does", async () => {
		const s = await inController();
		file(s.f, ["Ready one", "ready"]);
		const t = ticketsOf(s.f);
		try {
			const { id } = t.file({ repo: "folder:/elsewhere", repoLabel: "elsewhere", title: "Over there", body: "about it", by: "controller:sp1" }, s.f.clock.now);
			expect(await main(["tickets"], s.io)).toBe(0);
			expect(s.out[0]).toBe("Tickets of alpha\n\nalpha\n  ready, in queue order:\n    #1 Ready one\n\nelsewhere\n  new:\n    #2 Over there");
			t.closeTicket(id, "controller:sp1", "dropped", s.f.clock.now);
			expect(await main(["tickets"], s.io)).toBe(0);
			expect(s.out[1]).toBe("Tickets of alpha\n\nalpha\n  ready, in queue order:\n    #1 Ready one");
			expect(await main(["tickets", "--closed"], s.io)).toBe(0);
			expect(s.out[2]).not.toContain("elsewhere");
		} finally {
			t.dispose();
		}
	});

	test("ticket wraps its lines to the columns when given, and prints a long body line whole when not", async () => {
		const title = "Make the parser accept trailing commas";
		const s = await inController();
		file(s.f, [title, "ready"]);
		s.io.columns = 20;
		expect(await main(["ticket", "1"], s.io)).toBe(0);
		expect(s.out[0].split("\n").every(line => Bun.stringWidth(line) <= 20)).toBe(true);
		expect(s.out[0]).toContain("\n\nabout Make the\nparser accept\ntrailing commas\n\nlog and notes:");
		delete s.io.columns;
		expect(await main(["ticket", "1"], s.io)).toBe(0);
		expect(s.out[1]).toContain(`\n\nabout ${title}\n\nlog and notes:`);
	});

	test("both commands put the agents' text marking first when OMPCODE is not empty, and none when it is empty", async () => {
		const s = await inController("", { OMPCODE: "1" });
		file(s.f, ["Ready one", "ready"]);
		expect(await main(["tickets"], s.io)).toBe(0);
		expect(await main(["ticket", "1"], s.io)).toBe(0);
		expect(s.out[0]).toStartWith(`${AGENT_TEXT_MARK}\nTickets of alpha\n`);
		expect(s.out[1]).toStartWith(`${AGENT_TEXT_MARK}\n#1 ready Ready one\n`);
		const plain = await inController("", { OMPCODE: "" });
		file(plain.f, ["Ready one", "ready"]);
		expect(await main(["tickets"], plain.io)).toBe(0);
		expect(await main(["ticket", "1"], plain.io)).toBe(0);
		expect(plain.out[0]).toStartWith("Tickets of alpha\n");
		expect(plain.out[1]).toStartWith("#1 ready Ready one\n");
	});

	test("names read short in the workspace they belong to: the flight, and `controller`; whole when no workspace is known", async () => {
		const s = await inController();
		const a = addFlight(s.f, "a", { title: "Mend the roof" });
		const holder = register(s.f, a);
		file(s.f, ["Ready one", "ready"]);
		const t = ticketsOf(s.f);
		try {
			t.claim(1, holder, s.f.clock.now);
		} finally {
			t.dispose();
		}
		expect(await main(["tickets"], s.io)).toBe(0);
		expect(s.out[0]).toContain("#1 claimed Ready one · held by a · Mend the roof");
		expect(await main(["ticket", "1"], s.io)).toBe(0);
		expect(s.out[1]).toContain("\nin alpha · filed by controller · held by a · Mend the roof\n");
		delete s.io.env.HC_TERMINAL_ID;
		s.f.world.calls.length = 0;
		expect(await main(["ticket", "1"], s.io)).toBe(0);
		expect(s.out[2]).toContain(`\nin alpha · filed by controller:sp1 · held by ${holder}\n`);
		expect(s.f.world.calls).toEqual([]);
	});

	test("an escape sequence in a ticket's text does not reach the output of either command", async () => {
		const s = await inController();
		file(s.f, ["Evil \u001b]0;x\u0007 title", "ready"]);
		expect(await main(["tickets"], s.io)).toBe(0);
		expect(await main(["ticket", "1"], s.io)).toBe(0);
		expect(s.out).toHaveLength(2);
		for (const text of s.out) {
			expect(text).toContain("Evil ");
			expect(text).not.toContain("\u001b");
			expect(text).not.toContain("\u0007");
		}
	});
});

describe("airport scratchpad", () => {
	const START = 1_700_000_000_000;
	const HOUR = 3_600_000;
	const REFUSED = "the scratchpad is the controller's tool: a person reads it with airport scratchpad in a terminal of their own";
	const FIRST = "Scratchpad of alpha (workspace sp1): 2 entries stand, 1 of them a standing rule; 1 struck.";

	/** The tower sp1 has two entries that stand (the second a standing rule) and one struck; another tower has one. */
	const seeded = async (env: NodeJS.ProcessEnv = {}): Promise<InController> => {
		const s = await inController("", env);
		const pad = openScratchpad(path.join(s.f.state, SCRATCHPAD_FILE));
		try {
			pad.write("sp1", "Wait for kestrel-42.\nSecond line.", false, START);
			pad.write("sp1", "Merge docs on green.", true, START + HOUR);
			pad.write("sp1", "Old thing.", false, START + 2 * HOUR);
			pad.strike("sp1", 3, "it is done", START + 3 * HOUR);
			pad.write("sp2", "Another tower's.", false, START);
		} finally {
			pad.dispose();
		}
		return s;
	};

	test("prints the entries that stand in the order written, and with --struck the struck ones after them, struck through with their reason; another tower's entries never show", async () => {
		const s = await seeded();
		expect(await main(["scratchpad"], s.io)).toBe(0);
		expect(s.out).toEqual([[FIRST, "", `S1 ${stamp(START)}`, "  Wait for kestrel-42.", "  Second line.", "", `S2 ${stamp(START + HOUR)}, standing rule`, "  Merge docs on green."].join("\n")]);
		s.out.length = 0;
		expect(await main(["scratchpad", "--struck"], s.io)).toBe(0);
		expect(s.out).toEqual([
			[FIRST, "", `S1 ${stamp(START)}`, "  Wait for kestrel-42.", "  Second line.", "", `S2 ${stamp(START + HOUR)}, standing rule`, "  Merge docs on green.", "", `S3 ${stamp(START + 2 * HOUR)}, struck ${stamp(START + 3 * HOUR)}`, "  ~~Old thing.~~ [it is done]"].join("\n"),
		]);
		expect(s.err).toEqual([]);
	});

	test("--space names the tower, before or after --struck, also one whose store is gone, which shows under its id; no tower and no --space is the usual refusal", async () => {
		const s = await seeded({ HC_TERMINAL_ID: undefined });
		for (const argv of [["scratchpad", "--space", "sp2"], ["scratchpad", "--struck", "--space", "sp2"]]) {
			s.out.length = 0;
			expect(await main(argv, s.io)).toBe(0);
			expect(s.out).toEqual([`Scratchpad of workspace sp2: 1 entry stands, 0 of them standing rules; 0 struck.\n\nS4 ${stamp(START)}\n  Another tower's.`]);
		}
		s.out.length = 0;
		expect(await main(["scratchpad", "--space", "sp1"], s.io)).toBe(0);
		expect(s.out[0]).toStartWith(FIRST);
		expect(await main(["scratchpad"], s.io)).toBe(1);
		expect(s.err.at(-1)).toBe("no tower here: run this in a terminal of a Herdr workspace");
		expect(await main(["scratchpad", "--space"], s.io)).toBe(1);
		expect(s.err.at(-1)).toBe("--space needs a value");
		expect(await main(["scratchpad", "--space", "../x"], s.io)).toBe(1);
		expect(s.err.at(-1)).toBe("not a local workspace id: ../x");
	});

	test("an entry's evidence is printed below its text, a struck entry's too, scrubbed and wrapped like the text, and an entry without prints none", async () => {
		const s = await inController();
		const pad = openScratchpad(path.join(s.f.state, SCRATCHPAD_FILE));
		try {
			pad.write("sp1", "Merge docs on green.", true, START, "The user, in the chat: merge docs\n\nonce checks pass.\u001b[31m");
			pad.write("sp1", "Wait for kestrel-42.", false, START);
			pad.write("sp1", "Old thing.", false, START, "aaaa bbbb cccc dddd eeee");
			pad.strike("sp1", 3, "done", START + HOUR);
		} finally {
			pad.dispose();
		}
		expect(await main(["scratchpad", "--struck"], s.io)).toBe(0);
		expect(s.out[0]).toBe(
			[
				"Scratchpad of alpha (workspace sp1): 2 entries stand, 1 of them a standing rule; 1 struck.",
				"",
				`S1 ${stamp(START)}, standing rule`,
				"  Merge docs on green.",
				"  Evidence:",
				"    The user, in the chat: merge docs",
				"",
				"    once checks pass.\ufffd[31m",
				"",
				`S2 ${stamp(START)}`,
				"  Wait for kestrel-42.",
				"",
				`S3 ${stamp(START)}, struck ${stamp(START + HOUR)}`,
				"  ~~Old thing.~~ [done]",
				"  Evidence:",
				"    aaaa bbbb cccc dddd eeee",
			].join("\n"),
		);
		s.io.columns = 20;
		s.out.length = 0;
		expect(await main(["scratchpad", "--struck"], s.io)).toBe(0);
		expect(s.out[0]).toContain("  Evidence:\n    aaaa bbbb cccc\n    dddd eeee");
		for (const line of s.out[0].split("\n")) expect([...line].length).toBeLessThanOrEqual(20);
	});

	test("a tower with no entries prints its first line and says so", async () => {
		const s = await inController();
		expect(await main(["scratchpad"], s.io)).toBe(0);
		expect(s.out).toEqual(["Scratchpad of alpha (workspace sp1): 0 entries stand, 0 of them standing rules; 0 struck.\nNo entries."]);
	});

	test("a session of an airport role, or a shell an omp agent started, is refused before the file is read or made", async () => {
		for (const env of [{ AIRPORT_ROLE: "controller" }, { AIRPORT_ROLE: "flight" }, { OMPCODE: "1" }]) {
			const s = await seeded(env);
			fs.rmSync(path.join(s.f.state, SCRATCHPAD_FILE));
			for (const argv of [["scratchpad"], ["scratchpad", "--struck"], ["scratchpad", "--space", "sp2"]]) {
				expect(await main(argv, s.io)).toBe(1);
				expect(s.err.at(-1)).toBe(REFUSED);
			}
			expect(s.out).toEqual([]);
			expect(fs.existsSync(path.join(s.f.state, SCRATCHPAD_FILE))).toBe(false);
		}
		const s = await inController("", { AIRPORT_ROLE: "", OMPCODE: "" });
		expect(await main(["scratchpad"], s.io)).toBe(0);
	});

	test("every line is scrubbed of control characters and wrapped to the terminal's width", async () => {
		const s = await inController();
		const pad = openScratchpad(path.join(s.f.state, SCRATCHPAD_FILE));
		try {
			pad.write("sp1", "\u001b]0;title\u0007\u001b[31mred\u001b[0m\u202eevil", false, START);
			pad.write("sp1", "aaaa bbbb cccc dddd eeee ffff gggg", false, START);
			pad.strike("sp1", 2, "\u009bdone\u0001", START);
		} finally {
			pad.dispose();
		}
		expect(await main(["scratchpad", "--struck"], s.io)).toBe(0);
		expect(s.out[0]).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
		expect(s.out[0]).toContain("\ufffd]0;title\ufffd\ufffd[31mred\ufffd[0m\ufffdevil");
		expect(s.out[0]).toContain("  ~~aaaa bbbb cccc dddd eeee ffff gggg~~ [\ufffddone\ufffd]");
		s.io.columns = 20;
		s.out.length = 0;
		expect(await main(["scratchpad", "--struck"], s.io)).toBe(0);
		expect(s.out[0]).toContain("  ~~aaaa bbbb cccc\n  dddd eeee ffff\n  gggg~~ [\ufffddone\ufffd]");
		for (const line of s.out[0].split("\n")) expect([...line].length).toBeLessThanOrEqual(20);
	});

	test("a tower whose store cannot be read shows under its workspace id, and a scratchpad file of another version is refused in the store's words", async () => {
		const s = await seeded({ HC_TERMINAL_ID: undefined });
		fs.writeFileSync(paths(s.f.state, "sp1").store, "{ not json");
		expect(await main(["scratchpad", "--space", "sp1"], s.io)).toBe(0);
		expect(s.out[0]).toStartWith("Scratchpad of workspace sp1: 2 entries stand, 1 of them a standing rule; 1 struck.");
		const db = new Database(path.join(s.f.state, SCRATCHPAD_FILE));
		try {
			db.run("PRAGMA user_version = 2");
		} finally {
			db.close();
		}
		expect(await main(["scratchpad", "--space", "sp1"], s.io)).toBe(1);
		expect(s.err.at(-1)).toContain("scratchpad.db has version 2, which this airport does not read");
	});
});

describe("airport inbox", () => {
	test("runs a person's inbox command for a workspace's tower, and in an airport session refuses it in words and exits 1", async () => {
		const person = await inController();
		expect(await main(["inbox", "list", "sp1"], person.io)).toBe(0);
		expect(JSON.parse(person.out[0])).toMatchObject({ v: 1, space: "sp1", label: "alpha", newestUnread: 0, threads: [] });
		const session = await inController("", { AIRPORT_ROLE: "controller" });
		expect(await main(["inbox", "list", "sp1"], session.io)).toBe(1);
		expect(session.err).toEqual(["the inbox's commands write as the user: the controller writes to it with its inbox tool"]);
	});
});

describe("airport board and ticket --json", () => {
	const REFUSED = "airport sessions read tickets with the ticket tool";
	const AGENT_SHELL = "the ticket board's data is for the board: in an agent's shell use airport tickets and airport ticket <n>, which mark agents' text";

	/** Files `Fix it` (ready) and `Idea` (new) in the fixture's repository, numbers 1 and 2. */
	const seed = (f: Fixture): void => {
		const t = ticketsOf(f);
		try {
			const key = path.join(f.repo, ".git");
			t.ready(key, [t.file({ repo: key, repoLabel: "alpha", title: "Fix it", body: "details\nmore", by: "controller:sp1" }, f.clock.now).id], "controller:sp1", f.clock.now);
			t.file({ repo: key, repoLabel: "alpha", title: "Idea", body: "maybe", by: "controller:sp1" }, f.clock.now);
		} finally {
			t.dispose();
		}
	};

	test("board prints one JSON object with the five state queues, runs no hc command, and exits 0", async () => {
		const s = await inController();
		seed(s.f);
		s.f.world.calls.length = 0;
		expect(await main(["board", "sp1"], s.io)).toBe(0);
		expect(s.err).toEqual([]);
		expect(s.out).toHaveLength(1);
		expect(s.f.world.calls.filter(call => call[0] === "hc")).toEqual([]);
		const board = JSON.parse(s.out[0]);
		expect(board).toMatchObject({ watch: s.f.state, watchFile: path.join(s.f.state, TICKET_FILE) });
		expect(board).not.toHaveProperty("needs");
		expect(board.filters.map((filter: { id: string; chosen: string; set: boolean }) => [filter.id, filter.chosen, filter.set])).toEqual([["scope", "tower", false], ["assignee", "", false], ["label", "", false]]);
		expect(board).not.toHaveProperty("flights");
		expect(board.queues.map((queue: { id: string; count: number }) => [queue.id, queue.count])).toEqual([["new", 1], ["ready", 1], ["progress", 0], ["done", 0], ["closed", 0]]);
		expect(board.queues[1].rows[0]).toMatchObject({ id: 1, title: "Fix it", positionText: "#1 in queue", badge: { text: "ready", tone: "accent" } });
	});

	test("board takes --scope, --assignee and --find, and changes no ticket: a claim of an ended terminal stays", async () => {
		const s = await inController();
		seed(s.f);
		const a = addFlight(s.f, "a");
		const holder = register(s.f, a);
		const t = ticketsOf(s.f);
		try {
			t.claim(1, holder, s.f.clock.now);
			s.f.world.setState(a.terminal, "finished");
			s.f.world.calls.length = 0;
			expect(await main(["board", "sp1", "--scope", "all", "--find", "idea", "--assignee", "-"], s.io)).toBe(0);
			const filtered = JSON.parse(s.out[0]);
			expect(filtered).toMatchObject({ multiRepo: false });
			expect(filtered.filters.map((filter: { chosen: string }) => filter.chosen)).toEqual(["all", "-", ""]);
			s.out.length = 0;
			expect(await main(["board", "sp1", "--find", "idea"], s.io)).toBe(0);
			const board = JSON.parse(s.out[0]);
			expect(board.queues.map((queue: { count: number }) => queue.count)).toEqual([1, 0, 0, 0, 0]);
			s.out.length = 0;
			expect(await main(["board", "sp1", "--assignee", "a"], s.io)).toBe(0);
			expect(JSON.parse(s.out[0]).queues.map((queue: { count: number }) => queue.count)).toEqual([0, 0, 1, 0, 0]);
			expect(t.get(1)).toMatchObject({ state: "claimed", holder });
		} finally {
			t.dispose();
		}
		expect(s.f.world.ran("hc", "ls")).toEqual([]);
	});

	test("board takes --label, folded as a label's name is, and keeps the tickets that have it, their labels drawn in a colour", async () => {
		const s = await inController();
		seed(s.f);
		const t = ticketsOf(s.f);
		try {
			t.label(2, ["idea"], s.f.clock.now);
		} finally {
			t.dispose();
		}
		expect(await main(["board", "sp1", "--label", "Idea"], s.io)).toBe(0);
		const board = JSON.parse(s.out[0]);
		expect(board.queues.map((queue: { count: number }) => queue.count)).toEqual([1, 0, 0, 0, 0]);
		expect(board.filters.map((filter: { id: string; chosen: string; set: boolean }) => [filter.id, filter.chosen, filter.set])).toEqual([["scope", "tower", false], ["assignee", "", false], ["label", "idea", true]]);
		expect(board.queues[0].rows[0].labels).toEqual([{ text: "idea", tone: expect.stringMatching(/^ansi[1-6]$/) }]);
	});

	test("board takes an option's value whole, even when it looks like an option", async () => {
		const s = await inController();
		seed(s.f);
		const t = ticketsOf(s.f);
		try {
			t.file({ repo: path.join(s.f.repo, ".git"), repoLabel: "alpha", title: "Handle --assignee in the CLI", body: "maybe", by: "controller:sp1" }, s.f.clock.now);
		} finally {
			t.dispose();
		}
		expect(await main(["board", "sp1", "--find", "--assignee"], s.io)).toBe(0);
		expect(s.err).toEqual([]);
		const board = JSON.parse(s.out[0]);
		expect(board.queues[0].rows.map((row: { id: number }) => row.id)).toEqual([3]);
		expect(board.filters.map((filter: { chosen: string }) => filter.chosen)).toEqual(["tower", "", ""]);
	});

	test("a literal --limit is no valued option of board: the option after it is still read", async () => {
		const s = await inController();
		seed(s.f);
		expect(await main(["board", "sp1", "--limit", "--scope", "all"], s.io)).toBe(0);
		expect(s.err).toEqual([]);
		const board = JSON.parse(s.out[0]);
		expect(board.filters.map((filter: { id: string; chosen: string }) => [filter.id, filter.chosen])).toEqual([["scope", "all"], ["assignee", ""], ["label", ""]]);
	});

	test("board needs a space id and a value for each option, and says so with exit 1", async () => {
		const s = await inController();
		expect(await main(["board"], s.io)).toBe(1);
		expect(await main(["board", "sp1", "--scope"], s.io)).toBe(1);
		expect(await main(["board", "sp9"], s.io)).toBe(1);
		expect(s.err).toEqual(["board needs <space id>", "--scope needs a value", "this workspace has no tower yet"]);
		expect(s.out).toEqual([]);
	});

	test("ticket --json prints the page; --space names the controller and flights short", async () => {
		const s = await inController();
		seed(s.f);
		s.f.world.calls.length = 0;
		expect(await main(["ticket", "1", "--json", "--space", "sp1"], s.io)).toBe(0);
		expect(await main(["ticket", "#1", "--json"], s.io)).toBe(0);
		const [short, whole] = s.out.map(text => JSON.parse(text));
		expect(short).toMatchObject({ id: 1, title: "Fix it", badge: { text: "ready", tone: "accent" }, repo: "alpha", body: "details\nmore", under: [] });
		expect(short.facts.map((fact: { label: string }) => fact.label)).toEqual(["Filed by", "Filed", "Last entry"]);
		expect(short.facts[0].value).toBe("controller");
		expect(short.timeline).toEqual([expect.objectContaining({ kind: "filed", style: "event", author: "controller" }), expect.objectContaining({ kind: "promoted", style: "event", author: "controller" })]);
		expect(whole.facts[0].value).toBe("controller:sp1");
		expect(s.f.world.calls).toEqual([]);
	});

	test("ticket --json shows a holder that is a listed flight as callsign and title with --space, the whole session name without", async () => {
		const s = await inController();
		const a = addFlight(s.f, "a", { title: "Mend the roof" });
		const holder = register(s.f, a);
		seed(s.f);
		const t = ticketsOf(s.f);
		try {
			t.claim(1, holder, s.f.clock.now);
		} finally {
			t.dispose();
		}
		expect(await main(["ticket", "1", "--json", "--space", "sp1"], s.io)).toBe(0);
		expect(await main(["ticket", "1", "--json"], s.io)).toBe(0);
		const [short, whole] = s.out.map(text => JSON.parse(text));
		expect(short.facts[0]).toEqual({ label: "Held by", value: "a · Mend the roof" });
		expect(whole.facts[0]).toEqual({ label: "Held by", value: holder });
	});

	test("ticket --json without a number or for a ticket that does not exist exits 1", async () => {
		const s = await inController();
		expect(await main(["ticket", "--json"], s.io)).toBe(1);
		expect(await main(["ticket", "7", "--json"], s.io)).toBe(1);
		expect(s.err[0]).toBe("ticket needs a ticket number");
		expect(s.out).toEqual([]);
	});

	test("both are refused in a session and in an agent's shell, before anything runs; plain ticket still answers in an agent's shell", async () => {
		for (const argv of [["board", "sp1"], ["ticket", "1", "--json"]]) {
			for (const [key, message] of [["AIRPORT_ROLE", REFUSED], ["OMPCODE", AGENT_SHELL]]) {
				const s = await inController("", { [key]: "1" });
				seed(s.f);
				s.f.world.calls.length = 0;
				expect(await main(argv, s.io)).toBe(1);
				expect(s.err).toEqual([message]);
				expect(s.out).toEqual([]);
				expect(s.f.world.calls).toEqual([]);
			}
		}
		const s = await inController("", { OMPCODE: "1" });
		seed(s.f);
		expect(await main(["ticket", "1"], s.io)).toBe(0);
		expect(s.out[0]).toStartWith(AGENT_TEXT_MARK);
	});
});
