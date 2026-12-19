import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { main } from "../../cli/cli.ts";
import { airportHome, paths } from "../../../core/store/store.ts";
import { addFlight, deliveryRows, gitSandbox, register, ticketsOf } from "../../../testing/world.ts";
import { cleanTempDirs, harness, json, USAGE, FLIGHT_STDIN, inController, placed, fileReady, storedFlights } from "../../../testing/cli.ts";

gitSandbox();

afterAll(cleanTempDirs);

describe("airport command line", () => {
	test("no command, an unknown one, the removed plan and land, and a command not spelled exactly print the usage line and exit 1", async () => {
		for (const argv of [[], ["nope"], ["plan"], ["land", "a"], ["Status"], ["STATUS"], ["statusx"], ["starting"], ["new-flight"], ["constructor"], ["toString"], ["__proto__"], ["--json"], [""]]) {
			const h = harness(() => ({}), FLIGHT_STDIN);
			expect(await main(argv, h.io)).toBe(1);
			expect(h.err).toEqual([USAGE]);
			expect(h.out).toEqual([]);
			expect(h.calls).toEqual([]);
		}
	});

	test("the removed tick command prints the usage line and exits 1", async () => {
		for (const argv of [["tick"], ["tick", "--boot"]]) {
			const h = harness(() => ({}));
			expect(await main(argv, h.io)).toBe(1);
			expect(h.err).toEqual([USAGE]);
			expect(h.out).toEqual([]);
			expect(h.calls).toEqual([]);
		}
	});

	test("install without a folder fails with its message and exits 1", async () => {
		const h = harness(() => ({}));
		expect(await main(["install"], h.io)).toBe(1);
		expect(h.err).toEqual(["install needs <herdr home>"]);
		expect(h.calls).toEqual([]);
	});

	test("an error that is not the airport's own prints its stack and exits 2", async () => {
		const h = harness(() => {
			throw new Error("boom");
		});
		h.io.env.HC_TERMINAL_ID = "t5";
		expect(await main(["status"], h.io)).toBe(2);
		expect(h.err.join("\n")).toContain("boom");
		expect(h.out).toEqual([]);
	});

	test("a command run outside a Herdr terminal says so and exits 1", async () => {
		const h = harness(() => ({}));
		expect(await main(["status"], h.io)).toBe(1);
		expect(h.err).toEqual(["no tower here: run this in a terminal of a Herdr workspace"]);
		expect(h.out).toEqual([]);
		expect(h.calls).toEqual([]);
	});

	test("status in a workspace with no store says so and exits 1", async () => {
		const h = harness(cmd => (cmd[1] === "get" ? json({ labels: { "herdr.space": "sp1" } }) : cmd[1] === "ls" ? json({ terminals: [] }) : json({})));
		h.io.env.HC_TERMINAL_ID = "t5";
		const store = paths(airportHome(h.io.env), "sp1");
		expect(await main(["status"], h.io)).toBe(1);
		expect(h.err).toEqual(["this workspace has no tower yet"]);
		expect(h.out).toEqual([]);
		expect(h.calls[0]).toEqual(["hc", "get", "t5", "--json"]);
		expect(fs.existsSync(store.store)).toBe(false);
	});

	test("a failed choose says so and waits for a key, so its panel stays on screen; a failed open does not", async () => {
		const h = harness(() => ({}));
		h.io.interactive = async () => 127;
		expect(await main(["choose", "yazi"], h.io)).toBe(1);
		expect(h.err).toEqual(["yazi is not on PATH", "Press any key to close.", "(a key)"]);
		const other = harness(() => ({}));
		expect(await main(["open", "finder"], other.io)).toBe(1);
		expect(other.err).toEqual(["open needs a chooser, a board or the tower: yazi or lazygit or tickets or tickets-tab or tower"]);
	});
});

