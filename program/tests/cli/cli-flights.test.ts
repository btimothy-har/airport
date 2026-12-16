import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { type Act, type Who } from "../../../core/store/plans.ts";
import { sessionName } from "../../../core/store/tickets/names.ts";
import { main } from "../../cli/cli.ts";
import { BIRDS, type Flight, paths } from "../../../core/store/store.ts";
import { assignText } from "../../../core/format/text.ts";
import { addFlight, deliveryRows, type Fixture, gitSandbox, register, sessionOf, ticketsOf, COPY_LINE, COPY_GONE } from "../../../testing/world.ts";
import { NEW_USAGE, FLIGHT_STDIN, inController, placed, fileReady, storedFlights } from "../../../testing/cli.ts";

gitSandbox();

describe("airport new", () => {
	test("stdin that is not JSON of the flight's shape fails with what it needs, runs nothing and changes nothing", async () => {
		const bad = [
			"",
			"not json",
			"[]",
			"null",
			'{"id":"a","title":"Checkout flow"}',
			'{"id":"a","charter":"Build it"}',
			'{"id":null,"title":"Checkout flow","charter":"Build it"}',
			'{"id":"a","title":"Checkout flow","charter":"Build it","repo":3}',
			'{"id":7,"title":"Checkout flow","charter":"Build it"}',
			'{"id":"a","title":"Checkout flow","charter":["Build it"]}',
			'{"id":"a","title":5,"charter":"Build it"}',
			'{"id":"a","title":["Checkout flow"],"charter":"Build it"}',
			'{"id":"a","title":null,"charter":"Build it"}',
			'{"id":["a"],"title":"Checkout flow","charter":"Build it"}',
			'{"id":"a","title":"Checkout flow","charter":null}',
			'{"id":"a","title":"Checkout flow","charter":"Build it","repo":null}',
			'{"id":"a","title":"Checkout flow","charter":"Build it","repo":["x"]}',
			'{"id":"a","title":"Checkout flow","charter":"Build it","effort":3}',
			'{"id":"a","title":"Checkout flow","charter":"Build it","effort":null}',
			'{"id":"a","title":"Checkout flow","charter":"Build it","effort":["hi"]}',
			'"a"',
			"7",
		];
		for (const stdin of bad) {
			const s = await inController(stdin);
			const stored = fs.readFileSync(paths(s.f.state, "sp1").store, "utf8");
			expect(await main(["new"], s.io)).toBe(1);
			expect(s.err).toEqual([NEW_USAGE]);
			expect(s.out).toEqual([]);
			expect(s.f.world.calls).toEqual([]);
			expect(fs.readFileSync(paths(s.f.state, "sp1").store, "utf8")).toBe(stored);
		}
	});

	test("valid stdin reaches the operation: a flight is launched with its id and charter, stored, and reported", async () => {
		const s = await inController(FLIGHT_STDIN);
		expect(await main(["new"], s.io)).toBe(0);
		expect(s.err).toEqual([]);
		const [started] = s.f.world.runs();
		expect(s.f.world.runs()).toHaveLength(1);
		expect(started.argv[5]).toBe("a");
		expect(started.argv[4]).toContain("Build the checkout.");
		const flights = storedFlights(s.f) ?? [];
		expect(flights).toMatchObject([{ id: "a", title: "Checkout flow", charter: "Build the checkout.", repo: { key: path.join(s.f.repo, ".git"), label: "alpha", main: s.f.repo } }]);
		expect(s.out).toEqual([`started a · Checkout flow as ${flights[0].terminal}`]);
	});

	test("stdin of the right shape reaches the operation whatever the strings hold: an empty id, title or charter gets the operation's refusal", async () => {
		const cases: [string, string][] = [
			['{"id":"","title":"Checkout flow","charter":"Build it"}', 'flight id "" must match ^[a-z][a-z0-9-]{0,23}$'],
			['{"id":"a","title":"","charter":"Build it"}', "flight a: title must be one line of 1-80 characters"],
			['{"id":"a","title":"Checkout flow","charter":""}', "flight a: charter must be 1-8000 characters"],
		];
		for (const [stdin, message] of cases) {
			const s = await inController(stdin);
			const stored = fs.readFileSync(paths(s.f.state, "sp1").store, "utf8");
			expect(await main(["new"], s.io)).toBe(1);
			expect(s.err).toEqual([message]);
			expect(s.f.world.runs()).toEqual([]);
			expect(fs.readFileSync(paths(s.f.state, "sp1").store, "utf8")).toBe(stored);
		}
	});

	test("a key the shape does not name is ignored", async () => {
		const s = await inController('{"id":"a","title":"Checkout flow","charter":"Build it","priority":1,"labels":["x"]}');
		expect(await main(["new"], s.io)).toBe(0);
		expect(s.err).toEqual([]);
		expect(s.f.world.runs()).toHaveLength(1);
		expect(s.out).toEqual([`started a · Checkout flow as ${storedFlights(s.f)?.[0].terminal}`]);
	});

	test("the repo of the stdin reaches the operation: a folder with neither git nor an entry gets no flight, and the refusal says it is plain omp", async () => {
		const s = await inController();
		s.io.stdin = async () => JSON.stringify({ id: "a", title: "Checkout flow", charter: "Build it", repo: s.f.plain });
		expect(await main(["new"], s.io)).toBe(1);
		expect(s.err).toEqual([expect.stringContaining(`flight a: ${s.f.plain} is plain omp, not an airport`)]);
		expect(s.f.world.runs()).toEqual([]);
		expect(storedFlights(s.f)).toEqual([]);
	});

	test("stdin without an id reaches the operation, which gives the flight a callsign and answers it", async () => {
		const s = await inController(JSON.stringify({ title: "Checkout flow", charter: "Build it" }));
		s.io.random = () => 0.999999;
		expect(await main(["new"], s.io)).toBe(0);
		expect(s.err).toEqual([]);
		const [made] = storedFlights(s.f) ?? [];
		expect(made.id).toBe(`${BIRDS.at(-1)}-99`);
		expect(s.out).toEqual([`started ${made.id} · Checkout flow as ${made.terminal}`]);
	});

	test("the effort of the stdin reaches the operation: a word of lo, med or hi is stored, any other string gets the operation's refusal", async () => {
		const s = await inController(JSON.stringify({ id: "a", title: "Checkout flow", charter: "Build it", effort: "hi" }));
		expect(await main(["new"], s.io)).toBe(0);
		expect(s.err).toEqual([]);
		expect(storedFlights(s.f)).toMatchObject([{ id: "a", effort: "hi" }]);
		const refused = await inController(JSON.stringify({ id: "a", title: "Checkout flow", charter: "Build it", effort: "high" }));
		expect(await main(["new"], refused.io)).toBe(1);
		expect(refused.err).toEqual(["flight a: effort must be lo, med or hi"]);
		expect(refused.f.world.runs()).toEqual([]);
		expect(storedFlights(refused.f)).toEqual([]);
	});

	test("an empty repo counts as not given: the flight starts in the tower's own repository", async () => {
		const s = await inController(JSON.stringify({ id: "a", title: "Checkout flow", charter: "Build it", repo: "" }));
		expect(await main(["new"], s.io)).toBe(0);
		expect(s.err).toEqual([]);
		expect(storedFlights(s.f)).toMatchObject([{ id: "a", repo: { main: s.f.repo } }]);
	});

	test("the flight is launched in the shell SHELL names when it is set and not empty, and in /bin/zsh otherwise", async () => {
		for (const [env, shell] of [[{}, "/bin/zsh"], [{ SHELL: "" }, "/bin/zsh"], [{ SHELL: "/usr/bin/fish" }, "/usr/bin/fish"], [{ SHELL: " " }, " "]] as const) {
			const s = await inController(FLIGHT_STDIN, env);
			expect(await main(["new"], s.io)).toBe(0);
			expect(s.f.world.runs().map(run => run.argv[0])).toEqual([shell]);
		}
	});
});

