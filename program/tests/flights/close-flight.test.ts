import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { controllerName } from "../../../core/store/tickets/names.ts";
import { type Tickets } from "../../../core/store/tickets/types.ts";
import { closeGone } from "../../flights/close-flight.ts";
import { openProgramStore } from "../../store.ts";
import { liveTerminals } from "../../../core/host/run.ts";
import { AirportError, type Flight, load, paths } from "../../../core/store/store.ts";
import { type Fixture, addFlight, asController, git, flight, giveTowers, register, runOp, staffed, ticketsOf, gitSandbox } from "../../../testing/world.ts";
import { fails, file, flightLine, flightsOf, held, key, queued, refuses, storeFlights, storeText, tower, trace } from "../../../testing/flight-ops.ts";

gitSandbox();

describe("close", () => {
	test("the terminal is ended, then what its session held released, then the flight removed", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const n = held(f, t, register(f, a, f.linked));
			const seen = trace(f, t, n, ["hc kill"]);
			await runOp("close", { flight: "a" }, f.ctx);
			expect(seen).toEqual([{ step: "hc kill", state: "claimed", flights: ["a"] }]);
			expect(t.get(n).state).toBe("ready");
			expect(f.world.ran("hc", "kill")).toEqual([["hc", "kill", "--json", a.terminal]]);
			expect(flightsOf(f)).toEqual([]);
		}));

	test("what the session held is put back before the flight is removed: a store that cannot be changed by then leaves the ticket ready", () =>
		tower(async (f, t) => {
			const n = held(f, t, register(f, addFlight(f, "a"), f.linked));
			f.world.before = cmd => {
				if (cmd[1] === "rm") fs.writeFileSync(paths(f.state, "sp1").store, "{");
			};
			expect(await fails(f, "close", { flight: "a" })).toBe(`tower store is unreadable: ${paths(f.state, "sp1").store}`);
			expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
		}));

	test("what the session held is released by the controller with the reason that the flight was closed", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const n = held(f, t, register(f, a));
			await runOp("close", { flight: "a" }, f.ctx);
			expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "released", author: "controller:sp1", text: "the flight was closed" });
		}));

	const states: [string, (f: Fixture, a: Flight) => void][] = [
		["working", () => {}],
		["idle", (f, a) => f.world.setState(a.terminal, "live", "idle")],
		["blocked", (f, a) => f.world.setState(a.terminal, "live", "blocked")],
		["starting", (f, a) => f.world.setState(a.terminal, "live", null)],
		["finished", (f, a) => f.world.setState(a.terminal, "finished")],
		["gone", (f, a) => f.world.setState(a.terminal, "gone")],
	];
	for (const [name, arrange] of states) {
		test(`a flight whose session is ${name} is closed all the same, its terminal ended and no terminal list read`, () =>
			tower(async (f, t) => {
				const a = addFlight(f, "a");
				const n = held(f, t, register(f, a));
				arrange(f, a);
				expect(await runOp("close", { flight: "a" }, f.ctx)).toBe(`closed a\nBack in the queue: #${n}\nIts working copy /k/wt was gone already; its branches stay in the repository`);
				expect(t.get(n).state).toBe("ready");
				expect(flightsOf(f)).toEqual([]);
				expect(f.world.ran("hc", "ls")).toEqual([]);
				expect(f.world.ran("hc", "kill")).toEqual([["hc", "kill", "--json", a.terminal]]);
				expect(f.world.ran("hc", "wait")).toEqual([["hc", "wait", a.terminal, "--timeout", "5", "--json"]]);
				expect(f.world.ran("hc", "rm")).toEqual([["hc", "rm", "--json", a.terminal]]);
			}));
	}

	test("a flight closed with a ticket it was assigned and had not claimed names it in a line of its own, and a ticket it claimed since only as back in the queue", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const session = register(f, a);
			const [first, claimed] = [queued(f, t), queued(f, t)];
			for (const n of [first, claimed]) t.give(n, session, false, "", f.clock.now, null);
			t.claim(claimed, session, f.clock.now);
			expect(await runOp("close", { flight: "a" }, f.ctx)).toBe(`closed a\nBack in the queue: #${claimed}\nAssigned to it and not claimed: #${first}: assign them to another flight\nIts working copy /k/wt was gone already; its branches stay in the repository`);
		}));

	test("the output lists the flight closed, then the tickets put back in id order, then the working copy", () =>
		tower(async (f, t) => {
			const session = register(f, addFlight(f, "a"), f.linked);
			const second = file(f, t);
			const first = file(f, t);
			t.ready(key(f), [second, first], "controller:sp1", f.clock.now);
			t.claim(second, session, f.clock.now);
			t.claim(first, session, f.clock.now);
			expect(await runOp("close", { flight: "a" }, f.ctx)).toBe(`closed a\nBack in the queue: #${second}, #${first}\nIts working copy /k/wt was gone already; its branches stay in the repository`);
		}));

	test("a ticket on branch b1 goes back to ready with its branch and a released entry by the controller, and the flight is gone", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const session = register(f, a);
			const n = held(f, t, session);
			t.note(n, session, "working", f.clock.now, "b1");
			expect(await runOp("close", { flight: "a" }, f.ctx)).toBe(`closed a\nBack in the queue: #${n}\nIts working copy /k/wt was gone already; its branches stay in the repository`);
			expect(t.get(n)).toMatchObject({ state: "ready", holder: null, branch: "b1" });
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "released", author: "controller:sp1", text: "the flight was closed; branch b1" });
			expect(flightsOf(f).find(stored => stored.id === "a")).toBeUndefined();
		}));

	test("a terminal that cannot be ended refuses close and changes nothing", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const n = held(f, t, register(f, a, f.linked));
			f.world.failHc("kill", "denied", "no", a.terminal);
			await refuses(f, t, "close", { flight: "a" }, `flight a: terminal ${a.terminal} could not be ended (hc kill failed: no): end it, then close again`);
			expect(t.get(n).state).toBe("claimed");
			expect(flightsOf(f)).toEqual([a]);
			expect(fs.existsSync(f.linked)).toBe(true);
		}));

	test("an unreadable terminal list does not stop close", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const n = held(f, t, register(f, a));
			f.world.failHc("ls", "internal");
			expect(await runOp("close", { flight: "a" }, f.ctx)).toBe(`closed a\nBack in the queue: #${n}\nIts working copy /k/wt was gone already; its branches stay in the repository`);
			expect(flightsOf(f)).toEqual([]);
		}));

	test("the other flights of the store stay, whatever their id, terminal or repository", () =>
		tower(async (f) => {
			const a = addFlight(f, "a");
			const near = addFlight(f, "ab", { terminal: `${a.terminal}0` });
			const far = addFlight(f, "c");
			await runOp("close", { flight: "a" }, f.ctx);
			expect(flightsOf(f)).toEqual([near, far]);
		}));

	test("what the session held is put back, and what an earlier session of the flight, flight ab and another workspace's flight a hold stays", () =>
		tower(async (f, t) => {
			const mine = held(f, t, register(f, addFlight(f, "a")));
			const others = [held(f, t, "sp1/a@t3"), held(f, t, "sp1/ab@t9"), held(f, t, "sp2/a@t300")];
			await runOp("close", { flight: "a" }, f.ctx);
			expect([mine, ...others].map(id => t.get(id).state)).toEqual(["ready", "claimed", "claimed", "claimed"]);
		}));

	test("what the session held is put back with the time of the command", () =>
		tower(async (f, t) => {
			const n = held(f, t, register(f, addFlight(f, "a")));
			f.clock.now += 5_000;
			await runOp("close", { flight: "a" }, f.ctx);
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "released", at: f.clock.now });
		}));

	test("a flight another command stored while the terminal was being ended stays in the store", () =>
		tower(async (f) => {
			addFlight(f, "a");
			let added = false;
			f.world.before = cmd => {
				if (cmd[1] === "kill" && !added) {
					added = true;
					addFlight(f, "b");
				}
			};
			await runOp("close", { flight: "a" }, f.ctx);
			expect(flightsOf(f).map(stored => stored.id)).toEqual(["b"]);
		}));

	test("a flight another command started again while its terminal was being ended stays: close fails and leaves its worktree alone", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const n = held(f, t, register(f, a, f.linked));
			let started = false;
			f.world.before = cmd => {
				if (cmd[1] === "kill" && !started) {
					started = true;
					storeFlights(f, flights => flights.map(other => ({ ...other, terminal: "t900", launched: f.clock.now })));
				}
			};
			expect(await fails(f, "close", { flight: "a" })).toBe("flight a was started or closed by another command");
			expect(flightsOf(f).map(stored => [stored.id, stored.terminal])).toEqual([["a", "t900"]]);
			expect(f.world.ran("git").filter(call => call.includes("remove"))).toEqual([]);
			expect(fs.existsSync(f.linked)).toBe(true);
			// What the session that was ended held is back in the queue all the same.
			expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
		}));

	test("a flight another command closed while its terminal was being ended makes close fail, and no worktree is removed", () =>
		tower(async (f) => {
			register(f, addFlight(f, "a"), f.linked);
			let closed = false;
			f.world.before = cmd => {
				if (cmd[1] === "kill" && !closed) {
					closed = true;
					storeFlights(f, () => []);
				}
			};
			expect(await fails(f, "close", { flight: "a" })).toBe("flight a was started or closed by another command");
			expect(f.world.ran("git").filter(call => call.includes("remove"))).toEqual([]);
			expect(fs.existsSync(f.linked)).toBe(true);
		}));
});

