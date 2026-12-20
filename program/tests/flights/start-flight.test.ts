import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Flight, type Repo, type WorkingCopy } from "../../../core/store/store.ts";
import { type Fixture, addFlight as addWithCopy, register, controllerOf, gitSandbox } from "../../../testing/world.ts";
import { runOp } from "../../../testing/program-world.ts";
import { flightCharter } from "../../../core/format/text.ts";
import { LOST, capitalTwin, copyPath, expectCopy, fails, file, flightLine, flightsOf, held, key, launched, queued, refuses, refusesAfterCopy, repoAt, runCall, sessionNameOf, storeFlights, tower, trace } from "../../../testing/flight-ops.ts";

gitSandbox();

const copyAt = (folder: string): WorkingCopy => ({ path: folder, branch: "wt/20260101-000000", base: "refs/heads/main" });
/** A flight whose working copy exists, so that start continues in it: the fixture's linked worktree. */
const addFlight = (f: Fixture, id: string, overrides: Partial<Flight> = {}): Flight => addWithCopy(f, id, { copy: copyAt(f.linked), ...overrides });
const endedFlight = (f: Fixture, id = "a"): Flight => {
	const added = addFlight(f, id);
	f.world.setState(added.terminal, "finished");
	return added;
};
/** A flight whose working copy folder is gone, so that start makes another. */
const goneFlight = (f: Fixture, id = "a", overrides: Partial<Flight> = {}): Flight => {
	const added = addWithCopy(f, id, overrides);
	f.world.setState(added.terminal, "finished");
	return added;
};
/** The line `start` adds when it made another working copy for a flight whose copy `was` gone. */
const madeLine = (made: string, was = "/k/wt"): string => `\nIts working copy ${was} was gone: made ${made}; the branches stay in the repository`;

