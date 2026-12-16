import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { sessionName } from "../../../core/store/tickets/names.ts";
import { GONE_CONFIRM_MS } from "../../tower/earlier-flights.ts";
import { tick } from "../../tower/tick.ts";
import { runOp } from "../../flights/ops.ts";
import { type Flight, load, paths, update } from "../../../core/store/store.ts";
import { addFlight, fixture, gitSandbox, giveTowers, flight, controllerOf } from "../../../testing/world.ts";
import { key, withTickets, claim, seed, proves, strand, run, markerPath, marker, flightIds, ticket, observe, tree, notDb, heard, cursors, KILL, WAIT, RM, GONE_TEXT, failSecondLs, endsNothing } from "../../../testing/earlier-flights.ts";

gitSandbox();

describe("closing an earlier tower's flights", () => {
	test("the first sighting writes gone-since and closes nothing, 29 999 ms later nothing changes, and at GONE_CONFIRM_MS the flight is closed: #1 back in the queue with the entry the new controller hears, the terminal ended, #2 and #3 kept, the marker gone, no git", async () => {
		const s = await strand();
		const { f, ta, session } = s;
		expect(GONE_CONFIRM_MS).toBe(30_000);
		expect(await run(s, 0)).toEqual({ created: [], errors: [], active: false });
		expect(fs.readFileSync(path.join(f.state, "spaces", "sp1", "gone-since"), "utf8").trim()).toBe(String(s.t0));
		expect(f.world.ran("hc", "kill")).toEqual([]);
		expect(flightIds(f)).toEqual(["a"]);
		expect(ticket(f, 1).state).toBe("claimed");

		const before = observe(f);
		expect(await run(s, GONE_CONFIRM_MS - 1)).toMatchObject({ errors: [] });
		expect(observe(f)).toEqual(before);
		expect(marker(f)).toBe(String(s.t0));
		expect(f.world.ran("hc", "kill")).toEqual([]);

		const log = ticket(f, 2).log.length;
		const gits = f.world.ran("git").length;
		expect(await run(s, GONE_CONFIRM_MS)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.calls.filter(call => call[0] === "hc" && ["kill", "wait", "rm"].includes(call[1]))).toEqual([KILL(ta), WAIT(ta), RM(ta)]);
		expect(ticket(f, 1)).toMatchObject({ state: "ready", holder: null });
		expect(ticket(f, 1).log.at(-1)).toMatchObject({ kind: "released", author: "controller:sp9", text: GONE_TEXT });
		expect(ticket(f, 2)).toMatchObject({ state: "done", holder: session });
		expect(ticket(f, 2).log).toHaveLength(log);
		expect(ticket(f, 3)).toMatchObject({ state: "claimed", holder: "sp1/a@TOLD" });
		expect(load(paths(f.state, "sp1"))!.flights).toEqual([]);
		expect(fs.existsSync(markerPath(f))).toBe(false);
		expect(withTickets(f, t => t.sessionRow(session))).toMatchObject({ key: session, terminal: ta, worktree: f.linked });
		expect(fs.existsSync(f.linked)).toBe(true);
		expect(f.world.ran("git")).toHaveLength(gits);
	});

	test("a flight whose terminal is already dead is closed at the second sighting with no hc kill, wait or rm, and the first only writes the marker", async () => {
		const s = await strand();
		const { f, ta } = s;
		f.world.setState(ta, "finished");
		const before = observe(f);
		await run(s, 0);
		expect(marker(f)).toBe(String(s.t0));
		expect(observe(f)).toEqual(before);
		expect(await run(s, GONE_CONFIRM_MS)).toEqual({ created: [], errors: [], active: false });
		expect(ticket(f, 1)).toMatchObject({ state: "ready", holder: null });
		expect(ticket(f, 1).log.at(-1)).toMatchObject({ kind: "released", author: "controller:sp9", text: GONE_TEXT });
		expect(ticket(f, 2)).toMatchObject({ state: "done", holder: s.session });
		expect(ticket(f, 3)).toMatchObject({ state: "claimed", holder: "sp1/a@TOLD" });
		expect(load(paths(f.state, "sp1"))!.flights).toEqual([]);
		expect(fs.existsSync(markerPath(f))).toBe(false);
		expect(f.world.ran("hc", "kill")).toEqual([]);
		expect(f.world.ran("hc", "wait")).toEqual([]);
		expect(f.world.ran("hc", "rm")).toEqual([]);
	});

	test("the new controller hears it: news(sp9) returns the released entry of #1 authored controller:sp9 with no controllers row before the first tick and with a row a take-up moved (cursor 3, entry id above it), and not a released entry of another ticket whose text is another", async () => {
		const s = await strand();
		const { f } = s;
		expect(cursors(f).filter(row => row.space === "sp9")).toEqual([]);
		await run(s, 0);
		await run(s, GONE_CONFIRM_MS);
		const mine = heard(f).filter(entry => entry.ticket === 1);
		expect(mine).toMatchObject([{ kind: "released", ticket: 1, author: "controller:sp9", text: GONE_TEXT }]);
		const other = claim(f, "sp1/zz@T9", "other");
		withTickets(f, t => t.release(other, "sp1/zz@T9", "controller:sp9", "the flight was closed", f.clock.now));
		expect(heard(f).map(entry => entry.ticket)).not.toContain(other);
		expect(heard(f).filter(entry => entry.ticket === 1)).toHaveLength(1);

		const moved = await strand({
			prepare: ({ f: g }) => {
				fs.mkdirSync(paths(g.state, "sp1").ompSessions, { recursive: true });
				fs.writeFileSync(path.join(paths(g.state, "sp1").ompSessions, "a.jsonl"), "the conversation");
				withTickets(g, t => t.markRead("sp1", { log: 3, messages: 0 }, new Map()));
			},
		});
		await run(moved, 0);
		await run(moved, GONE_CONFIRM_MS);
		expect(cursors(moved.f).filter(row => row.space === "sp9")).toMatchObject([{ space: "sp9", logCursor: 3, messageCursor: 0 }]);
		const entry = heard(moved.f).filter(each => each.ticket === 1 && each.kind === "released");
		expect(entry).toHaveLength(1);
		expect(entry[0]).toMatchObject({ author: "controller:sp9", text: GONE_TEXT });
		expect(entry[0].id).toBeGreaterThan(3);
	});

	test("the workspace listed again between the sightings ends nothing: no hc kill, no marker, the flight and #1 unchanged", async () => {
		const s = await strand();
		const { f } = s;
		await run(s, 0);
		expect(marker(f)).toBe(String(s.t0));
		f.world.space("sp1", f.repo);
		await run(s, GONE_CONFIRM_MS);
		expect(f.world.ran("hc", "kill")).toEqual([]);
		expect(fs.existsSync(markerPath(f))).toBe(false);
		expect(flightIds(f)).toEqual(["a"]);
		expect(ticket(f, 1)).toMatchObject({ state: "claimed", holder: s.session });
		expect(ticket(f, 1).log.filter(entry => entry.kind === "released")).toEqual([]);
	});

	test("a workspace that is still listed is never closed, locally or as a remote workspace of the same id", async () => {
		const local = await strand({ listed: true });
		local.f.world.setState(local.ta, "finished");
		await endsNothing(local);
		expect(flightIds(local.f)).toEqual(["a"]);

		const remote = await strand();
		remote.f.world.space("sp1", remote.f.repo, remote.f.repo, "m2");
		await endsNothing(remote);
		expect(flightIds(remote.f)).toEqual(["a"]);
	});

	test("a controller terminal that is live keeps the flights", async () => {
		const s = await strand({ controller: "live" });
		await endsNothing(s);
		expect(flightIds(s.f)).toEqual(["a"]);
	});

	test("a controller terminal listed in a tab of another workspace keeps the flights", async () => {
		const s = await strand();
		s.f.world.spaces.find(space => space.id === "sp9")!.tabs[0].terminals.push(s.ctl);
		await endsNothing(s);
		expect(flightIds(s.f)).toEqual(["a"]);
	});

	test("when the closing's own herdr-app ls fails the tick reports one closing earlier flights line and ends nothing; a tick whose first ls fails answers failed and leaves the marker", async () => {
		const s = await strand();
		failSecondLs(s.f);
		await endsNothing(s, reported => {
			expect(reported).toHaveLength(1);
			expect(reported[0]).toStartWith("closing earlier flights: ");
		});
		expect(fs.existsSync(markerPath(s.f))).toBe(false);

		const first = await strand();
		await run(first, 0);
		first.f.world.before = undefined;
		first.f.world.fail.set("ls", "scripted");
		const failed = await run(first, GONE_CONFIRM_MS);
		expect(failed).toMatchObject({ failed: true, active: true, created: [] });
		expect(failed.errors).toHaveLength(1);
		expect(marker(first.f)).toBe(String(first.t0));
		expect(first.f.world.ran("hc", "kill")).toEqual([]);
		expect(flightIds(first.f)).toEqual(["a"]);
	});

	test("when hc ls fails the tick reports one closing earlier flights line and ends nothing", async () => {
		const s = await strand();
		s.f.world.failHc("ls", "internal");
		await endsNothing(s, reported => {
			expect(reported).toHaveLength(1);
			expect(reported[0]).toStartWith("closing earlier flights: ");
		});
		expect(flightIds(s.f)).toEqual(["a"]);
	});

	test("with no successor nothing is ended: the other workspace on another folder, only a remote workspace on the folder, or a listed workspace whose store has no controller; no marker either", async () => {
		const elsewhere = await strand({ successor: false });
		elsewhere.f.world.space("sp9", elsewhere.f.plain);
		await endsNothing(elsewhere);
		expect(marker(elsewhere.f)).toBeUndefined();

		const remote = await strand({ successor: false });
		remote.f.world.space("sp9", remote.f.repo, remote.f.repo, "m2");
		await endsNothing(remote);
		expect(marker(remote.f)).toBeUndefined();

		const bare = await strand({ successor: false });
		bare.f.world.space("sp9", bare.f.repo);
		update(paths(bare.f.state, "sp9"), () => ({ version: 2, space: "sp9", label: "alpha", folder: bare.f.repo, spaceFolder: bare.f.repo, flights: [] }));
		await endsNothing(bare);
		expect(marker(bare.f)).toBeUndefined();
		expect(load(paths(bare.f.state, "sp9"))!.controller).toBeUndefined();
		for (const each of [elsewhere, remote, bare]) expect(flightIds(each.f)).toEqual(["a"]);
	});

	test("a store with no recorded controller or with no flights is never closed", async () => {
		const headless = await strand();
		update(paths(headless.f.state, "sp1"), t => ({ ...t!, controller: undefined }));
		await endsNothing(headless);
		expect(flightIds(headless.f)).toEqual(["a"]);
		expect(marker(headless.f)).toBeUndefined();

		const empty = await strand();
		update(paths(empty.f.state, "sp1"), t => ({ ...t!, flights: [] }));
		await endsNothing(empty);
		expect(flightIds(empty.f)).toEqual([]);
		expect(marker(empty.f)).toBeUndefined();
	});

	test("a live flight terminal with no flight label is left: the flight and #1 stay, the marker stays, no error", async () => {
		const s = await strand();
		s.f.world.terminal(s.ta).labels = {};
		await endsNothing(s);
		expect(flightIds(s.f)).toEqual(["a"]);
		expect(ticket(s.f, 1)).toMatchObject({ state: "claimed", holder: s.session });
		expect(marker(s.f)).toBe(String(s.t0));
	});

	test("two live workspaces on one folder, both listed: the flights of the first are untouched", async () => {
		const s = await strand({ listed: true, successor: false, controller: "live" });
		s.f.world.space("sp2", s.f.repo);
		await endsNothing(s);
		expect(flightIds(s.f)).toEqual(["a"]);
		expect(marker(s.f)).toBeUndefined();
	});

	test("a terminal that cannot be ended is reported and keeps the claim, the flight and the marker; the next tick closes it the way a gone flight is closed", async () => {
		const s = await strand();
		const { f, ta } = s;
		await run(s, 0);
		f.world.failHc("kill", "denied", "no", ta);
		const failed = await run(s, GONE_CONFIRM_MS);
		expect(failed.errors).toEqual([`alpha: flight a: terminal ${ta} could not be ended (hc kill failed: no)`]);
		expect(ticket(f, 1).state).toBe("claimed");
		expect(flightIds(f)).toEqual(["a"]);
		expect(marker(f)).toBe(String(s.t0));
		f.world.hcFail.delete(`kill:${ta}`);
		expect((await run(s, GONE_CONFIRM_MS + 10_000)).errors).toEqual([]);
		expect(ticket(f, 1)).toMatchObject({ state: "ready", holder: null });
		expect(ticket(f, 1).log.at(-1)).toMatchObject({ kind: "released", author: "controller:sp9", text: GONE_TEXT });
		expect(flightIds(f)).toEqual([]);
		expect(fs.existsSync(markerPath(f))).toBe(false);
	});

	test("an idle tick after the close runs one herdr-app ls and no hc ls, and changes nothing", async () => {
		const s = await strand();
		const { f } = s;
		await run(s, 0);
		await run(s, GONE_CONFIRM_MS);
		const before = [observe(f), tree(f.state, notDb)];
		f.world.calls.length = 0;
		expect(await run(s, 2 * GONE_CONFIRM_MS)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.ran("herdr-app", "ls")).toHaveLength(1);
		expect(f.world.ran("hc", "ls")).toEqual([]);
		expect([observe(f), tree(f.state, notDb)]).toEqual(before);
	});

	test("the known limit: a status of the new controller just before the hc rm puts #1 back under the old session's name, so the new controller hears nothing for #1, and the flight is removed", async () => {
		const s = await strand();
		const { f, ta } = s;
		await run(s, 0);
		const status = { ...f.ctx, run: f.world.run, env: { ...f.ctx.env, HC_TERMINAL_ID: controllerOf(f, "sp9").terminal } };
		const base = f.ctx.run;
		let done = false;
		f.ctx.run = async (cmd, options) => {
			if (!done && cmd[0] === "hc" && cmd[1] === "rm" && cmd.includes(ta)) {
				done = true;
				await runOp("status", {}, status);
			}
			return base(cmd, options);
		};
		await run(s, GONE_CONFIRM_MS);
		expect(done).toBe(true);
		expect(ticket(f, 1).state).toBe("ready");
		expect(ticket(f, 1).log.at(-1)).toMatchObject({ kind: "released", author: s.session, text: "the flight's session ended; branch wt/x" });
		expect(heard(f).filter(entry => entry.ticket === 1)).toEqual([]);
		expect(flightIds(f)).toEqual([]);
	});

	test("a store stranded long before, while sp9 had been ticked several times, is marked at the first tick and closed at the second", async () => {
		const f = fixture();
		f.world.space("sp9", f.repo);
		await giveTowers(f.ctx);
		for (let i = 0; i < 3; i++) {
			f.clock.now += 10_000;
			await tick(f.ctx, false);
		}
		const ctl = f.world.shell(f.repo);
		f.world.setState(ctl, "finished");
		const ta = f.world.shell(f.repo);
		f.world.setState(ta, "live", "working");
		const a = flight("a", { repo: { key: key(f), label: "alpha", main: f.repo }, terminal: ta, launched: f.clock.now });
		update(paths(f.state, "sp1"), () => ({ version: 2, space: "sp1", label: "alpha", folder: f.repo, spaceFolder: f.repo, controller: { terminal: ctl, tab: "tb1", since: f.clock.now, launched: f.clock.now }, flights: [a] }));
		proves(f, a);
		const session = seed(f, a);
		const u = f.clock.now;
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		expect(marker(f)).toBe(String(u));
		expect(f.world.ran("hc", "kill")).toEqual([]);
		f.clock.now = u + GONE_CONFIRM_MS;
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.ran("hc", "kill")).toEqual([KILL(ta)]);
		expect(ticket(f, 1)).toMatchObject({ state: "ready", holder: null });
		expect(ticket(f, 1).log.at(-1)).toMatchObject({ kind: "released", author: "controller:sp9", text: GONE_TEXT });
		expect(ticket(f, 2)).toMatchObject({ state: "done", holder: session });
		expect(flightIds(f)).toEqual([]);
		expect(fs.existsSync(markerPath(f))).toBe(false);
	});

	test("with no ticket file no marker is written, no herdr-app ls runs beyond the loop's, nothing is killed, the flight stays and no error is reported", async () => {
		const s = await strand();
		const { f } = s;
		for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(path.join(f.state, `airport.db${suffix}`), { force: true });
		f.world.calls.length = 0;
		for (const ms of [0, GONE_CONFIRM_MS]) expect((await run(s, ms)).errors).toEqual([]);
		expect(f.world.ran("herdr-app", "ls")).toHaveLength(2);
		expect(fs.existsSync(markerPath(f))).toBe(false);
		expect(f.world.ran("hc", "kill")).toEqual([]);
		expect(flightIds(f)).toEqual(["a"]);
		expect(fs.existsSync(path.join(f.state, "airport.db"))).toBe(false);
	});

	test("when the tick runs out of time the later commands fail: flight a is reported with its terminal, flight b with the time, both keep their claims, and the next tick closes both with no second hc kill of a's terminal", async () => {
		let b!: Flight;
		const s = await strand({
			prepare: ({ f }) => {
				b = addFlight(f, "b");
				proves(f, b);
				claim(f, sessionName("sp1", "b", b.terminal), "b's");
			},
		});
		const { f, ta } = s;
		await run(s, 0);
		let moved = false;
		f.world.before = cmd => {
			if (cmd[0] === "hc" && cmd[1] === "kill" && !moved) {
				moved = true;
				f.clock.now += 91_000;
			}
		};
		const late = await run(s, GONE_CONFIRM_MS);
		expect(late.errors).toEqual([`alpha: flight a: terminal ${ta} could not be ended (tick out of time)`, "alpha: flight b: tick out of time"]);
		expect(flightIds(f)).toEqual(["a", "b"]);
		expect(ticket(f, 1)).toMatchObject({ state: "claimed", holder: s.session });
		expect(ticket(f, 4)).toMatchObject({ state: "claimed", holder: sessionName("sp1", "b", b.terminal) });
		expect(marker(f)).toBe(String(s.t0));
		f.world.before = undefined;
		expect((await run(s, 5 * GONE_CONFIRM_MS)).errors).toEqual([]);
		expect(f.world.ran("hc", "kill")).toEqual([KILL(ta), KILL(b.terminal)]);
		expect(ticket(f, 1)).toMatchObject({ state: "ready", holder: null });
		expect(ticket(f, 4)).toMatchObject({ state: "ready", holder: null });
		expect(flightIds(f)).toEqual([]);
	});

	test("of several flights the live labelled one and the finished one are closed in store order, the live one with no label stays, the marker stays, and a later tick leaves it as it is", async () => {
		let b!: Flight;
		let c!: Flight;
		const s = await strand({
			prepare: ({ f }) => {
				b = addFlight(f, "b");
				proves(f, b);
				f.world.setState(b.terminal, "finished");
				claim(f, sessionName("sp1", "b", b.terminal), "b's");
				c = addFlight(f, "c");
				claim(f, sessionName("sp1", "c", c.terminal), "c's");
			},
		});
		const { f, ta } = s;
		await run(s, 0);
		expect((await run(s, GONE_CONFIRM_MS)).errors).toEqual([]);
		expect(flightIds(f)).toEqual(["c"]);
		expect(marker(f)).toBe(String(s.t0));
		expect(f.world.ran("hc", "kill")).toEqual([KILL(ta)]);
		expect([1, 4, 5].map(id => ticket(f, id).state)).toEqual(["ready", "ready", "claimed"]);
		expect(heard(f).filter(entry => entry.kind === "released").map(entry => entry.ticket)).toEqual([1, 4]);
		const before = [observe(f), tree(f.state, notDb)];
		expect((await run(s, 2 * GONE_CONFIRM_MS)).errors).toEqual([]);
		expect([observe(f), tree(f.state, notDb)]).toEqual(before);
		expect(marker(f)).toBe(String(s.t0));
	});
});
