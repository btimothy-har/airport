import { describe, expect, test } from "bun:test";
import { sessionStateOf } from "../../flights/flight-state.ts";
import { type Fixture, addFlight, flight, register, gitSandbox, COPY_GONE, DEFAULT_COPY } from "../../../testing/world.ts";
import { runOp } from "../../../testing/program-world.ts";
import { copyPath, endedFlight, flightsOf, held, refuses, refusesAfterCopy, tower } from "../../../testing/flight-ops.ts";

gitSandbox();

describe("a flight's session", () => {
	const a = flight("a", { terminal: "t1", launched: 5_000 });
	const listed = (state: string, status: string | null) => new Map([["t1", { state, status }]]);

	test("a live terminal that shows an agent is live, however long ago the flight launched", () => {
		for (const status of ["working", "idle", "blocked", "error"]) {
			expect(sessionStateOf(a, listed("live", status), 5_000)).toBe("live");
			expect(sessionStateOf(a, listed("live", status), 5_000 + 10_000_000)).toBe("live");
		}
	});

	test("a live terminal with no agent is starting until 120 000 ms after the launch", () => {
		expect(sessionStateOf(a, listed("live", null), 5_000)).toBe("starting");
		expect(sessionStateOf(a, listed("live", null), 5_000 + 119_999)).toBe("starting");
	});

	test("a live terminal with no agent is ended 120 000 ms after the launch and later", () => {
		expect(sessionStateOf(a, listed("live", null), 5_000 + 120_000)).toBe("ended");
		expect(sessionStateOf(a, listed("live", null), 5_000 + 120_001)).toBe("ended");
	});

	test("a terminal that is not listed, or listed in another state than live, is ended", () => {
		expect(sessionStateOf(a, new Map(), 5_000)).toBe("ended");
		expect(sessionStateOf(a, new Map([["t2", { state: "live", status: "working" }]]), 5_000)).toBe("ended");
		expect(sessionStateOf(a, listed("finished", null), 5_000)).toBe("ended");
		expect(sessionStateOf(a, listed("finished", "working"), 5_000)).toBe("ended");
		expect(sessionStateOf(a, listed("exited", null), 5_000)).toBe("ended");
	});

	test("a terminal is looked up by its whole address, as it is spelled", () => {
		for (const address of ["t10", "T1"]) {
			expect(sessionStateOf(a, new Map([[address, { state: "live", status: "working" }]]), 5_000)).toBe("ended");
		}
	});

	test("a flight's terminal is not found by a shorter address that begins it", () => {
		expect(sessionStateOf(flight("a", { terminal: "t10", launched: 5_000 }), listed("live", "working"), 5_000)).toBe("ended");
	});

	test("a terminal that shows an empty agent status still shows an agent", () => {
		expect(sessionStateOf(a, listed("live", ""), 5_000 + 10_000_000)).toBe("live");
	});
});

describe("ending a terminal", () => {
	const ending = (f: Fixture): string[][] => f.world.calls.filter(call => call[0] === "hc" && ["kill", "wait", "rm"].includes(call[1]));
	const endCalls = (terminal: string): string[][] => [
		["hc", "kill", "--json", terminal],
		["hc", "wait", terminal, "--timeout", "5", "--json"],
		["hc", "rm", "--json", terminal],
	];

	test("close ends the flight's terminal with hc kill, hc wait and hc rm, in that order", () =>
		tower(async (f) => {
			const a = addFlight(f, "a");
			await runOp("close", { flight: "a" }, f.ctx);
			expect(ending(f)).toEqual(endCalls(a.terminal));
		}));

	test("start ends the old terminal the same way", () =>
		tower(async (f) => {
			const a = endedFlight(f);
			await runOp("start", { flight: "a" }, f.ctx);
			expect(ending(f).filter(call => call.includes(a.terminal))).toEqual(endCalls(a.terminal));
		}));

	const failures: [string, [string, string, string][], string][] = [
		["hc kill", [["kill", "denied", "no"]], "hc kill failed: no"],
		["hc wait", [["wait", "internal", "slow"]], "hc wait failed: slow"],
		["hc rm", [["rm", "denied", "stuck"]], "hc rm failed: stuck"],
		["hc kill and hc rm", [["kill", "denied", "no"], ["rm", "denied", "stuck"]], "hc kill failed: no"],
		["hc wait and hc rm", [["wait", "internal", "slow"], ["rm", "denied", "stuck"]], "hc wait failed: slow"],
	];
	for (const [name, scripted, why] of failures) {
		test(`with ${name} failing, all three calls still run and the first failure is the reason`, () =>
			tower(async (f, t) => {
				const a = addFlight(f, "a");
				for (const [command, kind, message] of scripted) f.world.failHc(command, kind, message);
				await refuses(f, t, "close", { flight: "a" }, `flight a: terminal ${a.terminal} could not be ended (${why}): end it, then close again`);
				expect(ending(f)).toEqual(endCalls(a.terminal));
			}));
	}

	test("start gives the first failure as the reason too, and releases and launches nothing", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			held(f, t, register(f, a, f.repo));
			f.world.failHc("wait", "internal", "slow");
			f.world.failHc("rm", "denied", "stuck");
			await refusesAfterCopy(f, t, "start", { flight: "a" }, `flight a: terminal ${a.terminal} could not be ended (hc wait failed: slow): end it, then start again`);
		}));

	for (const command of ["kill", "wait", "rm"]) {
		test(`a not_found answer from hc ${command} counts as done`, () =>
			tower(async (f) => {
				endedFlight(f);
				f.world.failHc(command, "not_found");
				expect(await runOp("close", { flight: "a" }, f.ctx)).toBe(`closed a\n${COPY_GONE}`);
			}));
	}

	for (const command of ["kill", "wait", "rm"]) {
		test(`a finished answer from hc ${command} is a failure like any other, not a terminal that is done`, () =>
			tower(async (f, t) => {
				const a = addFlight(f, "a");
				f.world.failHc(command, "finished", "it finished");
				await refuses(f, t, "close", { flight: "a" }, `flight a: terminal ${a.terminal} could not be ended (hc ${command} failed: it finished): end it, then close again`);
			}));
	}

	test("an hc wait that times out is not a failure: close and start go on", () =>
		tower(async (f) => {
			const a = endedFlight(f, "a");
			const b = endedFlight(f, "b");
			for (const flight of [a, b]) f.world.waits.set(flight.terminal, { reason: "timeout", ended: false, exit_code: null });
			expect(await runOp("close", { flight: "a" }, f.ctx)).toBe(`closed a\n${COPY_GONE}`);
			expect(await runOp("start", { flight: "b" }, f.ctx)).toBe(`started b again as ${flightsOf(f)[0].terminal} in ${copyPath(f)}\nIts working copy ${DEFAULT_COPY.path} was gone: made ${copyPath(f)}; the branches stay in the repository`);
		}));

	test("a not_found answer from hc kill leaves the steps after it to run and their failure to be the reason", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			f.world.failHc("kill", "not_found");
			f.world.failHc("rm", "denied", "stuck");
			await refuses(f, t, "close", { flight: "a" }, `flight a: terminal ${a.terminal} could not be ended (hc rm failed: stuck): end it, then close again`);
			expect(ending(f)).toEqual(endCalls(a.terminal));
		}));
});
