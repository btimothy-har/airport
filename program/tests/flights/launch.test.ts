import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Tickets } from "../../../core/store/tickets/types.ts";
import { type Context } from "../../../core/host/run.ts";
import { type Flight, load, paths } from "../../../core/store/store.ts";
import { type Fixture, addFlight, flight, giveTowers, register, runOp, gitSandbox } from "../../../testing/world.ts";
import { flightCharter } from "../../../core/format/text.ts";
import { capitalTwin, endedFlight, fails, flightsOf, held, launchFolder, launched, queued, refuses, refusesAfterCopy, roleFile, storeFlights, storeText, terminalAt, tower } from "../../../testing/flight-ops.ts";
import { isMain, othersInWorktree } from "../../flights/flight-state.ts";
import { launchFlight, nestedLaunchCwd } from "../../flights/launch.ts";
import { openProgramStore } from "../../store.ts";

gitSandbox();

/** A finished flight whose working copy is the fixture's linked worktree, so that start continues in it. */
const endedInLinked = (f: Fixture, id = "a"): Flight => {
	const added = addFlight(f, id, { copy: { path: f.linked, branch: "wt/x", base: "refs/heads/main" } });
	f.world.setState(added.terminal, "finished");
	return added;
};

describe("launching", () => {
	test("the launch is awaited with hc wait before the flight is recorded", () =>
		tower(async (f) => {
			const storedAtWait: string[][] = [];
			f.world.before = cmd => {
				if (cmd[1] === "wait") storedAtWait.push(flightsOf(f).map(stored => stored.id));
			};
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			const address = flightsOf(f)[0].terminal;
			expect(f.world.calls.filter(call => call[1] === "run" || call[1] === "wait").map(call => call.slice(0, 2))).toEqual([["hc", "run"], ["hc", "wait"]]);
			expect(f.world.ran("hc", "wait")).toEqual([["hc", "wait", address, "--timeout", "5", "--json"]]);
			expect(storedAtWait).toEqual([[]]);
		}));

	test("a terminal that exits early fails new, is ended, and records nothing", () =>
		tower(async (f) => {
			f.world.nextWait = { reason: "exit", ended: true, exit_code: 3 };
			const before = storeText(f);
			expect(await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } })).toBe("flight a did not start (exit 3)");
			const address = launched(f);
			expect(f.world.ran("hc", "kill")).toContainEqual(["hc", "kill", "--json", address]);
			expect(f.world.terminals.get(address)?.state).not.toBe("live");
			expect(storeText(f)).toBe(before);
		}));

	test("the last 20 lines omp printed before it exited follow the exit code", () =>
		tower(async (f) => {
			f.world.nextWait = { reason: "exit", ended: true, exit_code: 1 };
			f.world.before = cmd => {
				if (cmd[1] === "wait") f.world.screens.set(cmd[2], `${Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join("\n")}\n`);
			};
			const message = await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } });
			expect(message).toBe(`flight a did not start (exit 1): ${Array.from({ length: 20 }, (_, i) => `line ${i + 6}`).join("\n")}`);
		}));

	test("a terminal that cannot be read leaves the plain did-not-start error", () =>
		tower(async (f) => {
			f.world.nextWait = { reason: "exit", ended: true, exit_code: 1 };
			f.world.failHc("read", "internal", "gone");
			expect(await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } })).toBe("flight a did not start (exit 1)");
		}));

	test("a terminal that exits early fails start the same way and leaves the stored flight as it was", () =>
		tower(async (f) => {
			const a = endedFlight(f);
			f.world.nextWait = { reason: "exit", ended: true, exit_code: 127 };
			expect(await fails(f, "start", { flight: "a" })).toBe("flight a did not start (exit 127)");
			const address = launched(f, a.terminal);
			expect(f.world.ran("hc", "kill")).toContainEqual(["hc", "kill", "--json", address]);
			expect(f.world.terminals.get(address)?.state).not.toBe("live");
			expect(flightsOf(f)).toEqual([a]);
		}));

	test("a terminal that could not be recorded is ended again before the error is thrown", () =>
		tower(async (f) => {
			f.world.before = cmd => {
				if (cmd[1] === "wait") fs.writeFileSync(paths(f.state, "sp1").store, "{");
			};
			expect(await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } })).toBe(`tower store is unreadable: ${paths(f.state, "sp1").store}`);
			const address = launched(f);
			expect(f.world.ran("hc", "kill")).toContainEqual(["hc", "kill", "--json", address]);
			expect(f.world.terminals.get(address)?.state).not.toBe("live");
		}));

	test("the first argument after flight is the charter flightCharter builds for a fresh start", () =>
		tower(async (f) => {
			await runOp("new", { input: { id: "a", title: "Fix it", charter: "Do the thing" } }, f.ctx);
			const [run] = f.world.runs();
			expect(run.argv[4]).toBe("# Assigned scope: Fix it\n\nDo the thing");
		}));

	test("a continued start gets the charter flightCharter builds for a continued start", () =>
		tower(async (f) => {
			const a = endedInLinked(f);
			await runOp("start", { flight: "a" }, f.ctx);
			expect(f.world.runs()[0].argv[4]).toBe(flightCharter(a, { tower: "alpha", main: f.repo, restart: "continued" }));
		}));

	test("a start into a new working copy gets the charter flightCharter builds for a remade one", () =>
		tower(async (f) => {
			const a = endedFlight(f);
			await runOp("start", { flight: "a" }, f.ctx);
			expect(f.world.runs()[0].argv[4]).toBe(flightCharter(a, { tower: "alpha", main: f.repo, restart: "remade", was: a.copy.path }));
		}));

	test("a launch writes the flight's role file, filled, in the tower's folder, and hands its path to the shell line after the repository's main folder", () =>
		tower(async (f) => {
			await runOp("new", { input: { id: "a", title: "Fix it", charter: "Do the thing" } }, f.ctx);
			const [stored] = flightsOf(f);
			expect(fs.readFileSync(roleFile(f, stored), "utf8")).toBe("flight a of alpha in the alpha repository\n");
			const [run] = f.world.runs();
			expect(run.argv.slice(-3)).toEqual([f.repo, roleFile(f, stored), "Fix it"]);
			expect(run.argv[2]).toContain(' --config "$3" --system-prompt-template "${10}" --extension "$6"');
			expect(run.argv[2]).not.toContain("FLIGHT_TEMPLATE");
		}));

	test("starting a flight again rewrites its role file from the template the install holds then", () =>
		tower(async (f) => {
			const a = endedFlight(f);
			await runOp("start", { flight: "a" }, f.ctx);
			fs.writeFileSync(path.join(f.install, "prompts", "templates", "FLIGHT_TEMPLATE.md"), "newer {{flight}}");
			f.world.setState(flightsOf(f)[0].terminal, "finished");
			await runOp("start", { flight: "a" }, f.ctx);
			expect(fs.readFileSync(roleFile(f, a), "utf8")).toBe("newer a");
		}));

	test("a launch whose install has no flight template fails naming it, and sends no run to Herdr", () =>
		tower(async (f) => {
			fs.rmSync(path.join(f.install, "prompts", "templates", "FLIGHT_TEMPLATE.md"));
			const error = await runOp("new", { input: { id: "a", title: "Fix it", charter: "Do the thing" } }, f.ctx).then(
				() => undefined,
				(thrown: unknown) => thrown as Error,
			);
			expect(error?.message).toContain("FLIGHT_TEMPLATE.md");
			expect(f.world.ran("hc", "run")).toEqual([]);
		}));

	test("a terminal that exits early with code 0 has not started either", () =>
		tower(async (f) => {
			f.world.nextWait = { reason: "exit", ended: true, exit_code: 0 };
			const before = storeText(f);
			expect(await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } })).toBe("flight a did not start (exit 0)");
			expect(f.world.ran("hc", "kill")).toContainEqual(["hc", "kill", "--json", launched(f)]);
			expect(storeText(f)).toBe(before);
		}));

	test("an hc wait that answers with anything but an exit counts the terminal as started", () =>
		tower(async (f) => {
			f.world.nextWait = { reason: "idle", ended: false, exit_code: null };
			const out = await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			expect(out).toBe(`started a · t as ${flightsOf(f)[0].terminal}`);
		}));

	test("an hc wait that fails fails the launch with its error and the terminal that could not be waited for, ends the terminal and records nothing", () =>
		tower(async (f) => {
			f.world.before = cmd => {
				if (cmd[1] === "wait") f.world.failHc("wait", "internal", "slow");
			};
			const before = storeText(f);
			expect(await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } })).toBe(`hc wait failed: slow; terminal ${launched(f)} may still run: it could not be ended (hc wait failed: slow); end it in Herdr`);
			expect(f.world.ran("hc", "kill")).toContainEqual(["hc", "kill", "--json", launched(f)]);
			expect(storeText(f)).toBe(before);
		}));

	test("a terminal that is ended again after a failed launch is killed, waited for and removed", () =>
		tower(async (f) => {
			f.world.nextWait = { reason: "exit", ended: true, exit_code: 3 };
			await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } });
			const address = launched(f);
			expect(f.world.calls.filter(call => call[0] === "hc" && ["kill", "wait", "rm"].includes(call[1]) && call.includes(address))).toEqual([
				["hc", "wait", address, "--timeout", "5", "--json"],
				["hc", "kill", "--json", address],
				["hc", "wait", address, "--timeout", "5", "--json"],
				["hc", "rm", "--json", address],
			]);
			expect(f.world.terminals.has(address)).toBe(false);
		}));

	test("a terminal that cannot be ended again: an early exit still gives the plain error, a store refusal says the terminal may still run", () =>
		tower(async (f) => {
			f.world.failHc("kill", "denied", "no");
			f.world.nextWait = { reason: "exit", ended: true, exit_code: 3 };
			expect(await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } })).toBe("flight a did not start (exit 3)");
			const first = launched(f);
			f.world.before = cmd => {
				if (cmd[1] === "wait") fs.writeFileSync(paths(f.state, "sp1").store, "{");
			};
			expect(await fails(f, "new", { input: { id: "b", title: "t", charter: "c" } })).toBe(
				`tower store is unreadable: ${paths(f.state, "sp1").store}; terminal ${launched(f, first)} may still run: it could not be ended (hc kill failed: no); end it in Herdr`,
			);
		}));

	test("two new calls begun in the same second start their terminals one after the other, the second at least five seconds after the first's hc run returned", () =>
		tower(async (f) => {
			const runs: number[] = [];
			f.world.before = cmd => {
				if (cmd[0] !== "hc" || cmd[1] !== "run") return;
				runs.push(f.clock.now);
				f.clock.now += 3_000; // hc run takes its time: the gap runs from its end
			};
			await Promise.all(["a", "b"].map(id => runOp("new", { input: { id, title: "t", charter: "c" } }, f.ctx)));
			expect(flightsOf(f).map(stored => stored.id).sort()).toEqual(["a", "b"]);
			expect(runs).toHaveLength(2);
			expect(runs[1] - runs[0]).toBeGreaterThanOrEqual(8_000);
		}));

	test("launches of two state folders of one user take turns as well, whatever XDG_STATE_HOME each was started with", () =>
		tower(async (f) => {
			const otherState = path.join(path.dirname(f.state), "state-2");
			await giveTowers({ ...f.ctx, home: otherState, env: {} }, false);
			const other: Context = { ...f.ctx, home: otherState, env: { HC_TERMINAL_ID: load(paths(otherState, "sp1"))!.controller!.terminal, XDG_STATE_HOME: path.join(path.dirname(f.state), "xdg") } };
			const runs: number[] = [];
			f.world.before = cmd => {
				if (cmd[0] === "hc" && cmd[1] === "run") runs.push(f.clock.now);
			};
			await Promise.all([runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx), runOp("new", { input: { id: "b", title: "t", charter: "c" } }, other)]);
			expect(runs).toHaveLength(2);
			expect(runs[1] - runs[0]).toBeGreaterThanOrEqual(5_000);
		}));

	test("a launch polls while the launch lock is held, starts no terminal meanwhile, and starts once it is let go", () =>
		tower(async (f) => {
			const lock = path.join(launchFolder(f), "airport-launch.lock");
			fs.mkdirSync(lock, { recursive: true });
			const polls: number[] = [];
			const sleep = f.ctx.sleep;
			f.ctx.sleep = async ms => {
				polls.push(f.world.ran("hc", "run").length);
				if (polls.length === 3) fs.rmdirSync(lock);
				await sleep(ms);
			};
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			expect(polls).toEqual([0, 0, 0]);
			expect(f.world.ran("hc", "run")).toHaveLength(1);
		}));

	test("a launch that waited a minute for the launch lock gives up, naming the flight and the lock, and starts nothing", () =>
		tower(async (f, t) => {
			const lock = path.join(launchFolder(f), "airport-launch.lock");
			fs.mkdirSync(lock, { recursive: true });
			const begun = f.clock.now;
			await refusesAfterCopy(f, t, "new", { input: { id: "a", title: "t", charter: "c" } }, `flight a did not start: other launches held ${lock} for a minute: try again shortly`);
			expect(f.clock.now - begun).toBeGreaterThanOrEqual(60_000);
			expect(f.clock.now - begun).toBeLessThanOrEqual(60_050); // one poll past the minute at most
		}));

	test("a launch lock older than its holder could hold it is taken over at once", () =>
		tower(async (f) => {
			const lock = path.join(launchFolder(f), "airport-launch.lock");
			fs.mkdirSync(lock, { recursive: true });
			const old = (Date.now() - 31_000) / 1000;
			fs.utimesSync(lock, old, old);
			const begun = f.clock.now;
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			expect(f.world.ran("hc", "run")).toHaveLength(1);
			expect(f.clock.now).toBe(begun);
		}));

	test("a launch lock as old as a live holder can make it is respected, not taken over", () =>
		tower(async (f) => {
			const lock = path.join(launchFolder(f), "airport-launch.lock");
			fs.mkdirSync(lock, { recursive: true });
			const young = (Date.now() - 25_000) / 1000;
			fs.utimesSync(lock, young, young);
			const polls: number[] = [];
			const sleep = f.ctx.sleep;
			f.ctx.sleep = async ms => {
				polls.push(f.world.ran("hc", "run").length);
				if (polls.length === 3) fs.rmdirSync(lock);
				await sleep(ms);
			};
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			expect(polls).toEqual([0, 0, 0]);
		}));

	test("the launch lock is let go before hc wait", () =>
		tower(async (f) => {
			const lock = path.join(launchFolder(f), "airport-launch.lock");
			const held: boolean[] = [];
			f.world.before = cmd => {
				if (cmd[0] === "hc" && (cmd[1] === "run" || cmd[1] === "wait")) held.push(fs.existsSync(lock));
			};
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			expect(held).toEqual([true, false]);
		}));

	test("a launch lock that cannot be let go loses no started terminal: the flight is recorded", () =>
		tower(async (f) => {
			let restore: (() => void) | undefined;
			f.world.before = cmd => {
				if (cmd[0] !== "hc") return;
				if (cmd[1] === "run") {
					const refusing = spyOn(fs, "rmSync").mockImplementation(() => {
						throw new Error("EACCES: scripted");
					});
					restore = () => refusing.mockRestore();
				}
				if (cmd[1] === "wait") restore?.();
			};
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			expect(fs.existsSync(path.join(launchFolder(f), "airport-launch.lock"))).toBe(true); // it was not let go
			expect(flightsOf(f).map(stored => [stored.id, stored.terminal])).toEqual([["a", launched(f)]]);
		}));

	test("a last launch time in the future holds a launch no longer than the gap", () =>
		tower(async (f) => {
			fs.mkdirSync(launchFolder(f), { recursive: true });
			fs.writeFileSync(path.join(launchFolder(f), "airport-launch-settled"), `${f.clock.now + 3_600_000}\n`);
			const begun = f.clock.now;
			let ran = 0;
			f.world.before = cmd => {
				if (cmd[0] === "hc" && cmd[1] === "run") ran = f.clock.now;
			};
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			expect(ran - begun).toBe(5_000);
		}));

	test("a last launch time that cannot be read, or is not a number, keeps no gap and fails no launch", () =>
		tower(async (f) => {
			const settled = path.join(launchFolder(f), "airport-launch-settled");
			fs.mkdirSync(settled, { recursive: true }); // a folder: reading and writing it fail
			const begun = f.clock.now;
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			fs.rmdirSync(settled);
			fs.writeFileSync(settled, "1e99\n");
			await runOp("new", { input: { id: "b", title: "t", charter: "c" } }, f.ctx);
			expect(flightsOf(f).map(stored => stored.id)).toEqual(["a", "b"]);
			expect(f.clock.now).toBe(begun);
		}));

	test("an hc run that fails still lets the lock go and marks the time, so the next launch starts at once after the gap", () =>
		tower(async (f) => {
			f.world.failHc("run", "internal", "no room");
			expect(await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } })).toBe("hc run failed: no room");
			f.world.hcFail.delete("run");
			const failed = f.clock.now;
			let ran = 0;
			f.world.before = cmd => {
				if (cmd[0] === "hc" && cmd[1] === "run") ran = f.clock.now;
			};
			await runOp("new", { input: { id: "b", title: "t", charter: "c" } }, f.ctx);
			expect(ran - failed).toBe(5_000);
		}));

	test("a continued start into a worktree another live flight works in is refused before anything is ended or launched", () =>
		tower(async (f, t) => {
			const a = endedInLinked(f);
			const n = held(f, t, register(f, a, f.linked));
			const b = addFlight(f, "b");
			register(f, b, f.linked);
			await refuses(f, t, "start", { flight: "a" }, `flight a: its worktree ${f.linked} is the worktree of b (${b.terminal}): bring it to the user`);
			expect(f.world.ran("hc", "kill")).toEqual([]);
			expect(t.get(n).state).toBe("claimed");
		}));

	test("a continued start into a worktree another flight went into after its check is ended, for the user to decide", () =>
		tower(async (f, t) => {
			const a = endedInLinked(f);
			register(f, a, f.linked);
			const b = endedInLinked(f, "b");
			register(f, b, f.linked);
			const n = queued(f, t);
			let raced = false;
			f.world.before = cmd => {
				if (raced || cmd[0] !== "hc" || cmd[1] !== "wait" || [a.terminal, b.terminal].includes(cmd[2])) return;
				raced = true;
				register(f, flight("a", { terminal: cmd[2] }), f.linked);
				t.claim(n, `sp1/a@${cmd[2]}`, f.clock.now);
				register(f, flight("b", { terminal: terminalAt(f, "t91") }), f.linked); // b started again meanwhile, by another command
			};
			expect(await fails(f, "start", { flight: "a" })).toBe(`flight a did not start: it went back into ${f.linked}, the worktree of b (t91); bring it to the user`);
			expect(f.world.ran("hc", "kill")).toContainEqual(["hc", "kill", "--json", launched(f, a.terminal)]);
			expect(flightsOf(f).find(stored => stored.id === "a")).toEqual(a);
			expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
		}));

	/** Registers the session of the terminal being launched as flight `id`, in `dir`, while its launch is awaited. */
	const reportsAtLaunch = (f: Fixture, id: string, dir: string, old: string[]): void => {
		f.world.before = cmd => {
			if (cmd[0] === "hc" && cmd[1] === "wait" && !old.includes(cmd[2])) register(f, flight(id, { terminal: cmd[2] }), dir);
		};
	};

	test("a fresh session that reports a worktree no other live flight has is recorded", () =>
		tower(async (f) => {
			reportsAtLaunch(f, "a", capitalTwin(f), []);
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			expect(flightsOf(f).map(stored => stored.id)).toEqual(["a"]);
		}));

	test("a fresh session in the main checkout beside another live flight there is recorded, to be found unplaced", () =>
		tower(async (f) => {
			register(f, addFlight(f, "b"), f.repo);
			reportsAtLaunch(f, "a", f.repo, [flightsOf(f)[0].terminal]);
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			expect(flightsOf(f).map(stored => stored.id)).toEqual(["b", "a"]);
		}));

	test("a flight started again where its own earlier session worked is recorded: that session is not another flight", () =>
		tower(async (f) => {
			const a = endedFlight(f);
			register(f, a, f.linked);
			reportsAtLaunch(f, "a", f.linked, [a.terminal]);
			await runOp("start", { flight: "a" }, f.ctx);
			expect(flightsOf(f)[0].terminal).not.toBe(a.terminal);
		}));

	test("the loser of two starts of one flight hears that another command started it, not that it shares a worktree with itself", () =>
		tower(async (f) => {
			const a = endedFlight(f);
			register(f, a, f.linked);
			const winner = terminalAt(f, "t90");
			register(f, flight("a", { terminal: winner }), f.linked);
			f.world.before = cmd => {
				if (cmd[0] !== "hc" || cmd[1] !== "wait" || [a.terminal, winner].includes(cmd[2])) return;
				register(f, flight("a", { terminal: cmd[2] }), f.linked);
				storeFlights(f, flights => flights.map(stored => (stored.id === "a" ? { ...stored, terminal: winner } : stored)));
			};
			expect(await fails(f, "start", { flight: "a" })).toBe("flight a was started by another command");
		}));
});