describe("closeGone", () => {
	const SUCCESSOR = "sp9";
	const GONE = "its tower's workspace is gone: flight a was closed; its working copy stays at /k/wt";

	/** The argv a flight's terminal reports: the launch shape, with the tower's space and the state folder in it. */
	const argvOf = (f: Fixture, a: Flight, space = "sp1"): string[] => [
		f.ctx.shell, "-lic", flightLine(), "flight", a.charter, a.id, path.join(f.install, "omp-session", "flight", "flight.yml"), f.state, space, path.join(f.install, "omp-session", "shared", "extension.ts"),
		a.repo.key, a.repo.label, a.repo.main,
	];
	/** Makes the flight's terminal prove to be the flight, as `hc run` made it. */
	const proves = (f: Fixture, a: Flight, space = "sp1"): void => {
		const terminal = f.world.terminal(a.terminal);
		terminal.labels = { flight: a.id };
		terminal.argv = argvOf(f, a, space);
	};

	interface Stranded { f: Fixture; t: Tickets; a: Flight; session: string; claimed: number; done: number; earlier: number }
	/** What `closeGone` reads: flight `a` with its live proven terminal, #1 claimed with branch wt/x, #2 done, #3 claimed by an earlier session of the flight. */
	const stranded = async (body: (s: Stranded) => Promise<void>): Promise<void> => {
		const f = await staffed();
		const t = ticketsOf(f);
		try {
			const a = addFlight(f, "a");
			proves(f, a);
			const session = register(f, a, f.linked);
			const claimed = held(f, t, session);
			t.note(claimed, session, "progress", f.clock.now, "wt/x");
			const done = held(f, t, session);
			t.done([done], session, "finished", {}, f.clock.now);
			const earlier = held(f, t, "sp1/a@t8");
			f.world.calls.length = 0;
			await body({ f, t, a, session, claimed, done, earlier });
		} finally {
			t.dispose();
		}
	};
	/** `closeGone` for flight `a` of sp1, with what a closing reads: the store, then the live terminals; `mid` runs between that and the call. */
	const closeA = async (s: Stranded, { others = new Set<string>(), mid }: { others?: Set<string>; mid?: () => void } = {}): Promise<"closed" | "left"> => {
		const p = paths(s.f.state, "sp1");
		const earlierTower = load(p)!;
		const stored = earlierTower.flights.find(x => x.id === "a")!;
		const live = await liveTerminals(s.f.ctx.run);
		mid?.();
		const store = openProgramStore(s.f.ctx);
		try {
			return await closeGone(s.f.ctx, p, earlierTower, stored, SUCCESSOR, store, live, others);
		} finally {
			store.dispose();
		}
	};
	const failureOf = async (promise: Promise<unknown>): Promise<string> => {
		const error = await promise.then(
			() => new Error("expected closeGone to throw"),
			(thrown: unknown) => thrown,
		);
		expect(error).toBeInstanceOf(AirportError);
		return (error as AirportError).message;
	};
	const endings = (f: Fixture): string[][] => f.world.calls.filter(call => call[0] === "hc" && ["kill", "wait", "rm"].includes(call[1]));
	/** What a closed flight leaves: #1 back in the queue with the entry, the flight out of the store, the terminal not ended. */
	const closedWithoutEnding = (s: Stranded): void => {
		expect(endings(s.f)).toEqual([]);
		expect(s.f.world.terminal(s.a.terminal).state).toBe("live");
		expect(s.t.get(s.claimed)).toMatchObject({ state: "ready", holder: null });
		expect(s.t.get(s.claimed).log.at(-1)).toMatchObject({ kind: "released", author: controllerName(SUCCESSOR), text: `${GONE}; branch wt/x` });
		expect(flightsOf(s.f)).toEqual([]);
	};

	test("a terminal address used again by a flight of another id is not ended, and the flight is closed with its claims released", () =>
		stranded(async s => {
			s.f.world.terminal(s.a.terminal).labels = { flight: "zzz" };
			expect(await closeA(s)).toBe("closed");
			closedWithoutEnding(s);
		}));

	test("a terminal address used again by a flight of another tower is not ended, and the flight is closed with its claims released", () =>
		stranded(async s => {
			s.f.world.terminal(s.a.terminal).argv = argvOf(s.f, s.a, "sp9");
			expect(await closeA(s)).toBe("closed");
			closedWithoutEnding(s);
		}));

	test("a terminal address another store holds is not ended, and the flight is closed with its claims released", () =>
		stranded(async s => {
			expect(await closeA(s, { others: new Set([s.a.terminal]) })).toBe("closed");
			closedWithoutEnding(s);
		}));

	test("a live terminal with no flight label is left: the flight, its claims and the store stay", () =>
		stranded(async s => {
			s.f.world.terminal(s.a.terminal).labels = {};
			const store = storeText(s.f);
			expect(await closeA(s)).toBe("left");
			expect(endings(s.f)).toEqual([]);
			expect(storeText(s.f)).toBe(store);
			expect(s.t.get(s.claimed)).toMatchObject({ state: "claimed", holder: s.session });
			expect(s.t.get(s.earlier)).toMatchObject({ state: "claimed", holder: "sp1/a@t8" });
			expect(s.t.get(s.done)).toMatchObject({ state: "done", holder: s.session });
			expect(s.t.get(s.claimed).log.map(entry => entry.kind)).not.toContain("released");
		}));

	test("it ends a live terminal whose labels and argv prove the flight, with kill, wait and rm of that address only; a terminal that does not prove it is not killed", async () => {
		await stranded(async s => {
			const b = addFlight(s.f, "b");
			proves(s.f, b);
			s.f.world.calls.length = 0;
			expect(await closeA(s)).toBe("closed");
			expect(s.f.world.ran("hc", "get")).toContainEqual(["hc", "get", s.a.terminal, "--json"]);
			expect(endings(s.f)).toEqual([
				["hc", "kill", "--json", s.a.terminal],
				["hc", "wait", s.a.terminal, "--timeout", "5", "--json"],
				["hc", "rm", "--json", s.a.terminal],
			]);
			expect(s.f.world.terminal(b.terminal).state).toBe("live");
			expect(flightsOf(s.f).map(x => x.id)).toEqual(["b"]);
			expect(s.t.get(s.claimed)).toMatchObject({ state: "ready", holder: null });
		});
		const unproven: [string, (s: Stranded) => string[]][] = [
			["no element equal to the tower's space", s => argvOf(s.f, s.a, "sp7")],
			["no element equal to the state folder", s => argvOf(s.f, s.a).map(word => (word === s.f.state ? "/elsewhere" : word))],
		];
		for (const [, argv] of unproven) {
			await stranded(async s => {
				s.f.world.terminal(s.a.terminal).argv = argv(s);
				await closeA(s);
				expect(endings(s.f)).toEqual([]);
				expect(s.f.world.terminal(s.a.terminal).state).toBe("live");
			});
		}
	});

	test("a terminal whose hc get has no argv field, or an argv that is not a list, is still ended: kill, wait and rm of that address, and the flight is closed", async () => {
		for (const argv of [undefined, "not a list"]) {
			await stranded(async s => {
				const terminal = s.f.world.terminal(s.a.terminal) as { argv?: unknown };
				if (argv === undefined) delete terminal.argv;
				else terminal.argv = argv;
				expect(await closeA(s)).toBe("closed");
				expect(endings(s.f)).toEqual([
					["hc", "kill", "--json", s.a.terminal],
					["hc", "wait", s.a.terminal, "--timeout", "5", "--json"],
					["hc", "rm", "--json", s.a.terminal],
				]);
				expect(flightsOf(s.f)).toEqual([]);
				expect(s.t.get(s.claimed)).toMatchObject({ state: "ready", holder: null });
			});
		}
	});

	test("hc get answering not_found counts as a terminal that is gone: the flight is closed with no kill; another hc error is raised and changes nothing", async () => {
		await stranded(async s => {
			s.f.world.failHc("get", "not_found", "no terminal", s.a.terminal);
			expect(await closeA(s)).toBe("closed");
			expect(endings(s.f)).toEqual([]);
			expect(s.t.get(s.claimed)).toMatchObject({ state: "ready", holder: null });
			expect(flightsOf(s.f)).toEqual([]);
		});
		await stranded(async s => {
			s.f.world.failHc("get", "internal", "scripted internal", s.a.terminal);
			expect(await failureOf(closeA(s))).toBe("hc get failed: scripted internal");
			expect(endings(s.f)).toEqual([]);
			expect(s.t.get(s.claimed)).toMatchObject({ state: "claimed", holder: s.session });
			expect(flightsOf(s.f).map(x => x.id)).toEqual(["a"]);
		});
	});

	test("the terminal is ended before the release and the release before the flight leaves the store; a kill that fails leaves the claim and the flight, and the next call finishes", async () => {
		await stranded(async s => {
			const seen: { step: string; state: string; flights: string[] }[] = [];
			s.f.world.before = cmd => {
				if (cmd[0] === "hc" && ["kill", "rm"].includes(cmd[1])) seen.push({ step: cmd[1], state: s.t.get(s.claimed).state, flights: flightsOf(s.f).map(x => x.id) });
			};
			s.f.world.failHc("kill", "denied", "no", s.a.terminal);
			expect(await failureOf(closeA(s))).toBe(`flight a: terminal ${s.a.terminal} could not be ended (hc kill failed: no)`);
			expect(s.t.get(s.claimed)).toMatchObject({ state: "claimed", holder: s.session });
			expect(s.t.get(s.claimed).log.map(entry => entry.kind)).not.toContain("released");
			expect(flightsOf(s.f).map(x => x.id)).toEqual(["a"]);
			s.f.world.hcFail.delete(`kill:${s.a.terminal}`);
			seen.length = 0;
			expect(await closeA(s)).toBe("closed");
			expect(seen).toEqual([{ step: "kill", state: "claimed", flights: ["a"] }, { step: "rm", state: "claimed", flights: ["a"] }]);
			expect(s.t.get(s.claimed)).toMatchObject({ state: "ready", holder: null });
			expect(flightsOf(s.f)).toEqual([]);
		});
		await stranded(async s => {
			const store = storeText(s.f);
			expect(await failureOf(closeA(s, { mid: () => storeFlights(s.f, () => []) }))).toBe("flight a was started or closed by another command");
			expect(storeText(s.f)).not.toBe(store);
			expect(flightsOf(s.f)).toEqual([]);
		});
		await stranded(async s => {
			const other = flight("a", { terminal: "t4242", repo: s.a.repo });
			expect(await failureOf(closeA(s, { mid: () => storeFlights(s.f, () => [other]) }))).toBe("flight a was started or closed by another command");
			expect(flightsOf(s.f)).toEqual([other]);
		});
	});

	test("only the tickets claimed by the closed session are released, by the successor's controller with the exact text, and the branch is named when there is one; nothing else changes", () =>
		stranded(async s => {
			const noBranch = held(s.f, s.t, s.session);
			const flightB = held(s.f, s.t, "sp1/b@t77");
			const doneState = s.t.get(s.done);
			const earlierState = s.t.get(s.earlier);
			const flightBState = s.t.get(flightB);
			const row = s.t.sessionRow(s.session);
			expect(row?.worktree).toBe(s.f.linked);
			expect(await closeA(s)).toBe("closed");
			const author = controllerName(SUCCESSOR);
			expect(s.t.get(s.claimed)).toMatchObject({ state: "ready", holder: null, branch: "wt/x" });
			expect(s.t.get(s.claimed).log.at(-1)).toMatchObject({ kind: "released", author, text: `${GONE}; branch wt/x`, at: s.f.clock.now });
			expect(s.t.get(noBranch)).toMatchObject({ state: "ready", holder: null });
			expect(s.t.get(noBranch).log.at(-1)).toMatchObject({ kind: "released", author, text: GONE, at: s.f.clock.now });
			expect(s.t.get(s.done)).toEqual(doneState);
			expect(s.t.get(s.earlier)).toEqual(earlierState);
			expect(s.t.get(flightB)).toEqual(flightBState);
			expect(s.t.sessionRow(s.session)).toEqual(row);
			expect(fs.existsSync(s.f.linked)).toBe(true);
		}));

	/** A tower `sp9` listed on the repository, made by `giveTowers`, with its controller running `runOp`, and a live flight `n` with a session row and a worktree of its own. */
	const successorWithFlight = async (f: Fixture): Promise<void> => {
		f.world.space(SUCCESSOR, f.repo);
		await giveTowers(f.ctx, false);
		asController(f, SUCCESSOR);
		const worktree = path.join(path.dirname(f.repo), "alpha-n");
		git(f.repo, "worktree", "add", "-q", "-b", "nside", worktree);
		register(f, addFlight(f, "n", {}, SUCCESSOR), worktree, SUCCESSOR);
	};

	test("after the earlier flight is closed, the released ticket and the done ticket are assigned to a live flight of the successor", () =>
		stranded(async s => {
			await successorWithFlight(s.f);
			expect(await closeA(s)).toBe("closed");
			expect(await runOp("assign", { flight: "n", ticket: s.claimed, text: "x" }, s.f.ctx)).toBe(`assigned #${s.claimed} to n`);
			expect(await runOp("assign", { flight: "n", ticket: s.done, text: "x" }, s.f.ctx)).toBe(`assigned #${s.done} to n`);
		}));

	test("a done ticket whose holder's terminal is live stays refused as a flight of another tower; once that terminal is ended it is assigned, and so is the released ticket", () =>
		stranded(async s => {
			await successorWithFlight(s.f);
			const by = `sp1/a@${s.a.terminal}`;
			expect(await fails(s.f, "assign", { flight: "n", ticket: s.done, text: "x" })).toBe(`ticket #${s.done} was reported done by ${by}, a flight of another tower: bring it to the user`);
			expect(s.t.get(s.done)).toMatchObject({ state: "done", holder: s.session });
			expect(await closeA(s)).toBe("closed");
			expect(await runOp("assign", { flight: "n", ticket: s.done, text: "x" }, s.f.ctx)).toBe(`assigned #${s.done} to n`);
			expect(await runOp("assign", { flight: "n", ticket: s.claimed, text: "x" }, s.f.ctx)).toBe(`assigned #${s.claimed} to n`);
		}));
});
