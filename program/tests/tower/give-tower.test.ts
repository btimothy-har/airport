import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { choose, open } from "../../tower/open.ts";
import { ensureController } from "../../tower/tower-tab.ts";
import { takeTowerLock, withTowerLock } from "../../tower/tower-lock.ts";
import { controllerArgv } from "../../tower/controller-command.ts";
import { runOp } from "../../flights/ops.ts";
import { type Context } from "../../../core/host/run.ts";
import { load, paths } from "../../../core/store/store.ts";
import { fixture, gitSandbox, controllerOf, three } from "../../../testing/world.ts";
import { giveTowers, staffed } from "../../../testing/program-world.ts";
import { files, entries, rows, ENTRIES, ROW, quitIn, refused, shownIn, app, listing, earlierTower, notesOf, returned, pair } from "../../../testing/tower.ts";

gitSandbox();

describe("towers only where asked", () => {
	test("open tower in a workspace that returned with an earlier controller's terminal gives it a tower and takes up that earlier tower's conversation", async () => {
		const { f, terminal } = returned();
		shownIn(f, "sp7");
		await open(f.ctx, "tower");
		expect(f.world.did("tab.new")).toEqual([{ space: "sp7", name: "tower", folder: f.repo, argv: controllerArgv(f.install, f.state, "sp7", paths(f.state, "sp7"), false), focus: false }]);
		const tab = f.world.spaces[0].tabs[0];
		expect(tab.name).toBe("tower");
		expect(controllerOf(f, "sp7")).toEqual({ terminal: tab.terminals[0], tab: tab.id, since: f.clock.now, launched: f.clock.now });
		expect(tab.terminals[0]).not.toBe(terminal);
		expect([files(f, "sp7"), files(f, "sp1")]).toEqual([["sp1.jsonl"], []]);
		expect(fs.readFileSync(path.join(paths(f.state, "sp7").ompSessions, "sp1.jsonl"), "utf8")).toBe("the conversation of sp1");
	});

	test("two earlier towers named by terminals of one workspace: open tower takes up the newer controller's tower, whatever its folder rank, and the other keeps its sessions", async () => {
		const f = pair([2_000, 3_000], [true, false]);
		shownIn(f, "sp7");
		await open(f.ctx, "tower");
		expect([files(f, "sp7"), files(f, "sp2"), files(f, "sp1")]).toEqual([["sp2.jsonl"], [], ["sp1.jsonl"]]);
	});

	test("a chooser's workspace gets its own tower, shown, and no other workspace is read", async () => {
		const f = fixture();
		const sp3 = f.world.space("sp3", f.repo);
		shownIn(f, "sp3");
		await choose(f.ctx, "yazi", f.repo, quitIn(f.linked));
		const made = f.world.spaces.find(space => space.id !== "sp3")!;
		expect(app(f)).toEqual(["space.new", "ls", "tab.new", "tab.move", "ls", "pane.split", "ls", "pane.focus"]);
		expect(f.world.did("space.new")).toEqual([{ folder: f.linked }]);
		const tower = controllerOf(f, made.id);
		expect(f.world.did("tab.new")).toEqual([{ space: made.id, name: "tower", folder: f.repo, argv: controllerArgv(f.install, f.state, made.id, paths(f.state, made.id), false), focus: false }]);
		expect(f.world.did("tab.move")).toEqual([{ id: tower.tab, index: 1 }]);
		expect(f.world.did("pane.focus")).toEqual([{ pane: `p-${tower.terminal}` }]);
		expect(f.world.shown).toEqual({ space: made.id, tab: tower.tab, pane: `p-${tower.terminal}` });
		expect(made.tabs.map(tab => tab.name)).toEqual(["tower", "1"]);
		expect(f.world.treeOf(tower.tab)).toMatchObject({ kind: "column", children: [{ terminal: tower.terminal }, { kind: "terminal" }] });
		expect(load(paths(f.state, made.id))).toMatchObject({ space: made.id, folder: f.repo });
		expect(fs.existsSync(paths(f.state, "sp3").dir)).toBe(false);
		expect(f.world.calls.filter(call => call.includes(sp3.tabs[0].terminals[0]))).toEqual([]);
	});

	test("open tower in a plain workspace gives it a tower, takes up the earlier tower of its folder (conversation, scratchpad entries, the controller's read position) before the launch, and focuses the tower's controller pane", async () => {
		for (const controller of ["gone", "a shell"]) {
			const f = fixture();
			f.world.space("sp3", f.repo);
			shownIn(f, "sp3");
			earlierTower(f, "sp0", controller === "gone" ? "t3" : f.world.shell(f.repo), 2_000);
			notesOf(f, "sp0");
			const atLaunch: unknown[] = [];
			f.world.before = cmd => {
				if (cmd[0] === "herdr-app" && cmd[2] === "tab.new") atLaunch.push([files(f, "sp3"), entries(f, "sp3"), rows(f)]);
			};
			await open(f.ctx, "tower");
			const tower = controllerOf(f, "sp3");
			expect([controller, atLaunch]).toEqual([controller, [[["sp0.jsonl"], ENTRIES, ROW("sp3")]]]);
			expect([controller, app(f)]).toEqual([controller, ["ls", "tab.new", "tab.move", "ls", "pane.split", "ls", "pane.focus"]]);
			expect([controller, f.world.spaces[0].tabs.map(tab => tab.name)]).toEqual([controller, ["tower", "1"]]);
			expect([controller, f.world.spaces[0].tabs[0].id]).toEqual([controller, tower.tab]);
			expect([controller, f.world.did("pane.focus")]).toEqual([controller, [{ pane: `p-${tower.terminal}` }]]);
			expect([controller, f.world.shown]).toEqual([controller, { space: "sp3", tab: tower.tab, pane: `p-${tower.terminal}` }]);
			expect([controller, files(f, "sp3"), files(f, "sp0"), entries(f, "sp3"), entries(f, "sp0"), rows(f)]).toEqual([controller, ["sp0.jsonl"], [], ENTRIES, [], ROW("sp3")]);
			expect(fs.existsSync(path.join(paths(f.state, "sp3").dir, "taken-from"))).toBe(false);
			expect(load(paths(f.state, "sp3"))).toMatchObject({ space: "sp3", folder: f.repo });
		}
	});

	test("open tower twice runs no second tab.new, changes no store, and focuses the controller's pane in the same tab", async () => {
		const f = fixture();
		f.world.space("sp3", f.repo);
		shownIn(f, "sp3");
		await open(f.ctx, "tower");
		const stored = fs.readFileSync(paths(f.state, "sp3").store, "utf8");
		const tower = controllerOf(f, "sp3");
		f.world.shown = { space: "sp3", tab: f.world.spaces[0].tabs[1].id };
		f.world.calls.length = 0;
		await open(f.ctx, "tower");
		expect(f.world.did("tab.new")).toEqual([]);
		expect(f.world.did("tab.move")).toEqual([]);
		expect(fs.readFileSync(paths(f.state, "sp3").store, "utf8")).toBe(stored);
		expect(f.world.did("pane.focus").at(-1)).toEqual({ pane: `p-${tower.terminal}` });
		expect(f.world.shown).toEqual({ space: "sp3", tab: tower.tab, pane: `p-${tower.terminal}` });
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["tower", "1"]);
	});

	test("open tower with the tower tab closed makes it again once, with the restore path, and focuses the new tab's controller", async () => {
		const f = await staffed();
		const lost = controllerOf(f, "sp1");
		f.world.closeTab(lost.tab);
		f.world.calls.length = 0;
		await open(f.ctx, "tower");
		const tower = controllerOf(f, "sp1");
		expect(tower.tab).not.toBe(lost.tab);
		expect(f.world.did("tab.new")).toHaveLength(1);
		expect(f.world.did("pane.focus")).toEqual([{ pane: `p-${tower.terminal}` }]);
		expect(f.world.shown).toEqual({ space: "sp1", tab: tower.tab, pane: `p-${tower.terminal}` });
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["tower", "1"]);
	});

	test("open tower adopts a controller's tab that no store names", async () => {
		const f = fixture();
		const sp3 = f.world.space("sp3", f.repo);
		shownIn(f, "sp3");
		await f.world.run(["herdr-app", "do", "tab.new", JSON.stringify({ space: "sp3", name: "tower", folder: f.repo, argv: controllerArgv(f.install, f.state, "sp3", paths(f.state, "sp3"), false), focus: false })]);
		const orphan = sp3.tabs[1];
		f.clock.now += 5_000;
		f.world.calls.length = 0;
		await open(f.ctx, "tower");
		expect(f.world.did("tab.new")).toEqual([]);
		expect(controllerOf(f, "sp3")).toEqual({ terminal: orphan.terminals[0], tab: orphan.id, since: f.clock.now, launched: f.clock.now });
		expect(f.world.did("pane.focus")).toEqual([{ pane: `p-${orphan.terminals[0]}` }]);
		expect(f.world.shown).toEqual({ space: "sp3", tab: orphan.id, pane: `p-${orphan.terminals[0]}` });
		expect(fs.readFileSync(paths(f.state, "sp3").role, "utf8")).toContain("controller of alpha");
	});

	test("open tower with no workspace shown says it needs one, and runs nothing else", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		const error = await refused(open(f.ctx, "tower"));
		expect(error.message).toBe("open tower needs a workspace");
		expect(f.world.calls).toEqual([["herdr-app", "ls"]]);
		expect(fs.existsSync(paths(f.state, "sp1").dir)).toBe(false);
	});

	test("open tower in a workspace on another machine refuses it, with no store and no command beyond ls", async () => {
		const f = fixture();
		f.world.space("sp1", f.plain, f.plain, "m1");
		shownIn(f, "sp1");
		const error = await refused(open(f.ctx, "tower"));
		expect(error.message).toBe("a workspace on another machine gets no tower");
		expect(f.world.calls).toEqual([["herdr-app", "ls"]]);
		expect(fs.existsSync(paths(f.state, "sp1").dir)).toBe(false);
	});

	test("open tower in a folder git cannot read says so, makes no tab and no store", async () => {
		const f = fixture();
		f.world.space("sp1", f.plain);
		shownIn(f, "sp1");
		const dubious = `fatal: detected dubious ownership in repository at '${f.plain}'`;
		const run: Context["run"] = async (cmd, options) => (cmd[0] === "git" && options?.cwd === f.plain ? { code: 128, stdout: "", stderr: `${dubious}\nTo add an exception for this directory, call:` } : f.world.run(cmd, options));
		const error = await refused(open({ ...f.ctx, run }, "tower"));
		expect(error.message).toBe(`git cannot read ${f.plain}: ${dubious}`);
		expect(f.world.did("tab.new")).toEqual([]);
		expect(fs.existsSync(paths(f.state, "sp1").dir)).toBe(false);
	});

	test("a returned controller terminal that is a shell is taken up by open tower; one that runs an omp holds its conversation, and the next tower is not taken from it", async () => {
		const shell = returned();
		shownIn(shell.f, "sp7");
		await open(shell.f.ctx, "tower");
		expect([files(shell.f, "sp7"), files(shell.f, "sp1")]).toEqual([["sp1.jsonl"], []]);
		const omp = returned();
		omp.f.world.setState(omp.terminal, "live", "idle");
		shownIn(omp.f, "sp7");
		await open(omp.f.ctx, "tower");
		expect(load(paths(omp.f.state, "sp7"))).toMatchObject({ space: "sp7" });
		expect([files(omp.f, "sp7"), files(omp.f, "sp1")]).toEqual([[], ["sp1.jsonl"]]);
	});

	test("in a workspace with no tower the ticket board popup still opens, and opening it makes no tower", async () => {
		const f = fixture();
		f.world.space("sp3", f.repo);
		shownIn(f, "sp3");
		const opened: string[][] = [];
		const ctx: Context = {
			...f.ctx,
			run: async (cmd, options) => {
				if (cmd[0] === "herdr-app" && cmd[2] === "mod.open") {
					opened.push(cmd);
					return { code: 0, stdout: "{}", stderr: "" };
				}
				return f.world.run(cmd, options);
			},
		};
		await open(ctx, "tickets");
		expect(opened).toEqual([["herdr-app", "do", "mod.open", '{"name":"airport-tickets"}']]);
		expect(f.world.order()).toEqual([]);
		expect(f.world.ran("hc")).toEqual([]);
		expect(fs.existsSync(paths(f.state, "sp3").dir)).toBe(false);
	});

	test("a plain workspace keeps what works without a tower: the board popup opens, and the airport's commands refuse with this workspace has no tower yet", async () => {
		const f = fixture();
		const plain = f.world.space("sp3", f.repo);
		shownIn(f, "sp3");
		f.ctx.env = { ...f.ctx.env, AIRPORT_ROLE: "controller", HC_TERMINAL_ID: plain.tabs[0].terminals[0] };
		for (const [op, args] of [["status", {}], ["start", { flight: "a" }], ["send", { flight: "a", text: "hi" }]] as const) {
			await expect(runOp(op, args, f.ctx)).rejects.toThrow("this workspace has no tower yet");
		}
		const opened: string[][] = [];
		const ctx: Context = {
			...f.ctx,
			run: async (cmd, options) => {
				if (cmd[0] === "herdr-app" && cmd[2] === "mod.open") {
					opened.push(cmd);
					return { code: 0, stdout: "{}", stderr: "" };
				}
				return f.world.run(cmd, options);
			},
		};
		await open(ctx, "tickets");
		expect(opened).toEqual([["herdr-app", "do", "mod.open", '{"name":"airport-tickets"}']]);
		expect(fs.existsSync(paths(f.state, "sp3").dir)).toBe(false);
	});

	test("choose says the new workspace is not listed when herdr-app ls does not list it, and makes nothing", async () => {
		const f = fixture();
		f.world.space("sp3", f.repo);
		let hidden = "";
		const ctx: Context = {
			...f.ctx,
			run: async (cmd, options) => {
				const result = await f.world.run(cmd, options);
				if (cmd[0] === "herdr-app" && cmd[2] === "space.new") {
					const answer = JSON.parse(result.stdout) as { space: string };
					hidden = answer.space;
				}
				if (cmd[0] === "herdr-app" && cmd[1] === "ls" && hidden) {
					const body = JSON.parse(result.stdout) as { spaces: { id: string }[] };
					return { ...result, stdout: JSON.stringify({ ...body, spaces: body.spaces.filter(space => space.id !== hidden) }) };
				}
				return result;
			},
		};
		const error = await refused(choose(ctx, "yazi", f.repo, quitIn(f.plain)));
		expect(error.message).toBe(`the new workspace ${hidden} is not listed; the workspace ${hidden} was made without its tower: run airport open tower in it`);
		expect(hidden).not.toBe("");
		expect(f.world.did("tab.new")).toEqual([]);
		expect(fs.existsSync(path.join(f.state, "spaces"))).toBe(false);
	});

	test("among multiple proved earlier towers, open tower picks the newest controller and breaks ties by the id that sorts first", async () => {
		const newest = pair([2_000, 3_000], [true, false]);
		shownIn(newest, "sp7");
		await open(newest.ctx, "tower");
		expect([files(newest, "sp7"), files(newest, "sp2"), files(newest, "sp1")]).toEqual([["sp2.jsonl"], [], ["sp1.jsonl"]]);
		const tied = pair([2_000, 2_000], [false, true]);
		shownIn(tied, "sp7");
		await open(tied.ctx, "tower");
		expect([files(tied, "sp7"), files(tied, "sp1"), files(tied, "sp2")]).toEqual([["sp1.jsonl"], [], ["sp2.jsonl"]]);
	});

	test("a tower that exists stays: no chooser or open tower removes a store, a role file or a tab, listed or not", async () => {
		const f = fixture();
		three(f);
		await giveTowers(f.ctx, false);
		const kept = (): unknown[] => ["sp1", "sp2", "sp3"].map(id => [fs.readFileSync(paths(f.state, id).store, "utf8"), fs.readFileSync(paths(f.state, id).role, "utf8"), f.world.spaces.find(space => space.id === id)!.tabs.map(tab => tab.id)]);
		const before = kept();
		await open(f.ctx, "tower");
		await choose(f.ctx, "yazi", f.repo, quitIn(f.plain));
		expect(kept()).toEqual(before);
		f.world.spaces = f.world.spaces.filter(space => space.id !== "sp2");
		await open(f.ctx, "tower");
		for (const id of ["sp1", "sp2", "sp3"]) expect([id, fs.existsSync(paths(f.state, id).store), fs.existsSync(paths(f.state, id).role)]).toEqual([id, true, true]);
	});

	test("open tower runs no tab.new while the store's controller terminal is in a tab of the workspace, wherever that tab is, and a controller's tab that no store names is adopted, not made again", async () => {
		const f = await staffed();
		const tower = controllerOf(f, "sp1");
		f.world.calls.length = 0;
		await open(f.ctx, "tower");
		await open(f.ctx, "tower");
		expect(f.world.did("tab.new")).toEqual([]);
		await f.world.run(["herdr-app", "do", "tab.move", JSON.stringify({ id: tower.tab, index: 2 })]);
		f.world.calls.length = 0;
		await open(f.ctx, "tower");
		expect(f.world.did("tab.new")).toEqual([]);
		expect(f.world.did("tab.move")).toEqual([{ id: tower.tab, index: 1 }]);
		expect(f.world.spaces[0].tabs.filter(tab => tab.name === "tower")).toHaveLength(1);
		const adopting = fixture();
		adopting.world.space("sp3", adopting.repo);
		shownIn(adopting, "sp3");
		await adopting.world.run(["herdr-app", "do", "tab.new", JSON.stringify({ space: "sp3", name: "tower", folder: adopting.repo, argv: controllerArgv(adopting.install, adopting.state, "sp3", paths(adopting.state, "sp3"), false), focus: false })]);
		adopting.world.calls.length = 0;
		await open(adopting.ctx, "tower");
		expect(adopting.world.did("tab.new")).toEqual([]);
		expect(adopting.world.spaces[0].tabs.filter(tab => tab.name === "tower")).toHaveLength(1);
		expect(controllerOf(adopting, "sp3").tab).toBe(adopting.world.spaces[0].tabs[1].id);
	});

	test("choose and open tower give a tower to the made workspace and the shown one, and read or change no other workspace's store", async () => {
		const f = await staffed();
		const lost = controllerOf(f, "sp1");
		f.world.closeTab(lost.tab);
		const beside = f.world.space("sp2", f.plain);
		f.world.space("sp3", f.plain);
		shownIn(f, "sp3");
		const stored = fs.readFileSync(paths(f.state, "sp1").store, "utf8");
		const others = [...f.world.spaces[0].tabs.flatMap(tab => tab.terminals), lost.terminal, ...beside.tabs[0].terminals];
		f.world.calls.length = 0;
		await open(f.ctx, "tower");
		await choose(f.ctx, "yazi", f.plain, quitIn(f.repo));
		const made = f.world.spaces.at(-1)!.id;
		expect(f.world.did("tab.new").map(each => each.space)).toEqual(["sp3", made]);
		expect(f.world.calls.filter(call => call.some(arg => others.includes(arg)))).toEqual([]);
		expect(fs.readFileSync(paths(f.state, "sp1").store, "utf8")).toBe(stored);
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["1"]);
		expect(fs.existsSync(paths(f.state, "sp2").dir)).toBe(false);
	});

	test("every path that makes a tower for a workspace with no store takes up the earlier tower of its folder before the first launch, the proved tower first, never a tower of another folder, and the next when the first has nothing to give", async () => {
		// open tower with proof.
		const proved = returned();
		notesOf(proved.f, "sp1");
		shownIn(proved.f, "sp7");
		const atLaunch: unknown[] = [];
		proved.f.world.before = cmd => {
			if (cmd[0] === "herdr-app" && cmd[2] === "tab.new") atLaunch.push([files(proved.f, "sp7"), entries(proved.f, "sp7"), rows(proved.f)]);
		};
		await open(proved.f.ctx, "tower");
		expect(atLaunch).toEqual([[["sp1.jsonl"], ENTRIES, ROW("sp7")]]);
		expect([files(proved.f, "sp1"), entries(proved.f, "sp1")]).toEqual([[], []]);
		// A chooser.
		const chosen = fixture();
		chosen.world.space("sp3", chosen.plain);
		earlierTower(chosen, "sp0", "t3", 2_000);
		notesOf(chosen, "sp0");
		await choose(chosen.ctx, "yazi", chosen.plain, quitIn(chosen.repo));
		const made = chosen.world.spaces.at(-1)!.id;
		expect([files(chosen, made), entries(chosen, made), rows(chosen)]).toEqual([["sp0.jsonl"], ENTRIES, ROW(made)]);
		// The tower named is tried first, ahead of the folder rank; one of another folder is never taken up, named or not.
		const named = fixture();
		named.world.space("sp3", named.repo);
		earlierTower(named, "sp1", "t8", 2_000);
		earlierTower(named, "sp2", "t9", 1_000, { spaceFolder: named.plain });
		const first = await listing(named);
		expect(await ensureController(named.ctx, first.spaces[0], false, first.listed, "sp2")).toBe("created");
		expect([files(named, "sp3"), files(named, "sp2"), files(named, "sp1")]).toEqual([["sp2.jsonl"], [], ["sp1.jsonl"]]);
		const elsewhere = fixture();
		elsewhere.world.space("sp3", elsewhere.repo);
		earlierTower(elsewhere, "sp2", "t9", 1_000, { folder: elsewhere.plain });
		const second = await listing(elsewhere);
		expect(await ensureController(elsewhere.ctx, second.spaces[0], false, second.listed, "sp2")).toBe("created");
		expect([files(elsewhere, "sp3"), files(elsewhere, "sp2")]).toEqual([[], ["sp2.jsonl"]]);
		const away = fixture();
		const held = away.world.space("sp7", away.repo);
		earlierTower(away, "sp1", held.tabs[0].terminals[0], 2_000, { folder: away.plain });
		shownIn(away, "sp7");
		await open(away.ctx, "tower");
		expect([files(away, "sp7"), files(away, "sp1")]).toEqual([[], ["sp1.jsonl"]]);
		// The proved tower has nothing to give, or holds its session in an omp: the next in the order is tried.
		const nothing = fixture();
		const holder = nothing.world.space("sp7", nothing.repo);
		earlierTower(nothing, "sp1", holder.tabs[0].terminals[0], 2_000, { session: false });
		earlierTower(nothing, "sp2", "t9", 1_000);
		shownIn(nothing, "sp7");
		await open(nothing.ctx, "tower");
		expect([files(nothing, "sp7"), files(nothing, "sp2"), files(nothing, "sp1")]).toEqual([["sp2.jsonl"], [], []]);
		const busy = returned();
		busy.f.world.setState(busy.terminal, "live", "working");
		earlierTower(busy.f, "sp2", "t9", 1_000);
		shownIn(busy.f, "sp7");
		await open(busy.f.ctx, "tower");
		expect([files(busy.f, "sp7"), files(busy.f, "sp2"), files(busy.f, "sp1")]).toEqual([["sp2.jsonl"], [], ["sp1.jsonl"]]);
	});

	test("a reused terminal address made after an earlier tower's since, or an unreadable proof, is not proved for open tower", async () => {
		// Reused address: createdMs > since means the terminal is not the earlier tower's controller, so a plain folder stays plain omp.
		const reused = fixture();
		const reusedSpace = reused.world.space("sp7", reused.plain);
		const reusedTerminal = reusedSpace.tabs[0].terminals[0];
		earlierTower(reused, "sp1", reusedTerminal, 2_000, { folder: reused.plain });
		reused.world.terminal(reusedTerminal).createdMs = 2_500;
		shownIn(reused, "sp7");
		const reusedReply = await open(reused.ctx, "tower");
		expect(reusedReply).toContain("is plain omp, not an airport");
		expect(load(paths(reused.state, "sp7"))).toBeUndefined();
		expect(files(reused, "sp1")).toEqual(["sp1.jsonl"]);

		// Unreadable proof: hc get failing on the earlier tower's terminal is no proof and throws no error.
		const unreadable = fixture();
		const unreadableSpace = unreadable.world.space("sp8", unreadable.plain);
		const unreadableTerminal = unreadableSpace.tabs[0].terminals[0];
		earlierTower(unreadable, "sp1", unreadableTerminal, 2_000, { folder: unreadable.plain });
		unreadable.world.failHc("get", "not_found");
		shownIn(unreadable, "sp8");
		const unreadableReply = await open(unreadable.ctx, "tower");
		expect(unreadableReply).toContain("is plain omp, not an airport");
		expect(load(paths(unreadable.state, "sp8"))).toBeUndefined();
		expect(files(unreadable, "sp1")).toEqual(["sp1.jsonl"]);
	});

	test("two concurrent open tower calls on one workspace serialize under tower.lock and create one tower tab and one controller", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		shownIn(f, "sp1");
		const gate = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		const ctx: Context = {
			...f.ctx,
			run: async (cmd, opts) => {
				if (cmd[0] === "herdr-app" && cmd[1] === "do" && cmd[2] === "tab.new") {
					reached.resolve();
					await gate.promise;
				}
				return f.ctx.run(cmd, opts);
			},
			sleep: async () => {
				gate.resolve();
				await Promise.resolve();
			},
		};
		const first = open(ctx, "tower");
		await reached.promise;
		const second = open(ctx, "tower");
		await Promise.all([first, second]);
		expect(f.world.did("tab.new")).toHaveLength(1);
		expect(f.world.spaces[0].tabs.filter(tab => tab.name === "tower")).toHaveLength(1);
		expect(controllerOf(f, "sp1").terminal).toBeTruthy();
	});

	test("a listed workspace's controller terminal or a terminal answer with no created_ms gives no proof for open tower", async () => {
		// Listed workspace: even if another workspace holds its controller address, open tower does not take it up.
		const listed = fixture();
		const alive = listed.world.space("sp1", listed.plain);
		const aliveTerminal = alive.tabs[0].terminals[0];
		earlierTower(listed, "sp1", aliveTerminal, 2_000, { folder: listed.plain });
		const newcomer = listed.world.space("sp7", listed.plain);
		newcomer.tabs[0].terminals = [aliveTerminal];
		shownIn(listed, "sp7");
		const listedReply = await open(listed.ctx, "tower");
		expect(listedReply).toContain("is plain omp, not an airport");
		expect(load(paths(listed.state, "sp7"))).toBeUndefined();
		expect(files(listed, "sp1")).toEqual(["sp1.jsonl"]);

		// Missing created_ms: hc get without created_ms gives no proof.
		const missing = fixture();
		const missingSpace = missing.world.space("sp8", missing.plain);
		const missingTerminal = missingSpace.tabs[0].terminals[0];
		earlierTower(missing, "sp1", missingTerminal, 2_000, { folder: missing.plain });
		delete (missing.world.terminal(missingTerminal) as { createdMs?: number }).createdMs;
		shownIn(missing, "sp8");
		const missingReply = await open(missing.ctx, "tower");
		expect(missingReply).toContain("is plain omp, not an airport");
		expect(load(paths(missing.state, "sp8"))).toBeUndefined();
		expect(files(missing, "sp1")).toEqual(["sp1.jsonl"]);
	});

	test("open tower re-syncs a stale layouts/airport.json from layouts/main.json", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		shownIn(f, "sp1");
		const layouts = path.join(path.dirname(f.install), "layouts");
		fs.mkdirSync(layouts, { recursive: true });
		fs.writeFileSync(path.join(layouts, "main.json"), JSON.stringify({ id: "root", type: "row", theme: "fresh", children: [{ id: "work", type: "column", children: [] }] }));
		fs.writeFileSync(path.join(layouts, "airport.json"), JSON.stringify({ id: "root", type: "row", theme: "stale", cloned_from: "main", children: [{ id: "work", type: "column", children: [] }] }));
		await open(f.ctx, "tower");
		const synced = JSON.parse(fs.readFileSync(path.join(layouts, "airport.json"), "utf8")) as { theme?: string; cloned_from?: string };
		expect(synced.theme).toBe("fresh");
		expect(synced.cloned_from).toBe("main");
	});

	test("tower.lock refreshes its mtime while a holder works past the stale time, and is taken after release or without refresh", async () => {
		const f = fixture();
		const staleMs = 80;
		const refreshMs = 20;
		// Exercises real filesystem mtime refresh via fs.utimesSync against tryLock's Date.now() check.
		await withTowerLock(
			f.ctx,
			async () => {
				await Bun.sleep(staleMs + 50);
				expect(takeTowerLock(f.ctx, staleMs)).toBeUndefined();
			},
			{ staleMs, refreshMs },
		);
		// After release, a second taker acquires the lock immediately.
		const afterRelease = takeTowerLock(f.ctx, staleMs);
		expect(afterRelease).toBeDefined();
		afterRelease!.release();
		// Without refresh (a dead holder), a lock older than staleMs is taken over.
		const abandoned = takeTowerLock(f.ctx, staleMs);
		expect(abandoned).toBeDefined();
		const old = new Date(Date.now() - staleMs - 50);
		fs.utimesSync(abandoned!.dir, old, old);
		const takenOver = takeTowerLock(f.ctx, staleMs);
		expect(takenOver).toBeDefined();
		takenOver!.release();
	});

});
