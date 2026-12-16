import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, spyOn, test } from "bun:test";
import { sessionName, WORKSPACE_GONE } from "../../../core/store/tickets/names.ts";
import { GONE_CONFIRM_MS, GONE_STALE_MS } from "../../tower/earlier-flights.ts";
import { tick } from "../../tower/tick.ts";
import { type Flight, load, paths, update } from "../../../core/store/store.ts";
import { addFlight, type Fixture, gitSandbox, flight, staffed, controllerOf } from "../../../testing/world.ts";
import { type Stage, key, withTickets, claim, proves, strand, run, runAfterGiving, markerPath, marker, flightIds, ticket, observe, tree, notDb, heard, released, cursors, newestLog, KILL, WAIT, RM, GONE_TEXT, failSecondLs, statusOfSp9, confirmed, leftAlone, endsNothing } from "../../../testing/earlier-flights.ts";

gitSandbox();

describe("closing an earlier tower's flights", () => {
	test("the released entry is authored by the successor with a live controller, and among live controllers by the one whose spaceFolder equals the earlier tower's", async () => {
		const one = await strand({ successor: false });
		one.f.world.space("sp3", one.f.repo);
		one.f.world.space("sp5", one.f.repo);
		await runAfterGiving(one, 0);
		one.f.world.setState(controllerOf(one.f, "sp5").terminal, "finished");
		await runAfterGiving(one, GONE_CONFIRM_MS);
		expect(released(one.f, 1)).toMatchObject([{ author: "controller:sp3", text: GONE_TEXT }]);

		const two = await strand({ successor: false });
		two.f.world.space("sp3", two.f.plain, two.f.linked);
		two.f.world.space("sp5", two.f.repo);
		await runAfterGiving(two, 0);
		expect(controllerOf(two.f, "sp3").terminal).not.toBe(controllerOf(two.f, "sp5").terminal);
		await run(two, GONE_CONFIRM_MS);
		expect(released(two.f, 1)).toMatchObject([{ author: "controller:sp5", text: GONE_TEXT }]);
	});

	test("a flight of a store whose id Herdr lists is never ended, released or removed, even under a marker that is old enough, and the marker is removed", async () => {
		const remote = await strand();
		remote.f.world.space("sp1", remote.f.repo, remote.f.repo, "m2");
		confirmed(remote);
		await leftAlone(remote);
		expect(flightIds(remote.f)).toEqual(["a"]);
		expect(ticket(remote.f, 1)).toMatchObject({ state: "claimed", holder: remote.session });

		const local = await strand({ listed: true });
		local.f.world.setState(local.ta, "finished");
		confirmed(local);
		await leftAlone(local);
		expect(flightIds(local.f)).toEqual(["a"]);
	});

	test("a flight of a store whose controller terminal is live is never ended, released or removed, even under a marker that is old enough, and the marker is removed", async () => {
		const s = await strand({ controller: "live" });
		confirmed(s);
		await leftAlone(s);
		expect(flightIds(s.f)).toEqual(["a"]);
		expect(ticket(s.f, 1)).toMatchObject({ state: "claimed", holder: s.session });
	});

	test("a flight whose terminal is in a tab of a listed workspace is never ended, released or removed, even under a marker that is old enough, and the marker is removed", async () => {
		const s = await strand();
		s.f.world.spaces.find(space => space.id === "sp9")!.tabs[0].terminals.push(s.ta);
		confirmed(s);
		await leftAlone(s);
		expect(flightIds(s.f)).toEqual(["a"]);
		expect(ticket(s.f, 1)).toMatchObject({ state: "claimed", holder: s.session });
	});

	test("with no successor, no recorded controller or no flights nothing is ended, even under a marker that is old enough, and the marker is removed", async () => {
		const elsewhere = await strand({ successor: false });
		elsewhere.f.world.space("sp9", elsewhere.f.plain);
		confirmed(elsewhere);
		await leftAlone(elsewhere);
		expect(flightIds(elsewhere.f)).toEqual(["a"]);

		const headless = await strand();
		update(paths(headless.f.state, "sp1"), t => ({ ...t!, controller: undefined }));
		confirmed(headless);
		await leftAlone(headless);
		expect(flightIds(headless.f)).toEqual(["a"]);

		const empty = await strand();
		update(paths(empty.f.state, "sp1"), t => ({ ...t!, flights: [] }));
		confirmed(empty);
		await leftAlone(empty);
		expect(ticket(empty.f, 1)).toMatchObject({ state: "claimed", holder: empty.session });
	});

	test("the successor must be a listed local workspace with a store: a same-folder store with a controller whose workspace is listed as remote, or two earlier towers of one folder with no listed workspace, end nothing and get no marker", async () => {
		const bare = (f: Fixture, id: string, flights: Flight[] = []): void => {
			const controller = f.world.shell(f.repo);
			f.world.setState(controller, "finished");
			update(paths(f.state, id), () => ({ version: 2, space: id, label: "alpha", folder: f.repo, spaceFolder: f.repo, controller: { terminal: controller, tab: "tb1", since: f.clock.now, launched: f.clock.now }, flights }));
		};
		const untouched = async (s: Stage, ids: string[]): Promise<void> => {
			const stores = ids.map(id => fs.readFileSync(paths(s.f.state, id).store, "utf8"));
			await endsNothing(s);
			for (const id of ["sp1", ...ids]) expect(fs.existsSync(markerPath(s.f, id))).toBe(false);
			expect(ids.map(id => fs.readFileSync(paths(s.f.state, id).store, "utf8"))).toEqual(stores);
			expect(s.f.world.ran("hc", "wait")).toEqual([]);
			expect(s.f.world.ran("hc", "rm")).toEqual([]);
			expect(flightIds(s.f)).toEqual(["a"]);
			expect(ticket(s.f, 1)).toMatchObject({ state: "claimed", holder: s.session });
		};

		const remote = await strand({ successor: false });
		remote.f.world.space("sp9", remote.f.repo, remote.f.repo, "m2");
		bare(remote.f, "sp9");
		await untouched(remote, ["sp9"]);

		const both = await strand({ successor: false });
		const other = flight("b", { repo: { key: key(both.f), label: "alpha", main: both.f.repo }, terminal: both.f.world.shell(both.f.repo), launched: both.f.clock.now });
		bare(both.f, "sp2", [other]);
		await untouched(both, ["sp2"]);
		expect(load(paths(both.f.state, "sp2"))!.flights.map(each => each.id)).toEqual(["b"]);
		expect(both.f.world.terminal(other.terminal).state).toBe("live");
	});

	test("a failing fresh read closes nothing, leaves the marker as it is and adds exactly one closing earlier flights line", async () => {
		const second = await strand();
		confirmed(second);
		failSecondLs(second.f);
		const before = observe(second.f);
		const failed = await run(second, 0);
		expect(failed.errors).toHaveLength(1);
		expect(failed.errors[0]).toStartWith("closing earlier flights: ");
		expect(marker(second.f)).toBe(String(second.t0 - GONE_CONFIRM_MS));
		expect(second.f.world.ran("hc", "kill")).toEqual([]);
		expect(observe(second.f)).toEqual(before);

		const hc = await strand();
		confirmed(hc);
		hc.f.world.failHc("ls", "internal");
		const lost = await run(hc, 0);
		expect(lost.errors).toHaveLength(1);
		expect(lost.errors[0]).toStartWith("closing earlier flights: ");
		expect(marker(hc.f)).toBe(String(hc.t0 - GONE_CONFIRM_MS));
		expect(hc.f.world.ran("hc", "kill")).toEqual([]);
		expect(flightIds(hc.f)).toEqual(["a"]);
	});

	test("one tower's failure is a line, not a failed tick: a gone-since that cannot be read adds one line starting with the tower's label, the loop's created and active stand, and nothing is closed", async () => {
		const s = await strand();
		const { f } = s;
		fs.mkdirSync(markerPath(f));
		const first = await run(s, 0);
		expect(first).toMatchObject({ created: [], active: false });
		expect(first.failed).toBeUndefined();
		expect(first.errors).toHaveLength(1);
		expect(first.errors[0]).toStartWith("alpha: ");
		const second = await run(s, GONE_CONFIRM_MS);
		expect(second).toMatchObject({ created: [], active: false });
		expect(second.errors).toHaveLength(1);
		expect(second.errors[0]).toStartWith("alpha: ");
		expect(f.world.ran("hc", "kill")).toEqual([]);
		expect(flightIds(f)).toEqual(["a"]);
		expect(ticket(f, 1)).toMatchObject({ state: "claimed", holder: s.session });
	});

	test("the closing issues no command and writes nothing when no store with flights has a same-folder store of another id, and an idle tower costs one herdr-app ls", async () => {
		const idle = await staffed();
		const treeBefore = tree(idle.state, notDb);
		idle.world.calls.length = 0;
		await tick(idle.ctx, false);
		expect(idle.world.calls).toEqual([["herdr-app", "ls"]]);
		expect(tree(idle.state, notDb)).toEqual(treeBefore);

		const alone = await strand({ successor: false });
		const before = [tree(alone.f.state, notDb), observe(alone.f)];
		alone.f.world.calls.length = 0;
		await run(alone, 0);
		await run(alone, GONE_CONFIRM_MS);
		expect(alone.f.world.calls).toEqual([["herdr-app", "ls"], ["herdr-app", "ls"]]);
		expect([tree(alone.f.state, notDb), observe(alone.f)]).toEqual(before);
	});

	test("a store is closed only at a sighting that finds a valid marker GONE_CONFIRM_MS old: the workspace listed again, or the controller live, between sightings restarts the marker; an invalid marker is rewritten; a marker of a store with no flights is removed", async () => {
		const listedAgain = await strand();
		await run(listedAgain, 0);
		const remote = listedAgain.f.world.space("sp1", listedAgain.f.repo, listedAgain.f.repo, "m2");
		await run(listedAgain, 10_000);
		expect(marker(listedAgain.f)).toBeUndefined();
		listedAgain.f.world.spaces = listedAgain.f.world.spaces.filter(space => space !== remote);
		await run(listedAgain, 20_000);
		expect(marker(listedAgain.f)).toBe(String(listedAgain.t0 + 20_000));
		await run(listedAgain, 20_000 + GONE_CONFIRM_MS - 1);
		expect(listedAgain.f.world.ran("hc", "kill")).toEqual([]);
		expect(marker(listedAgain.f)).toBe(String(listedAgain.t0 + 20_000));
		await run(listedAgain, 20_000 + GONE_CONFIRM_MS);
		expect(listedAgain.f.world.ran("hc", "kill")).toEqual([KILL(listedAgain.ta)]);
		expect(flightIds(listedAgain.f)).toEqual([]);

		const live = await strand();
		await run(live, 0);
		live.f.world.setState(live.ctl, "live");
		await run(live, 10_000);
		expect(marker(live.f)).toBeUndefined();
		live.f.world.setState(live.ctl, "finished");
		await run(live, GONE_CONFIRM_MS);
		expect(marker(live.f)).toBe(String(live.t0 + GONE_CONFIRM_MS));
		await run(live, 2 * GONE_CONFIRM_MS - 1);
		expect(live.f.world.ran("hc", "kill")).toEqual([]);
		await run(live, 2 * GONE_CONFIRM_MS);
		expect(live.f.world.ran("hc", "kill")).toEqual([KILL(live.ta)]);
		expect(flightIds(live.f)).toEqual([]);

		const invalid = await strand();
		const now = (i: number): number => invalid.t0 + 2 * GONE_CONFIRM_MS + i * 1000;
		for (const [i, content] of ["abc", "-1", "2.5", "", "1e3", String(now(5) + 1)].entries()) {
			fs.writeFileSync(markerPath(invalid.f), content);
			await run(invalid, now(i) - invalid.t0);
			expect(marker(invalid.f)).toBe(String(now(i)));
			expect(invalid.f.world.ran("hc", "kill")).toEqual([]);
			expect(flightIds(invalid.f)).toEqual(["a"]);
		}
		fs.writeFileSync(markerPath(invalid.f), String(now(9) - GONE_CONFIRM_MS));
		await run(invalid, now(9) - invalid.t0);
		expect(invalid.f.world.ran("hc", "kill")).toEqual([KILL(invalid.ta)]);
		expect(flightIds(invalid.f)).toEqual([]);

		const empty = await strand();
		update(paths(empty.f.state, "sp1"), t => ({ ...t!, flights: [] }));
		fs.writeFileSync(markerPath(empty.f), "123");
		await run(empty, 0);
		expect(fs.existsSync(markerPath(empty.f))).toBe(false);
	});

	test("a marker older than GONE_STALE_MS is rewritten as a first sighting and closes nothing, while one exactly GONE_STALE_MS old still closes", async () => {
		const at = 2 * GONE_STALE_MS;
		const stale = await strand();
		fs.writeFileSync(markerPath(stale.f), String(stale.t0 + at - GONE_STALE_MS - 1));
		await run(stale, at);
		expect(marker(stale.f)).toBe(String(stale.t0 + at));
		expect(stale.f.world.ran("hc", "kill")).toEqual([]);
		expect(flightIds(stale.f)).toEqual(["a"]);
		expect(ticket(stale.f, 1)).toMatchObject({ state: "claimed", holder: stale.session });

		const edge = await strand();
		fs.writeFileSync(markerPath(edge.f), String(edge.t0 + at - GONE_STALE_MS));
		await run(edge, at);
		expect(edge.f.world.ran("hc", "kill")).toEqual([KILL(edge.ta)]);
		expect(flightIds(edge.f)).toEqual([]);
		expect(ticket(edge.f, 1)).toMatchObject({ state: "ready", holder: null });
	});

	test("a flight terminal whose hc get has no argv field, or an argv that is not a list, is ended by kill, wait and rm, then the flight is closed", async () => {
		for (const argv of [undefined, "not a list"]) {
			const s = await strand();
			const terminal = s.f.world.terminal(s.ta) as { argv?: unknown };
			if (argv === undefined) delete terminal.argv;
			else terminal.argv = argv;
			await run(s, 0);
			expect((await run(s, GONE_CONFIRM_MS)).errors).toEqual([]);
			expect(s.f.world.calls.filter(call => call[0] === "hc" && ["kill", "wait", "rm"].includes(call[1]))).toEqual([KILL(s.ta), WAIT(s.ta), RM(s.ta)]);
			expect(ticket(s.f, 1)).toMatchObject({ state: "ready", holder: null });
			expect(ticket(s.f, 1).log.at(-1)).toMatchObject({ kind: "released", author: "controller:sp9", text: GONE_TEXT });
			expect(flightIds(s.f)).toEqual([]);
		}
	});

	test("at tick level: a terminal address that another store holds, as its flight's terminal or as its controller's, without a tab of a listed workspace showing it, is not ended and the flight is closed", async () => {
		for (const held of ["flight", "controller"] as const) {
			const s = await strand();
			const { f, ta } = s;
			await run(s, 0);
			if (held === "flight") {
				update(paths(f.state, "sp9"), t => ({ ...t!, flights: [flight("z", { repo: { key: key(f), label: "alpha", main: f.repo }, terminal: ta, launched: f.clock.now })] }));
			} else {
				// An unlisted store: a listed one has its controller found again by the loop.
				update(paths(f.state, "sp8"), () => ({ version: 2, space: "sp8", label: "alpha", folder: f.repo, spaceFolder: f.repo, controller: { terminal: ta, tab: "tb8", since: f.clock.now, launched: f.clock.now }, flights: [] }));
			}
			await run(s, GONE_CONFIRM_MS);
			expect(f.world.calls.filter(call => call[0] === "hc" && ["kill", "wait", "rm"].includes(call[1]) && call.includes(ta))).toEqual([]);
			expect(ticket(f, 1)).toMatchObject({ state: "ready", holder: null });
			expect(ticket(f, 1).log.at(-1)).toMatchObject({ kind: "released", author: "controller:sp9", text: GONE_TEXT });
			expect(flightIds(f)).toEqual([]);
		}
	});

	test("the terminal is ended before the release, the release before the flight leaves the store: at the hc rm #1 is still claimed and the terminal finished, at the store write #1 is already back in the queue", async () => {
		const s = await strand();
		const { f, ta } = s;
		await run(s, 0);
		const events: string[] = [];
		let atRm: unknown;
		const atRemoval: unknown[] = [];
		f.world.before = cmd => {
			if (cmd[0] !== "hc" || !["kill", "wait", "rm"].includes(cmd[1])) return;
			events.push(cmd[1]);
			if (cmd[1] === "rm") atRm = { ticket: ticket(f, 1).state, terminal: f.world.terminal(ta).state, flights: flightIds(f) };
		};
		const store = paths(f.state, "sp1").store;
		const real = fs.renameSync.bind(fs);
		const spy = spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
			if (to === store) atRemoval.push({ ticket: ticket(f, 1).state, last: ticket(f, 1).log.at(-1)?.kind, terminal: f.world.terminals.get(ta)?.state ?? "removed" });
			return real(from, to);
		}) as typeof fs.renameSync);
		try {
			await run(s, GONE_CONFIRM_MS);
		} finally {
			spy.mockRestore();
		}
		expect(events).toEqual(["kill", "wait", "rm"]);
		expect(atRm).toEqual({ ticket: "claimed", terminal: "finished", flights: ["a"] });
		expect(atRemoval).toEqual([{ ticket: "ready", last: "released", terminal: "removed" }]);
		expect(flightIds(f)).toEqual([]);
	});

	test("either order of the sweep and a status: after the sweep the entry is news and a status adds no second release; after a status the entry is the old session's and not news, and the sweep adds none", async () => {
		const sweep = await strand();
		await run(sweep, 0);
		await run(sweep, GONE_CONFIRM_MS);
		await statusOfSp9(sweep.f);
		expect(released(sweep.f, 1)).toMatchObject([{ author: "controller:sp9", text: GONE_TEXT }]);
		expect(heard(sweep.f).filter(entry => entry.ticket === 1)).toHaveLength(1);
		expect(heard(sweep.f).find(entry => entry.ticket === 1)!.text.startsWith(WORKSPACE_GONE)).toBe(true);
		const stray = claim(sweep.f, "sp1/zz@T9", "stray");
		withTickets(sweep.f, t => t.release(stray, "sp1/zz@T9", "controller:sp3", `${WORKSPACE_GONE}: flight zz was closed`, sweep.f.clock.now));
		expect(heard(sweep.f).map(entry => entry.ticket)).not.toContain(stray);
		withTickets(sweep.f, t => t.closeTicket(1, "controller:sp9", "dropped", sweep.f.clock.now));
		expect(heard(sweep.f).filter(entry => entry.ticket === 1)).toEqual([]);

		const status = await strand();
		status.f.world.setState(status.ta, "finished");
		await run(status, 0);
		await statusOfSp9(status.f);
		expect(released(status.f, 1)).toMatchObject([{ author: status.session, text: "the flight's session ended; branch wt/x" }]);
		await run(status, GONE_CONFIRM_MS);
		expect(released(status.f, 1)).toMatchObject([{ author: status.session }]);
		expect(released(status.f, 1)).toHaveLength(1);
		expect(heard(status.f).filter(entry => entry.ticket === 1)).toEqual([]);
		expect(flightIds(status.f)).toEqual([]);
	});

	test("a successor with no controllers row gets the cursor its first read gives, once, before the first release, and hears the entries of both flights; a row with a watch keeps it", async () => {
		const prepare = ({ f }: Stage): void => {
			const b = addFlight(f, "b");
			proves(f, b);
			claim(f, sessionName("sp1", "b", b.terminal), "b's");
		};
		const fresh = await strand({ prepare });
		await run(fresh, 0);
		const top = newestLog(fresh.f);
		await run(fresh, GONE_CONFIRM_MS);
		expect(cursors(fresh.f).filter(row => row.space === "sp9")).toMatchObject([{ space: "sp9", logCursor: top, messageCursor: 0 }]);
		const entries = heard(fresh.f).filter(entry => entry.kind === "released");
		expect(entries.map(entry => entry.ticket)).toEqual([1, 4]);
		expect(entries.every(entry => entry.id > top && entry.author === "controller:sp9")).toBe(true);

		const watching = await strand({ prepare });
		await run(watching, 0);
		withTickets(watching.f, t => t.setWatch("sp9", 45));
		const before = newestLog(watching.f);
		await run(watching, GONE_CONFIRM_MS);
		expect(cursors(watching.f).filter(row => row.space === "sp9")).toMatchObject([{ space: "sp9", watch: 45, logCursor: before, messageCursor: 0 }]);
	});

	test("the closing writes only the earlier tower's store flights, the marker and the ticket file, leaves every other file of the state folder as it was, and runs no git", async () => {
		const s = await strand();
		const { f } = s;
		await run(s, 0);
		const skip = (rel: string): boolean => notDb(rel) || rel === path.join("spaces", "sp1", "store.json") || rel === path.join("spaces", "sp1", "gone-since");
		const before = tree(f.state, skip);
		const store = load(paths(f.state, "sp1"))!;
		const gits = f.world.ran("git").length;
		await run(s, GONE_CONFIRM_MS);
		expect(flightIds(f)).toEqual([]);
		expect(tree(f.state, skip)).toEqual(before);
		expect(load(paths(f.state, "sp1"))).toEqual({ ...store, flights: [] });
		expect(f.world.ran("git")).toHaveLength(gits);
	});

	test("the loop's results are as before: a take-up still happens in the first tick, before the marker, and a tick that closes, or fails to, still answers created and active as the loop made them", async () => {
		const s = await strand({
			prepare: ({ f }) => {
				fs.mkdirSync(paths(f.state, "sp1").ompSessions, { recursive: true });
				fs.writeFileSync(path.join(paths(f.state, "sp1").ompSessions, "a.jsonl"), "the conversation");
			},
		});
		const { f, ta } = s;
		expect(await run(s, 0)).toEqual({ created: [], errors: [], active: false });
		expect(fs.readdirSync(paths(f.state, "sp9").ompSessions)).toEqual(["a.jsonl"]);
		expect(fs.existsSync(paths(f.state, "sp1").ompSessions)).toBe(false);
		expect(marker(f)).toBe(String(s.t0));
		expect(flightIds(f)).toEqual(["a"]);

		f.world.failHc("kill", "denied", "no", ta);
		expect(await run(s, GONE_CONFIRM_MS)).toEqual({ created: [], errors: [`alpha: flight a: terminal ${ta} could not be ended (hc kill failed: no)`], active: false });
		f.world.hcFail.delete(`kill:${ta}`);
		// A tick makes a tower only for a workspace that holds an earlier tower's controller terminal: sp11 holds sp12's.
		const returned = f.world.space("sp11", f.plain);
		update(paths(f.state, "sp12"), () => ({ version: 2, space: "sp12", label: "plain", folder: f.plain, spaceFolder: f.plain, controller: { terminal: returned.tabs[0].terminals[0], tab: "tb-gone", since: f.clock.now, launched: f.clock.now }, flights: [] }));
		expect(await run(s, 2 * GONE_CONFIRM_MS)).toEqual({ created: ["sp11"], errors: [], active: false });
		expect(flightIds(f)).toEqual([]);
	});

	test("a second and a third run after a close change nothing and run one herdr-app ls each", async () => {
		const s = await strand();
		const { f } = s;
		await run(s, 0);
		await run(s, GONE_CONFIRM_MS);
		const before = [observe(f), tree(f.state, notDb), heard(f)];
		f.world.calls.length = 0;
		for (const ms of [2 * GONE_CONFIRM_MS, 3 * GONE_CONFIRM_MS]) expect(await run(s, ms)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.calls).toEqual([["herdr-app", "ls"], ["herdr-app", "ls"]]);
		expect([observe(f), tree(f.state, notDb), heard(f)]).toEqual(before);
	});

	test("the successor is the live controller first, then the same spaceFolder, another; then the newer controller, then the smaller id", async () => {
		const authorOf = (s: Stage): string | undefined => released(s.f, 1).at(-1)?.author;

		const newer = await strand({ successor: false });
		newer.f.world.space("sp3", newer.f.repo);
		await runAfterGiving(newer, 0);
		newer.f.world.space("sp5", newer.f.repo);
		await runAfterGiving(newer, 5_000);
		await runAfterGiving(newer, 5_000 + GONE_CONFIRM_MS);
		expect(authorOf(newer)).toBe("controller:sp5");

		const tie = await strand({ successor: false });
		tie.f.world.space("sp5", tie.f.repo);
		tie.f.world.space("sp3", tie.f.repo);
		await runAfterGiving(tie, 0);
		await runAfterGiving(tie, GONE_CONFIRM_MS);
		expect(authorOf(tie)).toBe("controller:sp3");

		const folder = await strand({ successor: false });
		folder.f.world.space("sp7", folder.f.repo);
		await runAfterGiving(folder, 0);
		folder.f.world.space("sp3", folder.f.plain, folder.f.linked);
		await runAfterGiving(folder, 5_000);
		await runAfterGiving(folder, 5_000 + GONE_CONFIRM_MS);
		expect(authorOf(folder)).toBe("controller:sp7");
	});

	test("the live controller ranks before the same spaceFolder and the newer controller: the one tower whose controller is live hears it, though the dead one has the earlier tower's spaceFolder and a larger since", async () => {
		const s = await strand({ successor: false });
		s.f.world.space("sp3", s.f.plain, s.f.linked);
		await runAfterGiving(s, 0);
		s.f.world.space("sp5", s.f.repo);
		await runAfterGiving(s, 5_000);
		s.f.world.setState(controllerOf(s.f, "sp5").terminal, "finished");
		await runAfterGiving(s, 5_000 + GONE_CONFIRM_MS);
		expect(released(s.f, 1)).toMatchObject([{ author: "controller:sp3", text: GONE_TEXT }]);
	});

	test("a command that meets the tick's budget fails with tick out of time, reported as the closing's line or as the flight's, leaving the flight and its claims", async () => {
		const reading = await strand();
		confirmed(reading);
		let n = 0;
		reading.f.world.before = cmd => {
			if (cmd[0] === "herdr-app" && cmd[1] === "ls" && ++n === 2) reading.f.clock.now += 91_000;
		};
		const read = await run(reading, 0);
		expect(read.errors).toEqual(["closing earlier flights: tick out of time"]);
		expect(marker(reading.f)).toBe(String(reading.t0 - GONE_CONFIRM_MS));
		expect(flightIds(reading.f)).toEqual(["a"]);
		expect(ticket(reading.f, 1).state).toBe("claimed");

		const flightLine = await strand();
		confirmed(flightLine);
		flightLine.f.world.before = cmd => {
			if (cmd[0] === "hc" && cmd[1] === "ls") flightLine.f.clock.now += 91_000;
		};
		const late = await run(flightLine, 0);
		expect(late.errors).toEqual(["alpha: flight a: tick out of time"]);
		expect(flightIds(flightLine.f)).toEqual(["a"]);
		expect(ticket(flightLine.f, 1)).toMatchObject({ state: "claimed", holder: flightLine.session });
		expect(flightLine.f.world.ran("hc", "kill")).toEqual([]);
	});
});