describe("airport run from a flight", () => {
	test("every flight command but status and send fails with the flight's refusal, runs nothing and changes nothing; status still works", async () => {
		const s = await inController(FLIGHT_STDIN, { AIRPORT_FLIGHT: "a", AIRPORT_SPACE: "sp1" });
		const a = placed(s.f);
		fileReady(s.f, 1);
		const stored = fs.readFileSync(paths(s.f.state, "sp1").store, "utf8");
		const argvs = [["new"], ["start", "a"], ["assign", "a", "1"], ["close", "a"]];
		for (const argv of argvs) expect(await main(argv, s.io)).toBe(1);
		expect(s.err).toEqual(argvs.map(() => "flights do not change the tower"));
		expect(s.out).toEqual([]);
		for (const command of ["run", "send", "kill", "rm"]) expect(s.f.world.ran("hc", command)).toEqual([]);
		expect(fs.readFileSync(paths(s.f.state, "sp1").store, "utf8")).toBe(stored);
		expect(storedFlights(s.f)).toEqual([a]);
		expect(await main(["status"], s.io)).toBe(0);
		expect(s.out[0]).toStartWith("Tower alpha: 1 flight, airport none (no version file)\n- a [live]");
		expect(s.err).toHaveLength(argvs.length);
	});

	test("from a flight every flight command but status and send fails with the flight's refusal before its arguments or its stdin are checked", async () => {
		const s = await inController("", { AIRPORT_FLIGHT: "a", AIRPORT_SPACE: "sp1" });
		s.io.stdin = async () => {
			throw new Error("stdin was read");
		};
		placed(s.f);
		s.f.world.calls.length = 0;
		const argvs = [["new"], ["start"], ["close"], ["assign"], ["assign", "a"], ["assign", "a", "x"], ["assign", "a", "0"]];
		for (const argv of argvs) expect(await main(argv, s.io)).toBe(1);
		expect(s.err).toEqual(argvs.map(() => "flights do not change the tower"));
		expect(s.out).toEqual([]);
		expect(s.f.world.calls).toEqual([]);
	});

	test("status --json and send work from a flight, which finds its tower from AIRPORT_SPACE; send delivers under the from-flight line", async () => {
		const s = await inController("", { AIRPORT_FLIGHT: "a", AIRPORT_SPACE: "sp1" });
		const a = placed(s.f);
		expect(await main(["status", "--json"], s.io)).toBe(0);
		expect(s.err).toEqual([]);
		expect(JSON.parse(s.out[0]).flights.map((each: { id: string }) => each.id)).toEqual([a.id]);
		const b = addFlight(s.f, "b");
		register(s.f, b);
		s.f.world.calls.length = 0;
		expect(await main(["send", "b", "who", "rebases?"], s.io)).toBe(0);
		expect(deliveryRows(s.f).map(row => [row.session, row.sender, row.text, row.state])).toEqual([[`sp1/b@${b.terminal}`, "a", "who rebases?", "delivered"]]);
	});

	test("a send whose AIRPORT_FLIGHT names no flight of the tower exits 1 with the refusal, to a flight and to the controller, and posts no row and stores no message", async () => {
		for (const flight of ["zz", "a\nb"]) {
			const s = await inController("", { AIRPORT_FLIGHT: flight, AIRPORT_SPACE: "sp1" });
			placed(s.f, "a");
			placed(s.f, "b");
			for (const to of ["b", "controller"]) expect(await main(["send", to, "hi"], s.io)).toBe(1);
			expect(s.err).toEqual(Array(2).fill("send needs AIRPORT_FLIGHT to name a flight of this tower"));
			expect(s.out).toEqual([]);
			expect(deliveryRows(s.f)).toEqual([]);
			const t = ticketsOf(s.f);
			try {
				expect(t.news("sp1", []).messages).toEqual([]);
			} finally {
				t.dispose();
			}
		}
	});

	test("an empty AIRPORT_FLIGHT counts as not set", async () => {
		const s = await inController(FLIGHT_STDIN, { AIRPORT_FLIGHT: "" });
		expect(await main(["new"], s.io)).toBe(0);
		expect(s.err).toEqual([]);
		expect(s.f.world.runs()).toHaveLength(1);
	});

	test("an AIRPORT_FLIGHT of only blanks is set: a flight command but status and send is refused before its arguments or its stdin are checked, and status still works", async () => {
		for (const flight of [" ", "   ", "\t", "\n", " \t\n"]) {
			const s = await inController("not json", { AIRPORT_FLIGHT: flight, AIRPORT_SPACE: "sp1" });
			const argvs = [["new"], ["start"], ["close"], ["assign", "a", "x"]];
			for (const argv of argvs) expect(await main(argv, s.io)).toBe(1);
			expect(s.err).toEqual(argvs.map(() => "flights do not change the tower"));
			expect(s.out).toEqual([]);
			expect(s.f.world.calls).toEqual([]);
			expect(await main(["status"], s.io)).toBe(0);
		}
	});

	test("open, choose and install are no flight commands: run from a flight they work as usual", async () => {
		const others = harness(() => ({}));
		others.io.env.AIRPORT_FLIGHT = "a";
		others.io.interactive = async () => 127;
		expect(await main(["open", "finder"], others.io)).toBe(1);
		expect(await main(["choose", "yazi"], others.io)).toBe(1);
		expect(await main(["install"], others.io)).toBe(1);
		expect(others.err).toEqual(["open needs a chooser, a board or the tower: yazi or lazygit or tickets or tickets-tab or tower", "yazi is not on PATH", "Press any key to close.", "(a key)", "install needs <herdr home>"]);
	});
});