describe("the flight is recorded only once its launch held", () => {
	test("a new flight is stored with a terminal and the launch time, and no flight is stored before", () =>
		tower(async (f) => {
			f.clock.now = 7_000_000;
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			const [stored] = flightsOf(f);
			expect(stored.terminal).toMatch(/^t\d+$/);
			expect(stored.launched).toBe(7_000_000);
		}));

	test("a started flight keeps its old terminal and time while the new terminal is awaited, then has the new ones", () =>
		tower(async (f) => {
			const a = endedFlight(f);
			const storedAtWait: Flight[][] = [];
			f.world.before = cmd => {
				if (cmd[1] === "wait" && cmd[2] !== a.terminal) storedAtWait.push(flightsOf(f));
			};
			f.clock.now += 50_000;
			await runOp("start", { flight: "a" }, f.ctx);
			expect(storedAtWait).toEqual([[a]]);
			const [stored] = flightsOf(f);
			expect(stored.terminal).not.toBe(a.terminal);
			expect(stored.launched).toBe(f.clock.now);
		}));

	test("a launch hc refuses stores no flight", () =>
		tower(async (f) => {
			f.world.failHc("run", "internal", "no room");
			const before = storeText(f);
			expect(await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } })).toBe("hc run failed: no room");
			expect(storeText(f)).toBe(before);
		}));

	test("the launch time of a new flight is the time at which the launch had held, not the time the command began", () =>
		tower(async (f) => {
			// The scripted clock moves with each command the launch runs: `hc run`, then `hc wait`.
			f.world.before = cmd => {
				if (cmd[1] === "run") f.clock.now += 1_000;
				if (cmd[1] === "wait") f.clock.now += 5_000;
			};
			const begun = f.clock.now;
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			expect(flightsOf(f)[0].launched).toBe(begun + 6_000);
		}));

	/** Has the session of the terminal being launched claim ticket `n` while the launch is awaited, then lets another command act. */
	const claimsAtLaunch = (f: Fixture, t: Tickets, n: number, old: string, meanwhile: () => void): void => {
		let claimed = false;
		f.world.before = cmd => {
			if (claimed || cmd[1] !== "wait" || cmd[2] === old) return;
			claimed = true;
			t.claim(n, `sp1/a@${cmd[2]}`, f.clock.now);
			meanwhile();
		};
	};
	const wentBack = (t: Tickets, n: number): void => {
		expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
		expect(t.get(n).log.at(-1)).toMatchObject({ kind: "released", author: "controller:sp1", text: "the flight did not start" });
	};

	test("what a new flight's session claimed while its launch was awaited goes back when another command recorded the id meanwhile", () =>
		tower(async (f, t) => {
			const n = queued(f, t);
			claimsAtLaunch(f, t, n, "", () => void addFlight(f, "a", { title: "the other" }));
			expect(await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } })).toBe("flight a exists already");
			wentBack(t, n);
		}));

	test("what a new flight's session claimed goes back when its terminal exits early", () =>
		tower(async (f, t) => {
			const n = queued(f, t);
			f.world.nextWait = { reason: "exit", ended: true, exit_code: 3 };
			claimsAtLaunch(f, t, n, "", () => {});
			expect(await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } })).toBe("flight a did not start (exit 3)");
			wentBack(t, n);
		}));

	test("what a started flight's new session claimed goes back when another command started the flight meanwhile", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const n = queued(f, t);
			claimsAtLaunch(f, t, n, a.terminal, () => storeFlights(f, flights => flights.map(other => ({ ...other, terminal: "t900", launched: f.clock.now }))));
			expect(await fails(f, "start", { flight: "a" })).toBe("flight a was started by another command");
			wentBack(t, n);
		}));

	test("what a new flight's session claimed stays claimed after hc wait failed for its terminal, and goes back when status next finds the terminal gone", () =>
		tower(async (f, t) => {
			const n = queued(f, t);
			claimsAtLaunch(f, t, n, "", () => f.world.failHc("wait", "internal", "slow"));
			const message = await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } });
			const holder = `sp1/a@${launched(f)}`;
			expect(message).toBe(`hc wait failed: slow; terminal ${launched(f)} may still run: it could not be ended (hc wait failed: slow); end it in Herdr`);
			expect(t.get(n)).toMatchObject({ state: "claimed", holder });
			await runOp("status", {}, f.ctx);
			expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "released", author: holder, text: "the flight's session ended" });
		}));

	test("what a new flight's session claimed goes back also when its terminal could not be ended", () =>
		tower(async (f, t) => {
			const n = queued(f, t);
			f.world.failHc("kill", "denied", "no");
			f.world.nextWait = { reason: "exit", ended: true, exit_code: 3 };
			claimsAtLaunch(f, t, n, "", () => {});
			expect(await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } })).toBe("flight a did not start (exit 3)");
			wentBack(t, n);
		}));

	test("what a new flight's session claimed stays claimed when its launch failed and its terminal could not be ended: the error says the terminal may still run", () =>
		tower(async (f, t) => {
			const n = queued(f, t);
			f.world.failHc("kill", "denied", "no");
			claimsAtLaunch(f, t, n, "", () => void addFlight(f, "a", { title: "the other" }));
			const message = await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } });
			expect(message).toBe(`flight a exists already; terminal ${launched(f)} may still run: it could not be ended (hc kill failed: no); end it in Herdr`);
			expect(t.get(n)).toMatchObject({ state: "claimed", holder: `sp1/a@${launched(f)}` });
		}));

	test("the release comes after the ending: what the session claimed while its terminal was being ended goes back too", () =>
		tower(async (f, t) => {
			const n = queued(f, t);
			f.world.nextWait = { reason: "exit", ended: true, exit_code: 3 };
			f.world.before = cmd => {
				if (cmd[1] === "kill") t.claim(n, `sp1/a@${cmd[3]}`, f.clock.now);
			};
			expect(await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } })).toBe("flight a did not start (exit 3)");
			wentBack(t, n);
		}));
});

