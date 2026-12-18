import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { choose, open } from "../../tower/open.ts";
import { controllerArgv } from "../../tower/controller-command.ts";
import { tick } from "../../tower/tick.ts";
import { type Context } from "../../../core/host/run.ts";
import { load, paths, update } from "../../../core/store/store.ts";
import { addFlight, type Fixture, fixture, git, gitSandbox, giveTowers, lose, type PaneNode, controllerOf } from "../../../testing/world.ts";
import { quitIn, refused } from "../../../testing/tower.ts";

gitSandbox();

describe("towers only where asked", () => {
	describe("the tower tab's panes", () => {
		type Layout = string | [string, Layout, Layout];
		const CANONICAL: Layout = ["column", "controller", "shell"];
		const tabOf = (f: Fixture, id = "sp1") => f.world.spaces.find(space => space.id === id)!.tabs.find(tab => tab.id === controllerOf(f, id).tab)!;
		const layoutOf = (f: Fixture, id = "sp1"): Layout => {
			const name = (node: PaneNode): Layout => {
				if (node.kind === "terminal") return node.terminal === controllerOf(f, id).terminal ? "controller" : "shell";
				if (node.kind === "column" || node.kind === "row") return [node.kind, name(node.children[0]), name(node.children[1])];
				throw new Error(`unexpected pane kind: ${node.kind}`);
			};
			return name(f.world.treeOf(controllerOf(f, id).tab)!);
		};
		const shellPaneOf = (f: Fixture): string => `p-${tabOf(f).terminals.find(terminal => terminal !== controllerOf(f, "sp1").terminal)}`;
		const plain = (): Fixture => {
			const f = fixture();
			f.world.shown = { space: "sp1", tab: f.world.space("sp1", f.repo).tabs[0].id };
			return f;
		};
		const towered = async (...close: ("shell" | "tower" | "otherTab")[]): Promise<Fixture> => {
			const f = plain();
			await open(f.ctx, "tower");
			const tower = controllerOf(f, "sp1");
			for (const what of close) {
				if (what === "shell") f.world.closePane(shellPaneOf(f));
				else if (what === "tower") f.world.closeTab(tower.tab);
				else f.world.shown = { space: "sp1", tab: f.world.spaces[0].tabs.find(tab => tab.name === "1")!.id };
			}
			f.world.calls.length = 0;
			return f;
		};
		const armMarker = (f: Fixture, marker: string, log?: boolean[]): void => {
			f.world.before = command => {
				if (command[2] === "tab.new") {
					fs.mkdirSync(path.dirname(marker), { recursive: true });
					fs.writeFileSync(marker, "sp0");
				}
				if (log && (command[2] === "tab.move" || command[2] === "pane.split")) log.push(fs.existsSync(marker));
			};
		};

		test("open tower in a plain workspace makes the two-pane tab first, clears taken-from before moving or splitting, and focuses the controller", async () => {
			const f = plain();
			const marker = path.join(paths(f.state, "sp1").dir, "taken-from");
			const markerThen: boolean[] = [];
			armMarker(f, marker, markerThen);
			f.world.calls.length = 0;
			await open(f.ctx, "tower");
			const tower = controllerOf(f, "sp1");
			const pane = `p-${tower.terminal}`;
			expect(f.world.order()).toEqual(["tab.new", "tab.move", "pane.split", "pane.focus"]);
			expect(markerThen).toEqual([false, false]);
			expect(f.world.did("pane.split")).toEqual([{ direction: "down", pane }]);
			expect([layoutOf(f), f.world.spaces[0].tabs.map(tab => tab.name)]).toEqual([CANONICAL, ["tower", "1"]]);
		});

		test.each<[string, boolean, boolean]>([
			["a boot tick", true, false],
			["a tick while a flight of the workspace is live", false, true],
		])("%s makes a closed tower tab again with its panes, and focuses nothing", async (_case, boot, liveFlight) => {
			const f = plain();
			f.world.space("sp2", f.repo);
			await giveTowers(f.ctx, false);
			f.world.closeTab(controllerOf(f, "sp2").tab);
			f.world.shown = { space: "sp1", tab: f.world.spaces[0].tabs[0].id };
			if (liveFlight) addFlight(f, "a", {}, "sp2");
			f.world.calls.length = 0;
			const shown = { ...f.world.shown };
			await tick(f.ctx, boot);
			expect([layoutOf(f, "sp2"), f.world.shown, f.world.spaces[1].tabs.map(tab => tab.name)]).toEqual([CANONICAL, shown, ["tower", "1"]]);
			expect(f.world.order().filter(command => ["pane.focus", "tab.select"].includes(command))).toEqual([]);
		});

		test("open tower migrates a one-pane tower without ending the controller, and keeps the tree on repeat", async () => {
			const f = await towered("shell");
			const before = controllerOf(f, "sp1");
			f.world.calls.length = 0;
			await open(f.ctx, "tower");
			const tower = controllerOf(f, "sp1");
			expect(f.world.order()).toEqual(["pane.split", "pane.focus"]);
			expect([tower, f.world.terminal(tower.terminal).state, layoutOf(f)]).toEqual([before, "live", CANONICAL]);
			const tree = f.world.treeOf(tower.tab);
			const stored = fs.readFileSync(paths(f.state, "sp1").store, "utf8");
			f.world.calls.length = 0;
			await open(f.ctx, "tower");
			expect([f.world.order(), f.world.did("pane.focus"), f.world.treeOf(tower.tab), fs.readFileSync(paths(f.state, "sp1").store, "utf8")]).toEqual([["pane.focus"], [{ pane: `p-${tower.terminal}` }], tree, stored]);
		});

		test("open tower with the shell closed makes a shell below the controller", async () => {
			const f = await towered("shell");
			await open(f.ctx, "tower");
			const tower = controllerOf(f, "sp1");
			expect([f.world.did("pane.split").map(args => args.direction), f.world.did("pane.focus"), layoutOf(f)]).toEqual([["down"], [{ pane: `p-${tower.terminal}` }], CANONICAL]);
		});

		test("pane.split down fails, then open tower: first call keeps the controller and no marker; retry makes only what is missing", async () => {
			const f = plain();
			const marker = path.join(paths(f.state, "sp1").dir, "taken-from");
			armMarker(f, marker);
			f.world.fail.set("pane.split:down", "layout unavailable");
			await expect(open(f.ctx, "tower")).rejects.toThrow("herdr-app pane.split failed: layout unavailable");
			expect(fs.existsSync(marker)).toBe(false);
			f.world.fail.clear();
			f.world.calls.length = 0;
			await open(f.ctx, "tower");
			expect([f.world.did("tab.new"), f.world.did("pane.split").map(args => args.direction), layoutOf(f), f.world.spaces[0].tabs.map(tab => tab.name)]).toEqual([[], ["down"], CANONICAL, ["tower", "1"]]);
		});

		test("choose names an incomplete tower layout when a split fails", async () => {
			const f = plain();
			f.world.fail.set("pane.split:down", "layout unavailable");
			await expect(choose(f.ctx, "yazi", f.repo, quitIn(f.linked))).rejects.toThrow(/^herdr-app pane\.split failed: layout unavailable; the workspace sp\d+ was made with an incomplete tower layout: run airport open tower in it$/);
		});

		test("towerTab names both tab and terminal when ls omits the controller terminal", async () => {
			const f = plain();
			const run: Context["run"] = async (cmd, options) => {
				const result = await f.world.run(cmd, options);
				if (cmd[0] !== "herdr-app" || cmd[1] !== "ls") return result;
				const body = JSON.parse(result.stdout) as { spaces: { tabs: { name: string; terminals: unknown[] }[] }[] };
				for (const tab of body.spaces.flatMap(space => space.tabs)) if (tab.name === "tower") tab.terminals = [];
				return { ...result, stdout: JSON.stringify(body) };
			};
			const error = await refused(open({ ...f.ctx, run }, "tower"));
			const tower = controllerOf(f, "sp1");
			expect(error.message).toBe(`tower tab ${tower.tab} does not list controller terminal ${tower.terminal}`);
		});

		test("open tower stops on a pane.focus error without splitting or changing the store", async () => {
			const f = await towered();
			const stored = fs.readFileSync(paths(f.state, "sp1").store, "utf8");
			f.world.fail.set(`pane.focus:p-${controllerOf(f, "sp1").terminal}`, "layout unavailable");
			await expect(open(f.ctx, "tower")).rejects.toThrow("herdr-app pane.focus failed: layout unavailable");
			expect([f.world.did("pane.split"), fs.readFileSync(paths(f.state, "sp1").store, "utf8")]).toEqual([[], stored]);
		});

		test.each<[string, () => Promise<Fixture>]>([
			["the shell exited", () => towered("shell")],
			["the shell swapped ahead of the controller", async () => { const f = await towered(); tabOf(f).terminals.reverse(); return f; }],
		])("a tick, boot or not, leaves a tower with %s as it is", async (_case, make) => {
			const f = await make();
			const tree = f.world.treeOf(controllerOf(f, "sp1").tab);
			for (const boot of [false, true]) expect(await tick(f.ctx, boot)).toEqual({ created: [], errors: [], active: false });
			expect([f.world.order(), f.world.sent(), f.world.treeOf(controllerOf(f, "sp1").tab)]).toEqual([[], [], tree]);
		});

		test("open tower adopts a controller listed after a shell and infers folder from it", async () => {
			const f = plain();
			const beta = path.join(path.dirname(f.repo), "beta");
			fs.mkdirSync(beta);
			git(beta, "init", "-q", "-b", "main");
			git(beta, "commit", "-q", "--allow-empty", "-m", "init");
			await f.world.run(["herdr-app", "do", "tab.new", JSON.stringify({ space: "sp1", name: "tower", folder: beta, argv: controllerArgv(f.install, f.state, "sp1", paths(f.state, "sp1"), false), focus: false })]);
			const tab = f.world.spaces[0].tabs[1];
			const controller = tab.terminals[0];
			tab.terminals.unshift(f.world.shell(f.plain));
			f.world.calls.length = 0;
			await open(f.ctx, "tower");
			expect([f.world.did("tab.new"), load(paths(f.state, "sp1"))]).toEqual([[], expect.objectContaining({ label: "beta", folder: beta, controller: expect.objectContaining({ terminal: controller, tab: tab.id }) })]);
		});

		test("boot tick syncs a stale controller.tab across a relaunch", async () => {
			const f = await towered();
			const tower = controllerOf(f, "sp1");
			await f.world.run(["herdr-app", "do", "tab.move", JSON.stringify({ id: tower.tab, index: 2 })]);
			update(paths(f.state, "sp1"), stored => ({ ...stored!, controller: { ...tower, tab: "tb-old", launched: 0 } }));
			lose(f, "sp1");
			f.world.calls.length = 0;
			await tick(f.ctx, true);
			expect([f.world.did("tab.move"), f.world.sent().map(call => call[3]), controllerOf(f, "sp1")]).toEqual([[{ id: tower.tab, index: 1 }], [tower.terminal], { terminal: tower.terminal, tab: tower.tab, since: tower.since, launched: f.clock.now }]);
		});

		const STEPS: Record<string, (f: Fixture) => Promise<unknown> | void> = {
			"open tower": f => open(f.ctx, "tower"),
			tick: f => tick(f.ctx, false),
			"boot tick": f => tick(f.ctx, true),
			"shell split fails": async f => { f.world.fail.set("pane.split:down", "layout unavailable"); await expect(open(f.ctx, "tower")).rejects.toThrow("layout unavailable"); f.world.fail.clear(); },
			"close shell": f => f.world.closePane(shellPaneOf(f)),
			"close tower": f => f.world.closeTab(controllerOf(f, "sp1").tab),
		};
		test.each<[string, "fresh" | "one pane", string[]]>([
			["new tower closes and reopens", "fresh", ["open tower", "close shell", "open tower", "boot tick", "close tower", "boot tick", "open tower"]],
			["new tower with transient shell split failure", "fresh", ["shell split fails", "open tower", "close shell", "tick", "open tower", "close tower", "tick", "boot tick"]],
			["one-pane tower migrated via open tower", "one pane", ["tick", "open tower", "close shell", "open tower", "tick", "boot tick"]],
		])("in %s, invariants hold across every transition", async (_case, start, steps) => {
			const f = start === "one pane" ? await towered("shell") : plain();
			const holds = (layout: Layout | undefined, ...parts: string[]): boolean => parts.every(part => JSON.stringify(layout ?? null).includes(`"${part}"`));
			let controller = start === "one pane" ? controllerOf(f, "sp1").terminal : undefined;
			for (const step of steps) {
				const before = load(paths(f.state, "sp1"))?.controller;
				const towerBefore = before && f.world.spaces[0].tabs.find(tab => tab.terminals.includes(before.terminal));
				const layoutBefore = towerBefore && layoutOf(f);
				const treeBefore = towerBefore && f.world.treeOf(towerBefore.id);
				const shownBefore = { ...f.world.shown };
				f.world.calls.length = 0;
				await STEPS[step](f);
				if (step === "close tower") controller = undefined;
				if (step.startsWith("close")) continue;
				expect([fs.existsSync(path.join(paths(f.state, "sp1").dir, "taken-from")), f.world.did("tab.close"), f.world.did("terminal.park"), f.world.ran("hc", "kill")]).toEqual([false, [], [], []]);
				if (step.endsWith("tick")) expect(f.world.shown).toEqual(shownBefore);
				const now = controllerOf(f, "sp1");
				const tower = f.world.spaces[0].tabs.find(tab => tab.terminals.includes(now.terminal));
				if (!tower) continue;
				controller ??= now.terminal;
				expect([now.terminal, f.world.terminal(controller).state]).toEqual([controller, "live"]);
				if (holds(layoutBefore, "controller", "shell") && towerBefore === tower) expect(f.world.treeOf(tower.id)).toEqual(treeBefore);
			}
		});
	});
});