describe("airport run in an agent's shell", () => {
	const REFUSAL = (command: string): string => `${command} is refused in an agent's shell: use the flight tool`;

	test("new, start, assign, send and close are refused when OMPCODE is not empty, before their arguments or stdin are checked: nothing is delivered, started, ended or written", async () => {
		const s = await inController(FLIGHT_STDIN, { OMPCODE: "1" });
		placed(s.f);
		fileReady(s.f, 1);
		s.io.stdin = async () => {
			throw new Error("stdin was read");
		};
		const stored = fs.readFileSync(paths(s.f.state, "sp1").store, "utf8");
		s.f.world.calls.length = 0;
		const argvs = [["new"], ["start", "a"], ["assign", "a", "1"], ["send", "a", "hi"], ["close", "a"], ["assign"], ["send"]];
		for (const argv of argvs) expect(await main(argv, s.io)).toBe(1);
		expect(s.err).toEqual(argvs.map(([command]) => REFUSAL(command)));
		expect(s.out).toEqual([]);
		expect(s.f.world.calls).toEqual([]);
		expect(fs.readFileSync(paths(s.f.state, "sp1").store, "utf8")).toBe(stored);
		const t = ticketsOf(s.f);
		try {
			expect(t.get(1).log.map(entry => entry.kind)).toEqual(["filed", "promoted"]);
		} finally {
			t.dispose();
		}
	});

	test("a flight's send to the controller is refused too, and stores no message", async () => {
		const s = await inController("", { OMPCODE: "1", AIRPORT_FLIGHT: "a", AIRPORT_SPACE: "sp1" });
		placed(s.f);
		expect(await main(["send", "controller", "hello"], s.io)).toBe(1);
		expect(s.err).toEqual([REFUSAL("send")]);
		const t = ticketsOf(s.f);
		try {
			expect(t.news("sp1", []).messages).toEqual([]);
		} finally {
			t.dispose();
		}
	});

	test("status still works in an agent's shell, and with OMPCODE empty the commands run as before", async () => {
		const s = await inController("", { OMPCODE: "1" });
		placed(s.f);
		expect(await main(["status"], s.io)).toBe(0);
		expect(s.out[0]).toStartWith("Tower alpha: 1 flight");
		const plain = await inController("", { AIRPORT_ROLE: "controller", OMPCODE: "" });
		placed(plain.f);
		expect(await main(["send", "a", "hi"], plain.io)).toBe(0);
		expect(deliveryRows(plain.f).map(row => row.text)).toEqual(["hi"]);
	});
});