describe("airport assign", () => {
	test("the ticket is the second argument, a whole number with or without a leading #, and reaches the operation", async () => {
		for (const word of ["3", "#3"]) {
			const s = await inController("", { AIRPORT_ROLE: "controller" });
			const a = placed(s.f);
			fileReady(s.f, 3);
			expect(await main(["assign", "a", word], s.io)).toBe(0);
			expect(s.out).toEqual(["assigned #3 to a"]);
			expect(s.err).toEqual([]);
			expect(deliveryRows(s.f).map(row => [row.session, row.sender, row.text, row.state])).toEqual([[`sp1/a@${a.terminal}`, "controller", assignText(3, false), "delivered"]]);
			const t = ticketsOf(s.f);
			try {
				expect([t.get(1).state, t.get(2).state, t.get(3).state, t.get(3).holder]).toEqual(["ready", "ready", "ready", null]);
				expect(t.get(3).log.at(-1)).toMatchObject({ kind: "given", author: `sp1/a@${a.terminal}`, text: "" });
			} finally {
				t.dispose();
			}
		}
	});

	test("anything but a flight id and a whole ticket number above 0 fails with what it needs and runs nothing", async () => {
		for (const rest of [[], ["a"], ["a", "x"], ["a", "0"], ["a", "#0"], ["a", "1.5"], ["a", "-1"], ["a", "3x"], ["a", "#"], ["a", "##3"], ["a", ""], ["3", "a"], ["", "3"]]) {
			const s = await inController("", { AIRPORT_ROLE: "controller" });
			placed(s.f);
			fileReady(s.f, 3);
			s.f.world.calls.length = 0;
			expect(await main(["assign", ...rest], s.io)).toBe(1);
			expect(s.err).toEqual(["assign needs flight, ticket"]);
			expect(s.out).toEqual([]);
			expect(s.f.world.calls).toEqual([]);
		}
	});

	test("the ticket is read as digits only, and leading zeros do not matter", async () => {
		for (const word of ["03", "#003"]) {
			const s = await inController("", { AIRPORT_ROLE: "controller" });
			placed(s.f);
			fileReady(s.f, 3);
			expect(await main(["assign", "a", word], s.io)).toBe(0);
			expect(s.out).toEqual(["assigned #3 to a"]);
		}
		for (const word of [" 3", "3 ", "+3", "-3", "1e3", "0x10", "0b11", "3.0", "٣"]) {
			const s = await inController("", { AIRPORT_ROLE: "controller" });
			placed(s.f);
			fileReady(s.f, 3);
			s.f.world.calls.length = 0;
			expect(await main(["assign", "a", word], s.io)).toBe(1);
			expect(s.err).toEqual(["assign needs flight, ticket"]);
			expect(s.f.world.calls).toEqual([]);
		}
	});

	test("a ticket with a line break after or before its digits is refused", async () => {
		for (const word of ["3\n", "#3\n", "3\r", "3\r\n", "\n3", "3\u2028"]) {
			const s = await inController("", { AIRPORT_ROLE: "controller" });
			placed(s.f);
			fileReady(s.f, 3);
			s.f.world.calls.length = 0;
			expect(await main(["assign", "a", word], s.io)).toBe(1);
			expect(s.err).toEqual(["assign needs flight, ticket"]);
			expect(s.f.world.calls).toEqual([]);
		}
	});

	test("a ticket above 2^53 - 1 is refused, and 2^53 - 1 itself reaches the operation", async () => {
		for (const word of ["9007199254740992", "9007199254740993", "#9007199254740993", "99999999999999999999"]) {
			const s = await inController("", { AIRPORT_ROLE: "controller" });
			placed(s.f);
			s.f.world.calls.length = 0;
			expect(await main(["assign", "a", word], s.io)).toBe(1);
			expect(s.err).toEqual(["assign needs flight, ticket"]);
			expect(s.f.world.calls).toEqual([]);
		}
		const s = await inController("", { AIRPORT_ROLE: "controller" });
		placed(s.f);
		expect(await main(["assign", "a", "9007199254740991"], s.io)).toBe(1);
		expect(s.err).toEqual(["no ticket #9007199254740991"]);
	});

	test("the flight id is whatever the first argument says: a flight the tower has not gets the operation's refusal, not the usage", async () => {
		for (const id of ["z", "Z", "no way"]) {
			const s = await inController("", { AIRPORT_ROLE: "controller" });
			placed(s.f);
			fileReady(s.f, 1);
			expect(await main(["assign", id, "1"], s.io)).toBe(1);
			expect(s.err).toEqual([`no flight ${id}`]);
			expect(s.out).toEqual([]);
			expect(deliveryRows(s.f)).toEqual([]);
		}
	});

	test("the flight id of assign is the first argument as it is given, also when it starts with --", async () => {
		const s = await inController("", { AIRPORT_ROLE: "controller" });
		placed(s.f);
		fileReady(s.f, 1);
		expect(await main(["assign", "--a", "1"], s.io)).toBe(1);
		expect(s.err).toEqual(["no flight --a"]);
		expect(s.out).toEqual([]);
		expect(deliveryRows(s.f)).toEqual([]);
	});

	test("the words after the ticket are the text: delivered after a blank line and recorded with the assignment", async () => {
		const s = await inController("", { AIRPORT_ROLE: "controller" });
		const a = placed(s.f);
		fileReady(s.f, 3);
		expect(await main(["assign", "a", "3", "Start with", "the parser", "first"], s.io)).toBe(0);
		expect(s.out).toEqual(["assigned #3 to a"]);
		expect(deliveryRows(s.f).map(row => [row.session, row.text])).toEqual([
			[`sp1/a@${a.terminal}`, "Ticket #3 has been assigned to you. Read it with `ticket read`, and claim it with `ticket claim` when you start work.\n\nStart with the parser first"],
		]);
		const t = ticketsOf(s.f);
		try {
			expect(t.get(3).log.at(-1)).toMatchObject({ kind: "given", text: "Start with the parser first" });
		} finally {
			t.dispose();
		}
	});

	test("a text of over 2000 characters exits 1 with what assign needs, and nothing is delivered or recorded", async () => {
		const s = await inController("", { AIRPORT_ROLE: "controller" });
		placed(s.f);
		fileReady(s.f, 3);
		s.f.world.calls.length = 0;
		expect(await main(["assign", "a", "3", "x".repeat(2001)], s.io)).toBe(1);
		expect(s.err).toEqual(["assign needs a text of at most 2000 characters, with no control character or line separator but newline and tab"]);
		expect(s.out).toEqual([]);
		expect([s.f.world.ran("hc", "ls"), deliveryRows(s.f)]).toEqual([[], []]);
	});

	test("a ticket another flight claims while the flight takes the message exits 1 and records nothing", async () => {
		const s = await inController("", { AIRPORT_ROLE: "controller" });
		const a = placed(s.f);
		const b = addFlight(s.f, "b");
		fileReady(s.f, 1);
		const t = ticketsOf(s.f);
		try {
			const holder = `sp1/b@${b.terminal}`;
			sessionOf(s.f, a).onSettle = () => {
				t.claim(1, holder, s.f.clock.now);
			};
			expect(await main(["assign", "a", "1"], s.io)).toBe(1);
			expect(s.err).toEqual([`told a of #1, but ${holder} holds it now: nothing was recorded; tell a's pilot with \`flight send\` that #1 is not its ticket`]);
			expect(s.out).toEqual([]);
			expect(t.get(1).log.map(entry => entry.kind)).toEqual(["filed", "promoted", "claimed"]);
		} finally {
			t.dispose();
		}
	});

	test("a refusal prints its message and exits 1, and nothing is delivered or changed", async () => {
		const s = await inController("", { AIRPORT_ROLE: "controller" });
		const a = placed(s.f);
		// b holds the ticket from a session the tower lists; it reported no worktree, so a shares none with it.
		const b = addFlight(s.f, "b");
		fileReady(s.f, 1);
		const t = ticketsOf(s.f);
		try {
			const holder = `sp1/b@${b.terminal}`;
			t.claim(1, holder, s.f.clock.now);
			const held = t.get(1);
			s.f.world.calls.length = 0;
			expect(await main(["assign", "a", "99"], s.io)).toBe(1);
			expect(await main(["assign", "a", "#1"], s.io)).toBe(1);
			expect(s.err).toEqual(["no ticket #99", `ticket #1 is held by ${holder}: ask its pilot to let it go`]);
			expect(s.out).toEqual([]);
			expect(deliveryRows(s.f)).toEqual([]);
			expect(t.get(1)).toEqual(held);
			expect(storedFlights(s.f)).toEqual([a, b]);
		} finally {
			t.dispose();
		}
	});

	test("a caller that is not the controller's session (no role, an empty one, another value) gets the refusal and exit 1 from send and assign, and nothing is delivered or recorded", async () => {
		for (const role of [undefined, "", "flight", "Controller"]) {
			const s = await inController("", { AIRPORT_ROLE: role });
			placed(s.f);
			fileReady(s.f, 1);
			s.f.world.calls.length = 0;
			expect(await main(["send", "a", "hi"], s.io)).toBe(1);
			expect(await main(["assign", "a", "1"], s.io)).toBe(1);
			expect(s.err).toEqual(["send runs in a controller's or a flight's session: use the flight tool", "assign runs in a controller's session: use the flight tool"]);
			expect(s.out).toEqual([]);
			expect(s.f.world.ran("hc", "send")).toEqual([]);
			expect(deliveryRows(s.f)).toEqual([]);
		}
	});

	test("a caller that is not the controller's session is refused before its arguments and its stdin are read: a role-less `send a` reads no stdin, `assign` with no arguments gets the refusal and not the usage, and a flight's assign keeps the flights' refusal", async () => {
		const SEND = "send runs in a controller's or a flight's session: use the flight tool";
		const ASSIGN = "assign runs in a controller's session: use the flight tool";
		for (const role of [undefined, "", "flight", "Controller"]) {
			const s = await inController("", { AIRPORT_ROLE: role });
			placed(s.f);
			let reads = 0;
			s.io.stdin = async () => {
				reads += 1;
				return "from stdin";
			};
			expect(await main(["send", "a"], s.io)).toBe(1);
			expect(await main(["assign"], s.io)).toBe(1);
			expect(s.err).toEqual([SEND, ASSIGN]);
			expect(s.out).toEqual([]);
			expect(reads).toBe(0);
			expect(deliveryRows(s.f)).toEqual([]);
		}
		const s = await inController("", { AIRPORT_ROLE: "flight", AIRPORT_FLIGHT: "a" });
		placed(s.f);
		expect(await main(["assign"], s.io)).toBe(1);
		expect(s.err).toEqual(["flights do not change the tower"]);
	});
});