describe("start", () => {
	test("an unreadable terminal list fails with hc's error and changes nothing", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			held(f, t, register(f, a, f.linked));
			f.world.failHc("ls", "internal");
			await refuses(f, t, "start", { flight: "a" }, LOST);
		}));

	test("a flight the tower has not is refused before the terminal list is read", () =>
		tower(async (f, t) => {
			f.world.failHc("ls", "internal");
			await refuses(f, t, "start", { flight: "z" }, "no flight z");
		}));

	const running: [string, (f: Fixture, a: Flight) => void][] = [
		["starting", (f, a) => f.world.setState(a.terminal, "live", null)],
		["live with no session row", () => {}],
		["live with a session row that names no worktree", (f, a) => void register(f, a)],
		["live with a session row that names a worktree", (f, a) => void register(f, a, f.linked)],
	];
	for (const [name, arrange] of running) {
		test(`a flight that is ${name} is refused as already running, and its terminal is left alone`, () =>
			tower(async (f, t) => {
				const a = addFlight(f, "a");
				arrange(f, a);
				held(f, t, `sp1/a@${a.terminal}`);
				await refuses(f, t, "start", { flight: "a" }, `flight a is already running as ${a.terminal}`);
				expect(f.world.calls.filter(call => call[0] === "hc" && ["kill", "wait", "rm"].includes(call[1]))).toEqual([]);
			}));
	}

	test("a live flight whose session row names the main checkout is started again", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const n = held(f, t, register(f, a, f.repo));
			const seen = trace(f, t, n, ["hc kill", "hc run"]);
			await runOp("start", { flight: "a" }, f.ctx);
			expect(seen).toEqual([
				{ step: "hc kill", state: "claimed", flights: ["a"] },
				{ step: "hc run", state: "ready", flights: ["a"] },
			]);
			expect(flightsOf(f)[0].terminal).not.toBe(a.terminal);
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "released", author: "controller:sp1", text: "the flight was started again" });
			expect(f.world.ran("hc", "kill")).toEqual([["hc", "kill", "--json", a.terminal]]);
		}));

	test("a shell that came back, live with no agent 120 000 ms after the launch, is ended and the flight started again", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a", { launched: f.clock.now - 120_000 });
			f.world.setState(a.terminal, "live", null);
			const n = held(f, t, register(f, a, f.linked));
			const out = await runOp("start", { flight: "a" }, f.ctx);
			expect(f.world.ran("hc", "kill")).toEqual([["hc", "kill", "--json", a.terminal]]);
			expect(f.world.terminals.has(a.terminal)).toBe(false);
			expect(flightsOf(f)[0].terminal).not.toBe(a.terminal);
			expect(out.split("\n")[1]).toBe(`Back in the queue: #${n}`);
		}));

	test("the old terminal is ended, then its tickets released, then the flight launched", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const n = held(f, t, register(f, a, f.linked));
			const seen = trace(f, t, n, ["hc kill", "hc run"]);
			await runOp("start", { flight: "a" }, f.ctx);
			expect(seen).toEqual([
				{ step: "hc kill", state: "claimed", flights: ["a"] },
				{ step: "hc run", state: "ready", flights: ["a"] },
			]);
			expect(f.world.ran("hc", "kill")).toEqual([["hc", "kill", "--json", a.terminal]]);
		}));

	test("what the old session held is released by the controller with the reason that the flight was started again", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const n = held(f, t, register(f, a, f.linked));
			await runOp("start", { flight: "a" }, f.ctx);
			const ticket = t.get(n);
			expect([ticket.state, ticket.holder]).toEqual(["ready", null]);
			expect(ticket.log.at(-1)).toMatchObject({ kind: "released", author: "controller:sp1", text: "the flight was started again" });
		}));

	test("a terminal herdr-core no longer lists is not ended, and the flight is still released and launched", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const n = held(f, t, register(f, a, f.linked));
			f.world.setState(a.terminal, "gone");
			const seen = trace(f, t, n, ["hc kill", "hc run"]);
			await runOp("start", { flight: "a" }, f.ctx);
			expect(f.world.ran("hc", "kill")).toEqual([]);
			expect(seen).toEqual([{ step: "hc run", state: "ready", flights: ["a"] }]);
		}));

	test("a live terminal that cannot be ended stops start with the reason, releasing and launching nothing", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const n = held(f, t, register(f, a, f.repo));
			f.world.failHc("kill", "denied", "no", a.terminal);
			await refusesAfterCopy(f, t, "start", { flight: "a" }, `flight a: terminal ${a.terminal} could not be ended (hc kill failed: no): end it, then start again`);
			expect(t.get(n).state).toBe("claimed");
		}));

	test("a terminal that shows no agent for 120 000 ms but is live and cannot be ended also stops start", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a", { launched: f.clock.now - 120_000 });
			f.world.setState(a.terminal, "live", null);
			f.world.failHc("kill", "denied", "no", a.terminal);
			await refusesAfterCopy(f, t, "start", { flight: "a" }, `flight a: terminal ${a.terminal} could not be ended (hc kill failed: no): end it, then start again`);
		}));

	test("a terminal that had already finished and cannot be ended does not stop start", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const n = held(f, t, register(f, a, f.linked));
			f.world.failHc("kill", "denied", "no", a.terminal);
			const out = await runOp("start", { flight: "a" }, f.ctx);
			expect(out).toBe(`started a again as ${flightsOf(f)[0].terminal} in ${f.linked}\nBack in the queue: #${n}`);
		}));

	test("start names what its earlier session was assigned and had not claimed, after what went back to the queue: not a ticket it claimed since", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const session = register(f, a, f.linked);
			const [first, second, claimed] = [queued(f, t), queued(f, t), queued(f, t)];
			for (const n of [first, second, claimed]) t.give(n, session, false, "", f.clock.now, null);
			t.claim(claimed, session, f.clock.now);
			const out = await runOp("start", { flight: "a" }, f.ctx);
			expect(out.split("\n").slice(1)).toEqual([`Back in the queue: #${claimed}`, `Assigned to its earlier session and not claimed: #${first}, #${second}: assign them again`]);
		}));

	test("a stored effort is used again: start launches with the same line, in the working copy with --continue before it or else in a new one, and keeps the effort", async () => {
		for (const [effort, worktree] of [["hi", true], ["lo", false], ["med", true]] as const) {
			await tower(async (f) => {
				const a = worktree ? addFlight(f, "a", { effort }) : addWithCopy(f, "a", { effort });
				f.world.setState(a.terminal, "finished");
				await runOp("start", { flight: "a" }, f.ctx);
				const cwd = worktree ? f.linked : copyPath(f);
				expect(f.world.ran("hc", "run")).toEqual([
					runCall(f, a, { parent: controllerOf(f, "sp1").terminal, cwd, continued: worktree, effort, charter: flightCharter(a, { tower: "alpha", main: f.repo, ...(worktree ? { restart: "continued" as const } : { worktree: cwd, restart: "remade" as const, was: a.copy.path }) }) }),
				]);
				expect(flightsOf(f)[0].effort).toBe(effort);
			});
		}
	});

	test("a working copy that exists is continued in, with --continue in the line and the copy as the folder, and kept as it was", () =>
		tower(async (f) => {
			const a = endedFlight(f);
			const out = await runOp("start", { flight: "a" }, f.ctx);
			expect(out).toBe(`started a again as ${flightsOf(f)[0].terminal} in ${f.linked}`);
			expect(flightsOf(f)[0].copy).toEqual(a.copy);
			expect(f.world.ran("hc", "run")).toEqual([
				runCall(f, a, { parent: controllerOf(f, "sp1").terminal, cwd: f.linked, continued: true, charter: flightCharter(a, { tower: "alpha", main: f.repo, restart: "continued" }) }),
			]);
		}));

	const noCopy: [string, (a: Flight, f: Fixture) => Repo][] = [
		["is a folder that is no repository", (a, f) => ({ ...a.repo, main: f.userHome })],
		["has no commit", (_a, f) => {
			const empty = repoAt(path.join(path.dirname(f.repo), "empty"), false);
			return { key: path.join(empty, ".git"), label: "empty", main: empty };
		}],
	];
	for (const [name, repoOf] of noCopy) {
		test(`a flight whose working copy is gone and whose main checkout ${name} is refused for want of a working copy, and stays as it was`, () =>
			tower(async (f) => {
				const a = goneFlight(f);
				const stored = { ...a, repo: repoOf(a, f) };
				storeFlights(f, () => [stored]);
				expect(await fails(f, "start", { flight: "a" })).toMatch(/^flight a: could not make its working copy: /);
				expect([flightsOf(f), f.world.ran("hc", "kill"), f.world.ran("hc", "run")]).toEqual([[stored], [], []]);
			}));
	}

	test("another command that started the flight while the new terminal was awaited ends the new terminal and fails start", () =>
		tower(async (f) => {
			const a = endedFlight(f);
			f.world.before = cmd => {
				if (cmd[1] === "wait" && cmd[2] !== a.terminal) {
					storeFlights(f, flights => flights.map(other => ({ ...other, terminal: "t900", launched: f.clock.now })));
				}
			};
			expect(await fails(f, "start", { flight: "a" })).toBe("flight a was started by another command");
			const address = launched(f, a.terminal);
			expect(f.world.ran("hc", "kill")).toContainEqual(["hc", "kill", "--json", address]);
			expect(f.world.terminals.get(address)?.state).not.toBe("live");
			expect(flightsOf(f)).toEqual([{ ...a, terminal: "t900", launched: f.clock.now }]);
		}));

	test("another command that closed the flight while the new terminal was awaited ends the new terminal and fails start", () =>
		tower(async (f) => {
			const a = endedFlight(f);
			f.world.before = cmd => {
				if (cmd[1] === "wait" && cmd[2] !== a.terminal) storeFlights(f, () => []);
			};
			expect(await fails(f, "start", { flight: "a" })).toBe("flight a was started by another command");
			const address = launched(f, a.terminal);
			expect(f.world.ran("hc", "kill")).toContainEqual(["hc", "kill", "--json", address]);
			expect(f.world.terminals.get(address)?.state).not.toBe("live");
			expect(flightsOf(f)).toEqual([]);
		}));

	test("a finished session's ticket goes back to the queue and the new session holds nothing", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const session = register(f, a, f.linked);
			const n = held(f, t, session);
			const out = await runOp("start", { flight: "a" }, f.ctx);
			const [next] = flightsOf(f);
			expect(next.terminal).not.toBe(a.terminal);
			expect(out).toBe(`started a again as ${next.terminal} in ${f.linked}\nBack in the queue: #${n}`);
			expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "released", author: "controller:sp1" });
			expect(t.list([key(f)]).filter(ticket => ticket.holder === sessionNameOf(next))).toEqual([]);
			expect(t.sessionRow(sessionNameOf(next))).toBeUndefined();
		}));

	test("the tickets put back are listed in id order, and a done ticket is not among them", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const session = register(f, a);
			const second = file(f, t);
			const first = file(f, t);
			const reported = held(f, t, session);
			t.ready(key(f), [second, first], "controller:sp1", f.clock.now);
			t.claim(second, session, f.clock.now);
			t.claim(first, session, f.clock.now);
			t.done([reported], session, "finished", {}, f.clock.now);
			const out = await runOp("start", { flight: "a" }, f.ctx);
			expect(out).toBe(`started a again as ${flightsOf(f)[0].terminal} in ${f.linked}\nBack in the queue: #${second}, #${first}`);
			expect(t.get(reported)).toMatchObject({ state: "done", holder: session });
		}));

	test("nothing is said about the queue when no ticket was put back", () =>
		tower(async (f) => {
			endedFlight(f);
			expect(await runOp("start", { flight: "a" }, f.ctx)).toBe(`started a again as ${flightsOf(f)[0].terminal} in ${f.linked}`);
		}));

	test("a flight of another repository than the tower's is started again in a working copy of its own repository, with its own key, label and charter", () =>
		tower(async (f) => {
			const beta = repoAt(path.join(path.dirname(f.repo), "beta"));
			const a = goneFlight(f, "a", { repo: { key: path.join(beta, ".git"), label: "beta", main: beta } });
			const out = await runOp("start", { flight: "a" }, f.ctx);
			expectCopy(f, flightsOf(f)[0].copy, "beta");
			expect(out).toBe(`started a again as ${flightsOf(f)[0].terminal} in ${copyPath(f)}${madeLine(copyPath(f))}`);
			expect(f.world.ran("hc", "run")).toEqual([
				runCall(f, a, { parent: controllerOf(f, "sp1").terminal, cwd: copyPath(f), charter: flightCharter(a, { tower: "alpha", main: beta, worktree: copyPath(f), restart: "remade", was: a.copy.path }) }),
			]);
		}));

	test("start touches no other flight: its tickets stay held and its terminal is not ended", () =>
		tower(async (f, t) => {
			const a = endedFlight(f, "a");
			const b = endedFlight(f, "b");
			held(f, t, register(f, a, f.linked));
			const theirs = held(f, t, register(f, b, f.linked));
			await runOp("start", { flight: "a" }, f.ctx);
			expect(t.get(theirs)).toMatchObject({ state: "claimed", holder: sessionNameOf(b) });
			expect(f.world.ran("hc", "kill")).toEqual([["hc", "kill", "--json", a.terminal]]);
			expect(flightsOf(f).find(stored => stored.id === "b")).toEqual(b);
		}));

	test("a flight that is starting is refused as already running even when its session row names the main checkout", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			f.world.setState(a.terminal, "live", null);
			register(f, a, f.repo);
			await refuses(f, t, "start", { flight: "a" }, `flight a is already running as ${a.terminal}`);
		}));

	test("what the old session held is put back at the time of the start", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const n = held(f, t, register(f, a, f.linked));
			f.clock.now += 90_000;
			await runOp("start", { flight: "a" }, f.ctx);
			expect(t.get(n).log.at(-1)!.at).toBe(f.clock.now);
			expect(t.get(n).updated).toBe(f.clock.now);
		}));

	const mainAs: [string, (f: Fixture) => string][] = [
		["through a link", f => {
			const link = path.join(f.state, "main-link");
			fs.symlinkSync(f.repo, link);
			return link;
		}],
		["with a trailing slash", f => `${f.repo}/`],
	];
	for (const [name, where] of mainAs) {
		test(`a session row that names the main checkout ${name}: a live flight is started again as unplaced, an ended one in a new working copy`, () =>
			tower(async (f) => {
				const place = where(f);
				const live = addWithCopy(f, "a");
				register(f, live, place);
				await runOp("start", { flight: "a" }, f.ctx);
				expect(flightsOf(f)[0].terminal).not.toBe(live.terminal);
				const ended = goneFlight(f, "b");
				register(f, ended, place);
				expect(await runOp("start", { flight: "b" }, f.ctx)).toBe(`started b again as ${flightsOf(f)[1].terminal} in ${copyPath(f, 1)}${madeLine(copyPath(f, 1))}`);
				expect(f.world.runs().map(run => [run.cwd, run.argv[2]])).toEqual([[copyPath(f, 0), flightLine(false)], [copyPath(f, 1), flightLine(false)]]);
			}));
	}

	test("a live flight whose session row names a folder that differs from the main checkout only in the case of a letter is refused as already running", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			register(f, a, capitalTwin(f));
			await refuses(f, t, "start", { flight: "a" }, `flight a is already running as ${a.terminal}`);
		}));

	test("a started flight keeps its title, charter and repository, and is given a working copy", () =>
		tower(async (f) => {
			const a = goneFlight(f, "a", { title: "Fix it", charter: "Do the thing" });
			await runOp("start", { flight: "a" }, f.ctx);
			const [stored] = flightsOf(f);
			expectCopy(f, stored.copy);
			expect(stored).toEqual({ ...a, terminal: stored.terminal, launched: f.clock.now, copy: stored.copy });
		}));

	test("a flight another command recorded while the new terminal was awaited is kept", () =>
		tower(async (f) => {
			const a = endedFlight(f);
			let added = false;
			f.world.before = cmd => {
				if (cmd[1] !== "wait" || cmd[2] === a.terminal || added) return;
				added = true;
				addFlight(f, "b");
			};
			await runOp("start", { flight: "a" }, f.ctx);
			expect(flightsOf(f).map(stored => stored.id)).toEqual(["a", "b"]);
			expect(flightsOf(f)[0].terminal).not.toBe(a.terminal);
		}));

	test("the main checkout a session row is compared with is the flight's own repository's, not the tower's", () =>
		tower(async (f) => {
			const beta = repoAt(path.join(path.dirname(f.repo), "beta"));
			const ended = goneFlight(f, "a", { repo: { key: path.join(beta, ".git"), label: "beta", main: beta } });
			register(f, ended, beta);
			expect(await runOp("start", { flight: "a" }, f.ctx)).toBe(`started a again as ${flightsOf(f)[0].terminal} in ${copyPath(f)}${madeLine(copyPath(f))}`);
			expectCopy(f, flightsOf(f)[0].copy, "beta");
			expect(f.world.runs()[0].argv[2]).toBe(flightLine(false));
		}));

	test("a session row naming the tower's main checkout is a placed session for a flight of another repository", () =>
		tower(async (f, t) => {
			const beta = repoAt(path.join(path.dirname(f.repo), "beta"));
			const live = addFlight(f, "a", { repo: { key: path.join(beta, ".git"), label: "beta", main: beta } });
			register(f, live, f.repo);
			await refuses(f, t, "start", { flight: "a" }, `flight a is already running as ${live.terminal}`);
		}));
});
