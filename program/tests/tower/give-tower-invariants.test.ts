import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { choose, open } from "../../tower/open.ts";
import { ensureController } from "../../tower/tower-tab.ts";
import { tick } from "../../tower/tick.ts";
import { type Context } from "../../../core/host/run.ts";
import { load, paths, stores } from "../../../core/store/store.ts";
import { type Fixture, fixture, gitSandbox, lose, controllerOf } from "../../../testing/world.ts";
import { lockOf, files, entries, rows, ENTRIES, ROW, quitIn, refused, shownIn, holders, towerTabs, listing, earlierTower, notesOf, returned } from "../../../testing/tower.ts";

gitSandbox();

describe("towers only where asked", () => {
	test("an earlier tower whose controller terminal is live with a status holds its session; one live at its shell, finished or gone does not", async () => {
		type Case = [string, (f: Fixture, terminal: string) => void, boolean];
		const cases: Case[] = [
			...["working", "idle", "blocked", "error"].map((status): Case => [`an omp that is ${status}`, (f, terminal) => f.world.setState(terminal, "live", status), false]),
			["a shell", () => undefined, true],
			["a finished terminal", (f, terminal) => f.world.setState(terminal, "finished"), true],
			["a terminal Herdr no longer lists", (f, terminal) => f.world.setState(terminal, "gone"), true],
		];
		for (const [name, script, taken] of cases) {
			const f = fixture();
			f.world.space("sp3", f.repo);
			const terminal = f.world.shell(f.repo);
			earlierTower(f, "sp0", terminal, 2_000);
			script(f, terminal);
			const { spaces, listed } = await listing(f);
			expect([name, await ensureController(f.ctx, spaces[0], false, listed)]).toEqual([name, "created"]);
			expect([name, files(f, "sp3"), files(f, "sp0")]).toEqual([name, taken ? ["sp0.jsonl"] : [], taken ? [] : ["sp0.jsonl"]]);
		}
	});

	test("no path gives a workspace on another machine a tower: a tick skips it, open tower refuses it, and a chooser makes a local workspace", async () => {
		const f = fixture();
		const remote = f.world.space("sp2", f.repo, f.repo, "remote");
		earlierTower(f, "sp1", remote.tabs[0].terminals[0], 2_000);
		for (const boot of [true, false]) {
			f.world.calls.length = 0;
			expect(await tick(f.ctx, boot)).toEqual({ created: [], errors: [], active: false });
			expect(f.world.calls).toEqual([["herdr-app", "ls"]]);
		}
		expect(fs.existsSync(paths(f.state, "sp2").dir)).toBe(false);
		shownIn(f, "sp2");
		f.world.calls.length = 0;
		expect((await refused(open(f.ctx, "tower"))).message).toBe("a workspace on another machine gets no tower");
		expect(f.world.calls).toEqual([["herdr-app", "ls"]]);
		await choose(f.ctx, "yazi", f.plain, quitIn(f.repo));
		const made = f.world.spaces.at(-1)!;
		expect(f.world.did("space.new")).toEqual([{ folder: f.repo }]);
		expect(made.machine).toBeNull();
		expect(load(paths(f.state, made.id))).toMatchObject({ space: made.id });
		expect(fs.existsSync(paths(f.state, "sp2").dir)).toBe(false);
	});

	test("an explicit give and a tick never run together: while open tower or choose makes the tower they hold the tick lock, so a tick answers skipped, and the lock is free afterwards", async () => {
		for (const how of ["open tower", "choose"]) {
			const f = fixture();
			f.world.space("sp3", f.repo);
			shownIn(f, "sp3");
			const held: boolean[] = [];
			const ticks: Promise<unknown>[] = [];
			f.world.before = cmd => {
				if (cmd[0] !== "herdr-app" || cmd[2] !== "tab.new") return;
				held.push(fs.existsSync(lockOf(f)));
				ticks.push(tick(f.ctx, false));
			};
			if (how === "open tower") await open(f.ctx, "tower");
			else await choose(f.ctx, "yazi", f.plain, quitIn(f.repo));
			expect([how, held]).toEqual([how, [true]]);
			expect([how, await Promise.all(ticks)]).toEqual([how, [{ skipped: true, created: [], errors: [], active: true }]]);
			expect([how, fs.existsSync(lockOf(f))]).toEqual([how, false]);
			expect([how, (await tick(f.ctx, false)).skipped]).toEqual([how, undefined]);
		}
	});

	test("choose waits for a tick that holds the lock, in steps of 500 ms, and gives up after 60 s without making the tower", async () => {
		const waiting = fixture();
		waiting.world.space("sp3", waiting.repo);
		fs.mkdirSync(lockOf(waiting), { recursive: true });
		const slept: number[] = [];
		const ctx: Context = {
			...waiting.ctx,
			sleep: async ms => {
				slept.push(ms);
				waiting.clock.now += ms;
				if (slept.length === 2) fs.rmSync(lockOf(waiting), { recursive: true });
			},
		};
		await choose(ctx, "yazi", waiting.plain, quitIn(waiting.repo));
		expect(slept).toEqual([500, 500]);
		expect(waiting.world.did("tab.new")).toHaveLength(1);
		expect(fs.existsSync(lockOf(waiting))).toBe(false);

		const stuck = fixture();
		stuck.world.space("sp3", stuck.repo);
		fs.mkdirSync(lockOf(stuck), { recursive: true });
		const began = stuck.clock.now;
		const error = await refused(choose(stuck.ctx, "yazi", stuck.plain, quitIn(stuck.repo)));
		expect(error.message).toBe("a tick is running: try again in a moment");
		expect(stuck.clock.now - began).toBeGreaterThanOrEqual(60_000);
		expect(stuck.clock.now - began).toBeLessThanOrEqual(60_500);
		expect(stuck.world.did("space.new")).toEqual([]);
		expect(stuck.world.spaces.map(space => space.id)).toEqual(["sp3"]);
		expect(stuck.world.did("tab.new")).toEqual([]);
		expect(fs.existsSync(lockOf(stuck))).toBe(true);
	});

	test("open tower reads its workspace once the lock is held, so the tower a tick made while it waited is seen and no second tab is made", async () => {
		const { f } = returned();
		shownIn(f, "sp7");
		fs.mkdirSync(lockOf(f), { recursive: true });
		const slept: number[] = [];
		const ctx: Context = {
			...f.ctx,
			sleep: async ms => {
				slept.push(ms);
				f.clock.now += ms;
				if (slept.length === 1) {
					// The tick that held the lock ends and the next one makes the tower.
					fs.rmSync(lockOf(f), { recursive: true });
					expect(await tick(f.ctx, true)).toEqual({ created: ["sp7"], errors: [], active: false });
				}
			},
		};
		await open(ctx, "tower");
		expect(slept).toEqual([500]);
		expect(f.world.did("tab.new")).toHaveLength(1);
		const tower = controllerOf(f, "sp7");
		expect(towerTabs(f)).toEqual([{ space: "sp7", tab: tower.tab }]);
		expect(f.world.shown).toEqual({ space: "sp7", tab: tower.tab, pane: `p-${tower.terminal}` });
		expect(files(f, "sp7")).toEqual(["sp1.jsonl"]);
		expect(fs.existsSync(lockOf(f))).toBe(false);
	});

	test("open tower names the proved tower first: the shown workspace holds the controller terminal of the older of two unlisted towers of its folder, and takes up that one", async () => {
		const f = fixture();
		const space = f.world.space("sp7", f.repo);
		const terminal = space.tabs[0].terminals[0];
		f.world.terminal(terminal).createdMs = 1_500;
		earlierTower(f, "sp1", terminal, 2_000);
		earlierTower(f, "sp2", "t9", 3_000);
		shownIn(f, "sp7");
		await open(f.ctx, "tower");
		expect([files(f, "sp7"), files(f, "sp1"), files(f, "sp2")]).toEqual([["sp1.jsonl"], [], ["sp2.jsonl"]]);
		expect(f.world.did("tab.new")).toHaveLength(1);
	});

	test("choose and open tower leave a still-listed tower of the same folder alone: its conversation, scratchpad entries and controllers row stay, though its controller's terminal is at a shell", async () => {
		const f = fixture();
		const listed = f.world.space("sp1", f.repo);
		earlierTower(f, "sp1", listed.tabs[0].terminals[0], 2_000);
		notesOf(f, "sp1");
		f.world.space("sp3", f.repo);
		shownIn(f, "sp3");
		const kept = (): unknown[] => [files(f, "sp1"), entries(f, "sp1"), rows(f)];
		await open(f.ctx, "tower");
		expect(kept()).toEqual([["sp1.jsonl"], ENTRIES, ROW("sp1")]);
		expect(files(f, "sp3")).toEqual([]);
		await choose(f.ctx, "yazi", f.plain, quitIn(f.repo));
		const made = f.world.spaces.at(-1)!.id;
		expect(kept()).toEqual([["sp1.jsonl"], ENTRIES, ROW("sp1")]);
		expect([files(f, made), entries(f, made)]).toEqual([[], []]);
		expect(f.world.did("tab.new").map(each => each.space)).toEqual(["sp3", made]);
	});

	test("a stale tick lock is taken over by open tower without waiting, and a lock 179 seconds old is waited for until it is released", async () => {
		for (const [seconds, waits] of [[181, 0], [179, 1]] as const) {
			const f = fixture();
			f.world.space("sp3", f.repo);
			shownIn(f, "sp3");
			fs.mkdirSync(lockOf(f), { recursive: true });
			const held = new Date(Date.now() - seconds * 1_000);
			fs.utimesSync(lockOf(f), held, held);
			const slept: number[] = [];
			const ctx: Context = {
				...f.ctx,
				sleep: async ms => {
					slept.push(ms);
					f.clock.now += ms;
					if (slept.length === 1) fs.rmSync(lockOf(f), { recursive: true });
				},
			};
			await open(ctx, "tower");
			expect([seconds, slept.length]).toEqual([seconds, waits]);
			expect([seconds, f.world.did("tab.new")]).toEqual([seconds, [expect.objectContaining({ space: "sp3" })]]);
			expect([seconds, fs.existsSync(lockOf(f))]).toEqual([seconds, false]);
		}
	});

	test("a take-up that failed after it began is finished by the next tick: a proved workspace by its proof or its marker, and a workspace open tower failed in by the marker alone", async () => {
		const marker = (f: Fixture, id: string): boolean => fs.existsSync(path.join(paths(f.state, id).dir, "taken-from"));
		// A proved workspace.
		const { f } = returned();
		f.world.fail.set("tab.new:sp7", "scripted failure");
		const failed = await tick(f.ctx, true);
		expect(failed).toEqual({ created: [], errors: [expect.stringMatching(/^sp7: .*scripted failure/)], active: false, pending: true });
		expect(marker(f, "sp7")).toBe(true);
		expect([files(f, "sp7"), files(f, "sp1")]).toEqual([["sp1.jsonl"], []]);
		expect(towerTabs(f)).toEqual([]);
		f.world.fail.delete("tab.new:sp7");
		expect(await tick(f.ctx, true)).toEqual({ created: ["sp7"], errors: [], active: false });
		expect(towerTabs(f)).toEqual([{ space: "sp7", tab: controllerOf(f, "sp7").tab }]);
		expect([files(f, "sp7"), files(f, "sp1"), marker(f, "sp7")]).toEqual([["sp1.jsonl"], [], false]);
		// A plain workspace open tower failed in: it has no proof, only the marker.
		const g = fixture();
		g.world.space("sp3", g.repo);
		shownIn(g, "sp3");
		earlierTower(g, "sp0", "t3", 2_000);
		g.world.fail.set("tab.new:sp3", "scripted failure");
		expect((await refused(open(g.ctx, "tower"))).message).toContain("scripted failure");
		expect(marker(g, "sp3")).toBe(true);
		expect([files(g, "sp3"), files(g, "sp0")]).toEqual([["sp0.jsonl"], []]);
		expect(fs.existsSync(lockOf(g))).toBe(false);
		g.world.fail.delete("tab.new:sp3");
		expect(await tick(g.ctx, false)).toEqual({ created: ["sp3"], errors: [], active: false });
		expect(towerTabs(g)).toEqual([{ space: "sp3", tab: controllerOf(g, "sp3").tab }]);
		expect([files(g, "sp3"), files(g, "sp0"), marker(g, "sp3")]).toEqual([["sp0.jsonl"], [], false]);
	});

	/** What the events below walk through, with the workspaces each event touches. */
	interface Walk {
		/** Made by a chooser key or given a tower by `open tower`. */
		asked: Set<string>;
		/** Given a tower by a tick because they hold an earlier tower's controller terminal. */
		proved: Set<string>;
		/** Listed and neither asked nor proved: made by Cmd-N, or back without the controller's terminal, or holding an address Herdr gave again. */
		plain: Set<string>;
		/** The plain workspaces that hold an address Herdr gave again after the earlier controller was recorded, with that address. */
		late: Map<string, string>;
	}
	/**
	 * The events of the model in the order it explores them: Cmd-N, a tick, two chooser keys, `open tower`, a return with the controller's terminal kept
	 * and one with it replaced, a Cmd-N holding an address Herdr gave again, a closed tab, `open tower` over it, a closed tab and a boot tick. `after` is told of each
	 * event once it has run, with the call number its commands start at; a step named `tick` or `boot tick` is a tick.
	 */
	const drive = async (f: Fixture, after: (step: string, seen: Walk, from: number) => void): Promise<void> => {
		const seen: Walk = { asked: new Set(), proved: new Set(), plain: new Set(), late: new Map() };
		const step = async (name: string, act: () => Promise<unknown> | void): Promise<void> => {
			const from = f.world.calls.length;
			await act();
			after(name, seen, from);
		};
		const chosen: string[] = [];
		const choice = async (): Promise<void> => {
			await choose(f.ctx, "yazi", f.plain, quitIn(f.repo));
			const id = f.world.spaces.at(-1)!.id;
			chosen.push(id);
			seen.asked.add(id);
		};
		/** Herdr starts again and lists workspace `id` as `back`, holding the controller's terminal (a shell the core started again) or a new one. */
		const returns = (id: string, back: string, kept: boolean): void => {
			const old = f.world.spaces.find(space => space.id === id)!;
			const controller = controllerOf(f, id);
			f.world.spaces = f.world.spaces.filter(space => space !== old);
			const came = f.world.space(back, old.folder);
			if (kept) {
				lose(f, id);
				came.tabs[0].name = "2";
				came.tabs[0].terminals = [controller.terminal];
			} else {
				f.world.setState(controller.terminal, "finished");
				f.world.terminal(came.tabs[0].terminals[0]).createdMs = controller.since + 1_000;
			}
			seen.plain.add(back);
		};
		/** A Cmd-N workspace that holds the address of `earlier`'s controller terminal, which Herdr gave again after that controller was recorded. */
		const reuse = (id: string, earlier: string): void => {
			const controller = controllerOf(f, earlier);
			f.world.space(id, f.repo).tabs[0].terminals = [controller.terminal];
			f.world.setState(controller.terminal, "live");
			f.world.terminal(controller.terminal).createdMs = controller.since + 500;
			seen.plain.add(id);
			seen.late.set(id, controller.terminal);
		};
		await step("Cmd-N", () => {
			f.world.space("sp1", f.repo);
			seen.plain.add("sp1");
		});
		await step("tick", () => tick(f.ctx, false));
		await step("chooser", choice);
		await step("chooser", choice);
		const [first, second] = chosen;
		await step("open tower", async () => {
			shownIn(f, "sp1");
			await open(f.ctx, "tower");
			seen.plain.delete("sp1");
			seen.asked.add("sp1");
		});
		await step("tick", () => tick(f.ctx, false));
		await step("return, terminal kept", () => returns(first, "sp70", true));
		await step("tick", async () => {
			seen.plain.delete("sp70");
			seen.proved.add("sp70");
			await tick(f.ctx, false);
		});
		await step("return, terminal replaced", () => returns(second, "sp71", false));
		await step("tick", () => tick(f.ctx, false));
		await step("Cmd-N, address given again", () => reuse("sp72", second));
		await step("tick", () => tick(f.ctx, false));
		await step("closed tab", () => f.world.closeTab(controllerOf(f, "sp70").tab));
		await step("tick", () => tick(f.ctx, false));
		await step("open tower", async () => {
			shownIn(f, "sp70");
			await open(f.ctx, "tower");
			seen.asked.add("sp70");
		});
		await step("closed tab", () => f.world.closeTab(controllerOf(f, "sp70").tab));
		await step("boot tick", () => tick(f.ctx, true));
	};

	test("after each event no workspace has a tower that was neither asked for nor proved, and no terminal or session was started for one", async () => {
		const f = fixture();
		await drive(f, (step, seen) => {
			const owners = new Set([...seen.asked, ...seen.proved]);
			expect({ step, strays: holders(f).filter(id => !owners.has(id)) }).toEqual({ step, strays: [] });
			expect({ step, tabs: towerTabs(f).map(tower => tower.space).filter(id => !owners.has(id)) }).toEqual({ step, tabs: [] });
			expect({ step, folders: [...seen.plain].filter(id => fs.existsSync(paths(f.state, id).dir)) }).toEqual({ step, folders: [] });
			expect({ step, started: [...f.world.ran("hc", "run"), ...f.world.ran("hc", "send")] }).toEqual({ step, started: [] });
		});
	});

	test("after each event a workspace made by Cmd-N or back without its controller has no tower, and a tick ran only the one ls and the hc get of the unlisted controllers' addresses it holds", async () => {
		const f = fixture();
		await drive(f, (step, seen, from) => {
			const strays = [...seen.plain].filter(id => fs.existsSync(paths(f.state, id).dir) || towerTabs(f).some(tower => tower.space === id));
			expect({ step, strays }).toEqual({ step, strays: [] });
			if (!step.endsWith("tick")) return;
			const ran = f.world.calls.slice(from);
			// A tower made in the tick is listed once more, for its panes.
			expect({ step, listings: ran.filter(call => call[0] === "herdr-app" && call[1] === "ls").length }).toEqual({ step, listings: 1 + ran.filter(call => call[2] === "tab.new").length });
			const listed = new Set(f.world.spaces.map(space => space.id));
			const unlisted = stores(f.state).flatMap(entry => (entry.tower?.controller && !listed.has(path.basename(entry.paths.dir)) ? [entry.tower.controller.terminal] : []));
			const target = (call: string[]): unknown[] => {
				if (call[0] !== "herdr-app" || call[1] !== "do") return [];
				const args = JSON.parse(call[3]) as Record<string, unknown>;
				return [args.space, args.id];
			};
			for (const id of seen.plain) {
				const space = f.world.spaces.find(candidate => candidate.id === id)!;
				const mine = space.tabs.flatMap(tab => tab.terminals);
				const mineTabs = space.tabs.map(tab => tab.id);
				const about = ran.filter(call => call.some(arg => mine.includes(arg)) || target(call).some(value => value === id || mineTabs.includes(String(value))));
				const expected = mine.filter(address => unlisted.includes(address)).map(address => `hc get ${address} --json`);
				expect({ step, id, about: about.map(call => call.join(" ")).sort() }).toEqual({ step, id, about: expected.sort() });
			}
		});
	});

	test("after each event a workspace holding an address Herdr gave again has no tower, though its proof was read, and one that held the controller's terminal has", async () => {
		const f = fixture();
		await drive(f, (step, seen, from) => {
			const stray = [...seen.late.keys()].filter(id => fs.existsSync(paths(f.state, id).dir) || towerTabs(f).some(tower => tower.space === id));
			expect({ step, stray }).toEqual({ step, stray: [] });
			expect({ step, missing: [...seen.proved].filter(id => !fs.existsSync(paths(f.state, id).store)) }).toEqual({ step, missing: [] });
			if (!step.endsWith("tick")) return;
			for (const [id, address] of seen.late) {
				const reads = f.world.calls.slice(from).filter(call => call.join(" ") === `hc get ${address} --json`);
				expect({ step, id, reads: reads.length }).toEqual({ step, id, reads: 1 });
			}
		});
	});

	test("after each event every store and role file that existed still does, and every tower tab of a workspace still listed that the walk did not close", async () => {
		const f = fixture();
		let stores0: string[] = [];
		let tabs0: { space: string; tab: string }[] = [];
		await drive(f, step => {
			const now = holders(f);
			expect({ step, lost: stores0.filter(id => !now.includes(id)) }).toEqual({ step, lost: [] });
			expect({ step, roles: now.filter(id => !fs.existsSync(paths(f.state, id).role)) }).toEqual({ step, roles: [] });
			const tabs = towerTabs(f);
			const listed = f.world.spaces.map(space => space.id);
			if (step !== "closed tab") expect({ step, gone: tabs0.filter(old => listed.includes(old.space) && !tabs.some(tab => tab.tab === old.tab)) }).toEqual({ step, gone: [] });
			stores0 = now;
			tabs0 = tabs;
		});
	});

	test("after each event a workspace has at most one tower tab, and a tower tab is the controller tab its store names", async () => {
		const f = fixture();
		await drive(f, step => {
			const byWorkspace = f.world.spaces.map(space => ({ id: space.id, towers: space.tabs.filter(tab => tab.name === "tower").map(tab => tab.id) }));
			expect({ step, many: byWorkspace.filter(entry => entry.towers.length > 1) }).toEqual({ step, many: [] });
			const unnamed = byWorkspace.filter(entry => entry.towers.length === 1 && load(paths(f.state, entry.id))?.controller?.tab !== entry.towers[0]).map(entry => entry.id);
			expect({ step, unnamed }).toEqual({ step, unnamed: [] });
		});
	});
});