describe("nested-folder launch cwd and worktree-root alignment", () => {
	test("nestedLaunchCwd returns the matching subfolder when it exists in the worktree and falls back to the worktree root otherwise", () => {
		const root = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "airport-nested-"));
		try {
			const repoMain = path.join(root, "repo");
			const worktree = path.join(root, "wt");
			const outside = path.join(root, "elsewhere");
			for (const dir of [
				path.join(repoMain, "areas", "team-a"),
				path.join(repoMain, "..cache"),
				path.join(repoMain, "only-in-main"),
				path.join(worktree, "areas", "team-a"),
				path.join(worktree, "..cache"),
				outside,
			]) {
				fs.mkdirSync(dir, { recursive: true });
			}
			expect(nestedLaunchCwd(path.join(repoMain, "areas", "team-a"), repoMain, worktree)).toBe(path.join(worktree, "areas", "team-a"));
			expect(nestedLaunchCwd(path.join(repoMain, "..cache"), repoMain, worktree)).toBe(path.join(worktree, "..cache"));
			expect(nestedLaunchCwd(repoMain, repoMain, worktree)).toBe(worktree);
			expect(nestedLaunchCwd(path.join(repoMain, "only-in-main"), repoMain, worktree)).toBe(worktree);
			expect(nestedLaunchCwd(outside, repoMain, worktree)).toBe(worktree);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	test("isMain and othersInWorktree compare Git worktree roots for subfolder paths and worktrees nested inside main", () =>
		tower(async (f) => {
			const mainSub = path.join(f.repo, "sub");
			const linkedSub = path.join(f.linked, "sub");
			const nestedWt = path.join(f.repo, "worktrees", "wt-nested");
			const nestedSub = path.join(nestedWt, "sub");
			for (const dir of [mainSub, linkedSub, nestedSub]) fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(nestedWt, ".git"), "gitdir: ../../.git/worktrees/wt-nested\n");
			const a = addFlight(f, "a", { copy: { path: f.linked, branch: "wt/a", base: "refs/heads/main" } });
			const b = addFlight(f, "b", { copy: { path: f.linked, branch: "wt/b", base: "refs/heads/main" } });
			register(f, a, linkedSub);
			expect(isMain(a, mainSub)).toBe(true);
			expect(isMain(a, nestedSub)).toBe(false);
			const store = openProgramStore(f.ctx);
			try {
				const loaded = (await store.loadTower("sp1"))!;
				expect(await othersInWorktree(f.ctx, store, loaded, b, f.linked)).toEqual([`a (${a.terminal})`]);
			} finally {
				store.dispose();
			}
		}));

	test("continued server-mode launches keep legacy copies without kind or subfolder at the copy root and honour a recorded subfolder", () =>
		tower(async (f) => {
			const teamA = path.join(f.repo, "areas", "team-a");
			const linkedA = path.join(f.linked, "areas", "team-a");
			const linkedB = path.join(f.linked, "areas", "team-b");
			for (const dir of [teamA, linkedA, linkedB]) fs.mkdirSync(dir, { recursive: true });
			const local = openProgramStore(f.ctx);
			const serverStoreStub = {
				...local,
				mode: "server" as const,
				serverEnvForLaunch: (tokenFile: string) => ({ AIRPORT_SERVER_URL: "http://127.0.0.1:1", AIRPORT_TOKEN_FILE: tokenFile }),
				flightTokenPath: (_space: string, id: string) => path.join(paths(f.state, "sp1").dir, `flight-${id}.token`),
				revokeFlightToken: async () => {},
				mintFlightToken: async () => {},
			};
			try {
				const loaded = { ...(await local.loadTower("sp1"))!, placeKey: teamA };
				const legacy = addFlight(f, "legacy", { copy: { path: f.linked, branch: "wt/legacy", base: "refs/heads/main" } });
				await launchFlight(f.ctx, paths(f.state, "sp1"), loaded, legacy, { tower: loaded.label, main: f.repo, worktree: f.linked, restart: "continued" }, serverStoreStub, async () => {});
				expect(f.world.runs().at(-1)!.cwd).toBe(f.linked);

				const recorded = addFlight(f, "rec", { copy: { path: f.linked, branch: "wt/rec", base: "refs/heads/main", subfolder: "areas/team-b" } });
				await launchFlight(f.ctx, paths(f.state, "sp1"), loaded, recorded, { tower: loaded.label, main: f.repo, worktree: f.linked, restart: "continued" }, serverStoreStub, async () => {});
				expect(f.world.runs().at(-1)!.cwd).toBe(linkedB);
				const notADir = path.join(f.linked, "areas", "not-a-dir");
				fs.writeFileSync(notADir, "file\n");
				const fileSub = addFlight(f, "filesub", { copy: { kind: "full", path: f.linked, branch: "wt/filesub", base: "refs/heads/main", subfolder: "areas/not-a-dir" } });
				await launchFlight(f.ctx, paths(f.state, "sp1"), loaded, fileSub, { tower: loaded.label, main: f.repo, worktree: f.linked, restart: "continued" }, serverStoreStub, async () => {});
				expect(f.world.runs().at(-1)!.cwd).toBe(f.linked);
			} finally {
				local.dispose();
			}
		}));
});