const OMP = "0198a1b2c3d4";

/** Flight `a`, placed, runs omp session OMP whose plan is held at its first hold: step parse failed two checks. */
const holdPlan = (f: Fixture, a: Flight): void => {
	const t = ticketsOf(f);
	try {
		t.identify(sessionName("sp1", a.id, a.terminal), a.terminal, OMP);
		const fail = (n: number): Act => ({ do: "verdict", id: "parse", n, verdict: "fail", explanation: "gaps", findings: [], corrections: [], checker: "c" });
		const input = { objectives: ["Ship"], tickets: [], base: "main", steps: [{ id: "parse", kind: "build" as const, goal: "Parse", criteria: ["it parses"] }, { id: "review", kind: "review" as const, goal: "Review", criteria: ["no P1"] }] };
		t.plans.file(OMP, input, f.ctx.now());
		const flown: [Act, Who][] = [[{ do: "start", id: "parse" }, "pilot"], [{ do: "end", id: "parse", result: "built", commits: ["abc"] }, "pilot"], [fail(1), "checker"], [{ do: "end", id: "parse", result: "again", commits: ["abc"] }, "pilot"], [fail(2), "checker"]];
		for (const [what, by] of flown) t.plans.act(OMP, what, by, f.ctx.now());
	} finally {
		t.dispose();
	}
};

