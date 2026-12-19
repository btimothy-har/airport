import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { choose, open } from "../../tower/open.ts";
import { ensureController } from "../../tower/tower-tab.ts";
import { load, paths } from "../../../core/store/store.ts";
import { type Fixture, fixture, gitSandbox, lose, controllerOf } from "../../../testing/world.ts";
import { files, entries, rows, ENTRIES, ROW, quitIn, refused, shownIn, holders, towerTabs, listing, earlierTower, notesOf } from "../../../testing/tower.ts";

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

	test("no path gives a workspace on another machine a tower: open tower refuses it, and a chooser makes a local workspace", async () => {
		const f = fixture();
		const remote = f.world.space("sp2", f.repo, f.repo, "remote");
		earlierTower(f, "sp1", remote.tabs[0].terminals[0], 2_000);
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

	test("a take-up that failed after it began is finished by the next open tower via the taken-from marker", async () => {
		const marker = (f: Fixture, id: string): boolean => fs.existsSync(path.join(paths(f.state, id).dir, "taken-from"));
		const g = fixture();
		g.world.space("sp3", g.repo);
		shownIn(g, "sp3");
		earlierTower(g, "sp0", "t3", 2_000);
		g.world.fail.set("tab.new:sp3", "scripted failure");
		expect((await refused(open(g.ctx, "tower"))).message).toContain("scripted failure");
		expect(marker(g, "sp3")).toBe(true);
		expect([files(g, "sp3"), files(g, "sp0")]).toEqual([["sp0.jsonl"], []]);
		g.world.fail.delete("tab.new:sp3");
		await open(g.ctx, "tower");
		expect(towerTabs(g)).toEqual([{ space: "sp3", tab: controllerOf(g, "sp3").tab }]);
		expect([files(g, "sp3"), files(g, "sp0"), marker(g, "sp3")]).toEqual([["sp0.jsonl"], [], false]);
	});

	/** What the events below walk through, with the workspaces each event touches. */
	interface Walk {
		/** Made by a chooser key or given a tower by `open tower`. */
		asked: Set<string>;
		/** Listed and not asked for: made by Cmd-N, or back without its controller, or holding a reused address. */
		plain: Set<string>;
	}
	const drive = async (f: Fixture, after: (step: string, seen: Walk) => void): Promise<void> => {
		const seen: Walk = { asked: new Set(), plain: new Set() };
		const step = async (name: string, act: () => Promise<unknown> | void): Promise<void> => {
			await act();
			after(name, seen);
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
		};
		await step("Cmd-N", () => {
			f.world.space("sp1", f.repo);
			seen.plain.add("sp1");
		});
		await step("chooser", choice);
		await step("chooser", choice);
		const [first, second] = chosen;
		await step("open tower", async () => {
			shownIn(f, "sp1");
			await open(f.ctx, "tower");
			seen.plain.delete("sp1");
			seen.asked.add("sp1");
		});
		await step("return, terminal kept", () => returns(first, "sp70", true));
		await step("open tower", async () => {
			shownIn(f, "sp70");
			await open(f.ctx, "tower");
			seen.plain.delete("sp70");
			seen.asked.add("sp70");
		});
		await step("return, terminal replaced", () => returns(second, "sp71", false));
		await step("Cmd-N, address given again", () => reuse("sp72", second));
		await step("closed tab", () => f.world.closeTab(controllerOf(f, "sp70").tab));
		await step("open tower", async () => {
			shownIn(f, "sp70");
			await open(f.ctx, "tower");
			seen.asked.add("sp70");
		});
	};

	test("after each event no workspace has a tower that was not asked for, and no terminal or session was started for one", async () => {
		const f = fixture();
		await drive(f, (step, seen) => {
			expect({ step, strays: holders(f).filter(id => !seen.asked.has(id)) }).toEqual({ step, strays: [] });
			expect({ step, tabs: towerTabs(f).map(tower => tower.space).filter(id => !seen.asked.has(id)) }).toEqual({ step, tabs: [] });
			expect({ step, folders: [...seen.plain].filter(id => fs.existsSync(paths(f.state, id).dir)) }).toEqual({ step, folders: [] });
			expect({ step, started: [...f.world.ran("hc", "run"), ...f.world.ran("hc", "send")] }).toEqual({ step, started: [] });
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