describe("airport flightplan", () => {
	const PLAN_USAGE = "flightplan needs show <flight> | continue <flight> <holds> <words...> | approve <flight> <holds> [words...] | refuse <flight> <holds> <reason...>";

	test("show, and an answer's hold count and words, reach the operation: the store's refusal of a stale count comes back as the answer, and a continue lands with its words joined", async () => {
		const s = await inController("", { AIRPORT_ROLE: "controller" });
		holdPlan(s.f, placed(s.f));
		expect(await main(["flightplan", "show", "a"], s.io)).toBe(0);
		expect(s.out.join("\n")).toContain("hold 1: step parse failed 2 checks; continued 0 times");
		expect(await main(["flightplan", "continue", "a", "2", "go"], s.io)).toBe(1);
		expect(s.err).toEqual(["the hold changed: this answer is for hold 2, the plan is now on hold 1; read its status and answer again"]);
		expect(await main(["flightplan", "continue", "a", "1", "cover", "the", "tabs"], s.io)).toBe(0);
		const t = ticketsOf(s.f);
		try {
			expect(t.plans.current(OMP)?.log.at(-1)).toMatchObject({ what: "continued", step: "parse", text: "cover the tabs" });
		} finally {
			t.dispose();
		}
	});

	test("anything but an op, a flight, a hold count from 1 and the words that op needs fails with the usage and runs nothing", async () => {
		const s = await inController("", { AIRPORT_ROLE: "controller" });
		placed(s.f);
		s.f.world.calls.length = 0;
		const bad = [[], ["show"], ["show", "a", "1"], ["continue", "a"], ["continue", "a", "1"], ["continue", "a", "0", "go"], ["continue", "a", "x", "go"], ["continue", "a", "1.5", "go"], ["approve", "a"], ["approve", "a", "0"], ["refuse", "a", "1"], ["lift", "a", "1", "go"]];
		for (const rest of bad) expect(await main(["flightplan", ...rest], s.io)).toBe(1);
		expect(s.err).toEqual(bad.map(() => PLAN_USAGE));
		expect(s.f.world.calls).toEqual([]);
	});

	test("a caller that is not the controller's session, or is in an agent's shell, is refused before its arguments are read", async () => {
		for (const [env, refusal] of [
			[{ AIRPORT_ROLE: undefined }, "flightplan runs in a controller's session: use the flightplan tool"],
			[{ AIRPORT_ROLE: "flight" }, "flightplan runs in a controller's session: use the flightplan tool"],
			[{ AIRPORT_ROLE: "flight", AIRPORT_FLIGHT: "a" }, "flights do not change the tower"],
			[{ AIRPORT_ROLE: "controller", OMPCODE: "1" }, "flightplan is refused in an agent's shell: use the flightplan tool"],
		] as const) {
			const s = await inController("", env);
			placed(s.f);
			expect(await main(["flightplan"], s.io)).toBe(1);
			expect(s.err).toEqual([refusal]);
		}
	});
});

describe("airport status", () => {
	test("status prints the tower's text and exits 0, also with no flights", async () => {
		const s = await inController();
		expect(await main(["status"], s.io)).toBe(0);
		expect(s.out).toEqual(["Tower alpha: no flights, airport none (no version file)\n\nQueue of alpha\nready: none\nnew: none\ndone: none"]);
		expect(s.err).toEqual([]);
		expect(s.f.world.calls).toEqual([["hc", "get", s.io.env.HC_TERMINAL_ID as string, "--json"], ["hc", "ls", "--all", "--json"]]);
	});

	test("status prints a flight's block and the queue as text, with no ticket title", async () => {
		const s = await inController();
		const a = placed(s.f, "a", { title: "Checkout flow" });
		fileReady(s.f, 2);
		const t = ticketsOf(s.f);
		try {
			t.claim(1, `sp1/a@${a.terminal}`, s.f.clock.now);
		} finally {
			t.dispose();
		}
		expect(await main(["status"], s.io)).toBe(0);
		expect(s.out).toEqual([
			`Tower alpha: 1 flight, airport none (no version file)\n- a [live] Checkout flow\n  repo alpha, terminal ${a.terminal} (working), worktree ${s.f.linked}\n${COPY_LINE}\n  holds: #1 claimed\n\nQueue of alpha\nready: #2\nnew: none\ndone: none`,
		]);
		expect(s.out[0]).not.toContain("Fix it");
	});

	test("status --json prints one line of JSON and nothing else", async () => {
		const s = await inController();
		const a = placed(s.f, "a", { title: "Checkout flow" });
		expect(await main(["status", "--json"], s.io)).toBe(0);
		expect(s.out).toHaveLength(1);
		expect(s.out[0]).not.toContain("\n");
		expect(JSON.parse(s.out[0])).toEqual({
			space: "sp1",
			label: "alpha",
			repos: [{ key: path.join(s.f.repo, ".git"), label: "alpha" }],
			flights: [{ id: "a", title: "Checkout flow", repo: path.join(s.f.repo, ".git"), terminal: a.terminal, session: "live", activity: "working", worktree: s.f.linked }],
		});
		expect(s.err).toEqual([]);
	});

	test("status --json --with-text adds, as `text`, what status prints, to the same JSON; --json alone carries no text", async () => {
		const s = await inController();
		const a = placed(s.f, "a", { title: "Checkout flow" });
		expect(await main(["status"], s.io)).toBe(0);
		expect(await main(["status", "--json"], s.io)).toBe(0);
		expect(await main(["status", "--json", "--with-text"], s.io)).toBe(0);
		const [text, plain, both] = s.out;
		expect(JSON.parse(plain).text).toBeUndefined();
		expect(JSON.parse(both)).toEqual({ ...JSON.parse(plain), text });
		expect(text).toContain(`- a [live] Checkout flow\n  repo alpha, terminal ${a.terminal}`);
	});

	test("status prints JSON when --json is anywhere among its arguments", async () => {
		for (const argv of [["status", "x", "--json"], ["status", "--json", "x"], ["status", "x", "--json", "y"]]) {
			const s = await inController();
			const a = placed(s.f);
			expect(await main(argv, s.io)).toBe(0);
			expect(s.out).toHaveLength(1);
			expect(JSON.parse(s.out[0]).flights.map((each: { id: string }) => each.id)).toEqual([a.id]);
		}
	});

	test("status prints JSON only for --json spelled exactly", async () => {
		for (const arg of ["--JSON", "--Json", "--jsonx", "--json=1", "-json", "json", "-j", " --json"]) {
			const s = await inController();
			placed(s.f);
			expect(await main(["status", arg], s.io)).toBe(0);
			expect(s.out).toHaveLength(1);
			expect(s.out[0]).toStartWith("Tower alpha: 1 flight, airport none (no version file)\n- a [live]");
		}
	});
});

describe("airport start, send and close", () => {
	test("start and close need an id, which is the first argument that does not start with --", async () => {
		for (const argv of [["start"], ["start", "--abandon"], ["close"], ["close", "--abandon"]]) {
			const s = await inController();
			placed(s.f);
			s.f.world.calls.length = 0;
			expect(await main(argv, s.io)).toBe(1);
			expect(s.err).toEqual([`${argv[0]} needs flight`]);
			expect(s.f.world.calls).toEqual([]);
		}
		const s = await inController();
		const a = placed(s.f);
		expect(await main(["start", "--abandon", "a"], s.io)).toBe(1);
		expect(s.err).toEqual([`flight a is already running as ${a.terminal}`]);
		expect(storedFlights(s.f)).toEqual([a]);
		for (const argv of [["close", "a", "--abandon"], ["close", "--abandon", "a"]]) {
			const c = await inController();
			const b = addFlight(c.f, "a");
			expect(await main(argv, c.io)).toBe(0);
			expect(c.out).toEqual([`closed a\n${COPY_GONE}`]);
			expect(c.f.world.ran("hc", "kill")).toEqual([["hc", "kill", "--json", b.terminal]]);
			expect(storedFlights(c.f)).toEqual([]);
		}
	});

	test("start and close take as id the first argument that does not start with --, so one that starts with a single - is an id", async () => {
		for (const command of ["start", "close"]) {
			const s = await inController();
			const a = addFlight(s.f, "a");
			expect(await main([command, "-x", "a"], s.io)).toBe(1);
			expect(s.err).toEqual(["no flight -x"]);
			expect(s.f.world.ran("hc", "kill")).toEqual([]);
			expect(storedFlights(s.f)).toEqual([a]);
		}
	});

	test("start and close take an empty first argument as the id, which is missing", async () => {
		for (const command of ["start", "close"]) {
			const s = await inController();
			const a = addFlight(s.f, "a");
			s.f.world.calls.length = 0;
			expect(await main([command, "", "a"], s.io)).toBe(1);
			expect(s.err).toEqual([`${command} needs flight`]);
			expect(s.f.world.calls).toEqual([]);
			expect(storedFlights(s.f)).toEqual([a]);
		}
	});

	test("start and close take the first argument that does not start with -- and ignore the rest", async () => {
		const s = await inController();
		const a = addFlight(s.f, "a");
		const b = addFlight(s.f, "b");
		expect(await main(["start", "--flag", "a", "b"], s.io)).toBe(1);
		expect(s.err).toEqual([`flight a is already running as ${a.terminal}`]);
		expect(await main(["close", "--flag", "a", "b", "--other"], s.io)).toBe(0);
		expect(s.out).toEqual([`closed a\n${COPY_GONE}`]);
		expect(s.f.world.ran("hc", "kill")).toEqual([["hc", "kill", "--json", a.terminal]]);
		expect(storedFlights(s.f)).toEqual([b]);
	});

	test("send joins its arguments with a space as the text, and takes the text from trimmed stdin when there are none", async () => {
		for (const [argv, stdin, text] of [[["send", "a", "hello", "world"], "ignored", "hello world"], [["send", "a", "hello"], "ignored", "hello"], [["send", "a"], "\n  from stdin \n", "from stdin"]] as const) {
			const s = await inController(stdin, { AIRPORT_ROLE: "controller" });
			const a = addFlight(s.f, "a");
			register(s.f, a);
			expect(await main([...argv], s.io)).toBe(0);
			expect(s.out).toEqual(["sent to a"]);
			expect(deliveryRows(s.f).map(row => [row.session, row.sender, row.text, row.state])).toEqual([[`sp1/a@${a.terminal}`, "controller", text, "delivered"]]);
			expect(storedFlights(s.f)).toEqual([a]);
		}
	});

	test("send with no text and an empty stdin fails with what it needs", async () => {
		const s = await inController(" \n", { AIRPORT_ROLE: "controller" });
		addFlight(s.f, "a");
		s.f.world.calls.length = 0;
		expect(await main(["send", "a"], s.io)).toBe(1);
		expect(s.err).toEqual(["send needs flight, text"]);
		expect(s.f.world.calls).toEqual([]);
	});

	test("send with an empty argument as its text does not read stdin and fails with what it needs", async () => {
		const s = await inController("from stdin", { AIRPORT_ROLE: "controller" });
		addFlight(s.f, "a");
		s.f.world.calls.length = 0;
		expect(await main(["send", "a", ""], s.io)).toBe(1);
		expect(s.err).toEqual(["send needs flight, text"]);
		expect(s.f.world.calls).toEqual([]);
	});

	test("stdin is read by no command that has its arguments: not by send with an argument after the id, an empty one included, nor by assign, status, start or close", async () => {
		const s = await inController("", { AIRPORT_ROLE: "controller" });
		placed(s.f);
		fileReady(s.f, 1);
		let reads = 0;
		s.io.stdin = async () => {
			reads += 1;
			return "from stdin";
		};
		for (const argv of [["send", "a", "hi"], ["send", "a", ""], ["send", "a", "x", "y"], ["assign", "a", "1"], ["status"], ["status", "--json"], ["start", "a"], ["close", "a"]]) await main(argv, s.io);
		expect(reads).toBe(0);
	});

	test("send passes its arguments joined by a space as they are, blanks included", async () => {
		const s = await inController("", { AIRPORT_ROLE: "controller" });
		register(s.f, addFlight(s.f, "a"));
		expect(await main(["send", "a", "  hi  ", "x "], s.io)).toBe(0);
		expect(deliveryRows(s.f).map(row => row.text)).toEqual(["  hi   x "]);
	});

	test("the flight id of send is the first argument as it is given, also when it starts with --", async () => {
		const s = await inController("", { AIRPORT_ROLE: "controller" });
		addFlight(s.f, "a");
		expect(await main(["send", "--a", "hi"], s.io)).toBe(1);
		expect(s.err).toEqual(["no flight --a"]);
		expect(s.out).toEqual([]);
		expect(deliveryRows(s.f)).toEqual([]);
	});

	test("a SIGTERM or SIGINT while send waits withdraws the row and exits 1 with the stopped text, and no handler stays behind", async () => {
		for (const signal of ["SIGTERM", "SIGINT"] as const) {
			const s = await inController("", { AIRPORT_ROLE: "controller" });
			const a = placed(s.f);
			sessionOf(s.f, a).draining = false;
			const before = [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")];
			s.f.at(s.f.clock.now + 1000, () => process.emit(signal, signal));
			expect(await main(["send", "a", "hi"], s.io)).toBe(1);
			expect(s.err).toEqual(["the send was stopped: nothing was delivered"]);
			expect(s.out).toEqual([]);
			expect(deliveryRows(s.f).map(row => row.state)).toEqual(["withdrawn"]);
			expect([process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")]).toEqual(before);
		}
	});

	test("a SIGTERM or SIGINT while assign waits withdraws the row, exits 1 with the stopped text, writes no given entry, and no handler stays behind", async () => {
		for (const signal of ["SIGTERM", "SIGINT"] as const) {
			const s = await inController("", { AIRPORT_ROLE: "controller" });
			const a = placed(s.f);
			fileReady(s.f, 1);
			sessionOf(s.f, a).draining = false;
			const before = [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")];
			s.f.at(s.f.clock.now + 1000, () => process.emit(signal, signal));
			expect(await main(["assign", "a", "1"], s.io)).toBe(1);
			expect(s.err).toEqual(["the send was stopped: nothing was delivered"]);
			expect(s.out).toEqual([]);
			expect(deliveryRows(s.f).map(row => row.state)).toEqual(["withdrawn"]);
			const t = ticketsOf(s.f);
			try {
				expect(t.get(1).log.map(entry => entry.kind)).toEqual(["filed", "promoted"]);
			} finally {
				t.dispose();
			}
			expect([process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")]).toEqual(before);
		}
	});

	test("only send, assign and flightplan hold a SIGTERM and SIGINT handler while they run: status holds none, and every command leaves none behind", async () => {
		const s = await inController("", { AIRPORT_ROLE: "controller" });
		const a = placed(s.f);
		fileReady(s.f, 1);
		holdPlan(s.f, a);
		const listeners = (): number[] => [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")];
		const before = listeners();
		const seen: { during?: number[] } = {};
		const duringRun = (): number[] | undefined => seen.during;
		const run = s.io.run;
		s.io.run = (cmd, options) => {
			seen.during ??= listeners();
			return run(cmd, options);
		};
		for (const [argv, held] of [[["status"], 0], [["send", "a", "hi"], 1], [["assign", "a", "1"], 1], [["flightplan", "continue", "a", "1", "go"], 1]] as const) {
			seen.during = undefined;
			expect(await main([...argv], s.io)).toBe(0);
			expect(duringRun()).toEqual(before.map(count => count + held));
			expect(listeners()).toEqual(before);
		}
	});
});
