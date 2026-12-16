import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { choose, open } from "../../tower/open.ts";
import { ensureController } from "../../tower/tower-tab.ts";
import { controllerArgv } from "../../tower/controller-command.ts";
import { tick } from "../../tower/tick.ts";
import { runOp } from "../../flights/ops.ts";
import { type Context } from "../../../core/host/run.ts";
import { load, paths } from "../../../core/store/store.ts";
import { addFlight, type Fixture, fixture, gitSandbox, giveTowers, launchLine, lose, staffed, controllerOf, three } from "../../../testing/world.ts";
import { modPaneOf, lockOf, files, entries, rows, ENTRIES, ROW, quitIn, refused, shownIn, app, listing, earlierTower, notesOf, returned, pair } from "../../../testing/tower.ts";

gitSandbox();

describe("towers only where asked", () => {
	test("a workspace made with Cmd-N stays plain, on a boot tick and on a later one", async () => {
		const f = await staffed();
		const terminal = f.world.space("sp2", f.plain).tabs[0].terminals[0];
		f.world.calls.length = 0;
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.calls).toEqual([["herdr-app", "ls"]]);
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.calls.filter(call => call.includes(terminal))).toEqual([]);
		expect(f.world.order()).toEqual([]);
		expect(f.world.spaces[1].tabs.map(tab => tab.name)).toEqual(["1"]);
		expect(fs.existsSync(paths(f.state, "sp2").dir)).toBe(false);
	});

	test("a workspace at ~ beside a left-over ~ tower stays plain, and the left-over tower keeps its conversation", async () => {
		const f = fixture();
		earlierTower(f, "sp0", "t3", 2_000, { folder: f.userHome, label: "~" });
		f.world.space("sp9", f.userHome);
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.calls).toEqual([["herdr-app", "ls"]]);
		expect(fs.existsSync(paths(f.state, "sp9").dir)).toBe(false);
		expect(files(f, "sp0")).toEqual(["sp0.jsonl"]);
	});

	test("a workspace that returns with the controller's terminal gets its tower and takes up the earlier tower's conversation", async () => {
		const { f, terminal } = returned();
		expect(await tick(f.ctx, true)).toEqual({ created: ["sp7"], errors: [], active: false });
		expect(f.world.did("tab.new")).toEqual([{ space: "sp7", name: "tower", folder: f.repo, argv: controllerArgv(f.install, f.state, "sp7", paths(f.state, "sp7"), false), focus: false }]);
		const tab = f.world.spaces[0].tabs[0];
		expect(tab.name).toBe("tower");
		expect(controllerOf(f, "sp7")).toEqual({ terminal: tab.terminals[0], tab: tab.id, since: f.clock.now, launched: f.clock.now, inboxPane: modPaneOf(f, tab.id) });
		expect(tab.terminals[0]).not.toBe(terminal);
		expect([files(f, "sp7"), files(f, "sp1")]).toEqual([["sp1.jsonl"], []]);
		expect(fs.readFileSync(path.join(paths(f.state, "sp7").ompSessions, "sp1.jsonl"), "utf8")).toBe("the conversation of sp1");
	});

	test("the same address made later is no proof; one made no later than the controller was recorded is", async () => {
		const { f, terminal } = returned();
		f.world.terminal(terminal).createdMs = 2_500;
		f.world.calls.length = 0;
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.calls).toEqual([["herdr-app", "ls"], ["hc", "get", terminal, "--json"]]);
		expect(fs.existsSync(paths(f.state, "sp7").dir)).toBe(false);
		expect(files(f, "sp1")).toEqual(["sp1.jsonl"]);
		f.world.terminal(terminal).createdMs = 2_000;
		expect(await tick(f.ctx, true)).toEqual({ created: ["sp7"], errors: [], active: false });
		expect([files(f, "sp7"), files(f, "sp1")]).toEqual([["sp1.jsonl"], []]);
	});

	test("a proof that cannot be read is no proof and no error line: hc get failing with not_found, or an answer with no created_ms", async () => {
		const variants: [string, (f: Fixture, terminal: string) => void][] = [
			["hc get answers not_found", (f, terminal) => f.world.failHc("get", "not_found", "gone", terminal)],
			["the answer has no created_ms", (f, terminal) => {
				delete f.world.terminal(terminal).createdMs;
			}],
		];
		for (const [name, script] of variants) {
			const { f, terminal } = returned();
			script(f, terminal);
			f.world.calls.length = 0;
			expect([name, await tick(f.ctx, true)]).toEqual([name, { created: [], errors: [], active: false }]);
			expect([name, f.world.calls]).toEqual([name, [["herdr-app", "ls"], ["hc", "get", terminal, "--json"]]]);
			expect([name, fs.existsSync(paths(f.state, "sp7").dir), files(f, "sp1")]).toEqual([name, false, ["sp1.jsonl"]]);
		}
	});

	test("an earlier tower whose workspace is still listed gives no proof, and no hc get is run", async () => {
		const { f, terminal } = returned();
		f.world.space("sp1", f.repo);
		f.world.calls.length = 0;
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.calls).toEqual([["herdr-app", "ls"]]);
		// A boot tick restores the listed tower's lost tab, and still leaves the workspace that holds the terminal plain.
		const boot = await tick(f.ctx, true);
		expect(boot.created).not.toContain("sp7");
		expect(f.world.calls.filter(call => call.includes(terminal))).toEqual([]);
		expect(fs.existsSync(paths(f.state, "sp7").dir)).toBe(false);
		expect(files(f, "sp1")).toEqual(["sp1.jsonl"]);
	});

	test("two earlier towers named by terminals of one workspace: the newer controller's tower is taken up, whatever its folder rank, and the other keeps its sessions", async () => {
		const f = pair([2_000, 3_000], [true, false]);
		expect(await tick(f.ctx, true)).toEqual({ created: ["sp7"], errors: [], active: false });
		expect([files(f, "sp7"), files(f, "sp2"), files(f, "sp1")]).toEqual([["sp2.jsonl"], [], ["sp1.jsonl"]]);
	});

	test("a chooser's workspace gets its own tower, shown, and no other workspace is read", async () => {
		const f = fixture();
		const sp3 = f.world.space("sp3", f.repo);
		shownIn(f, "sp3");
		await choose(f.ctx, "yazi", f.repo, quitIn(f.linked));
		const made = f.world.spaces.find(space => space.id !== "sp3")!;
		expect(app(f)).toEqual(["space.new", "ls", "tab.new", "tab.move", "ls", "pane.split", "pane.split", "ls", "pane.focus"]);
		expect(f.world.did("space.new")).toEqual([{ folder: f.linked }]);
		const tower = controllerOf(f, made.id);
		expect(f.world.did("tab.new")).toEqual([{ space: made.id, name: "tower", folder: f.repo, argv: controllerArgv(f.install, f.state, made.id, paths(f.state, made.id), false), focus: false }]);
		expect(f.world.did("tab.move")).toEqual([{ id: tower.tab, index: 1 }]);
		expect(f.world.did("pane.focus")).toEqual([{ pane: `p-${tower.terminal}` }]);
		expect(f.world.shown).toEqual({ space: made.id, tab: tower.tab, pane: `p-${tower.terminal}` });
		expect([made.tabs.map(tab => tab.name), tower.inboxPane]).toEqual([["tower", "1"], modPaneOf(f, tower.tab)]);
		expect(f.world.treeOf(tower.tab)).toMatchObject({ kind: "column", children: [{ kind: "row", children: [{ terminal: tower.terminal }, { kind: "mod", pane: tower.inboxPane }] }, { kind: "terminal" }] });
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
			expect([controller, app(f)]).toEqual([controller, ["ls", "tab.new", "tab.move", "ls", "pane.split", "pane.split", "ls", "pane.focus"]]);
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

	test("open tower adopts a controller's tab that no store names, where a plain tick leaves the workspace alone", async () => {
		const f = fixture();
		const sp3 = f.world.space("sp3", f.repo);
		shownIn(f, "sp3");
		await f.world.run(["herdr-app", "do", "tab.new", JSON.stringify({ space: "sp3", name: "tower", folder: f.repo, argv: controllerArgv(f.install, f.state, "sp3", paths(f.state, "sp3"), false), focus: false })]);
		const orphan = sp3.tabs[1];
		for (const boot of [false, true]) {
			f.world.calls.length = 0;
			expect(await tick(f.ctx, boot)).toEqual({ created: [], errors: [], active: false });
			expect(f.world.calls).toEqual([["herdr-app", "ls"]]);
		}
		expect(fs.existsSync(paths(f.state, "sp3").dir)).toBe(false);
		f.clock.now += 5_000;
		f.world.calls.length = 0;
		await open(f.ctx, "tower");
		expect(f.world.did("tab.new")).toEqual([]);
		expect(controllerOf(f, "sp3")).toEqual({ terminal: orphan.terminals[0], tab: orphan.id, since: f.clock.now, launched: f.clock.now, inboxPane: modPaneOf(f, orphan.id) });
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

	test("open tower in a folder git cannot read says so, makes no tab and no store, and releases the lock", async () => {
		const f = fixture();
		f.world.space("sp1", f.plain);
		shownIn(f, "sp1");
		const dubious = `fatal: detected dubious ownership in repository at '${f.plain}'`;
		const run: Context["run"] = async (cmd, options) => (cmd[0] === "git" && options?.cwd === f.plain ? { code: 128, stdout: "", stderr: `${dubious}\nTo add an exception for this directory, call:` } : f.world.run(cmd, options));
		const error = await refused(open({ ...f.ctx, run }, "tower"));
		expect(error.message).toBe(`git cannot read ${f.plain}: ${dubious}`);
		expect(f.world.did("tab.new")).toEqual([]);
		expect(fs.existsSync(paths(f.state, "sp1").dir)).toBe(false);
		expect(fs.existsSync(lockOf(f))).toBe(false);
	});

	test("open tower waits for a held tick lock in steps of 500 ms through ctx.sleep, makes nothing meanwhile, and goes on when the lock frees", async () => {
		const f = fixture();
		f.world.space("sp3", f.repo);
		shownIn(f, "sp3");
		fs.mkdirSync(lockOf(f), { recursive: true });
		const slept: number[] = [];
		const madeWhileWaiting: number[] = [];
		const ctx: Context = {
			...f.ctx,
			sleep: async ms => {
				slept.push(ms);
				madeWhileWaiting.push(f.world.did("tab.new").length);
				f.clock.now += ms;
				if (slept.length === 3) fs.rmSync(lockOf(f), { recursive: true });
			},
		};
		await open(ctx, "tower");
		expect(slept).toEqual([500, 500, 500]);
		expect(madeWhileWaiting).toEqual([0, 0, 0]);
		expect(f.world.did("tab.new")).toHaveLength(1);
		expect(f.world.shown).toEqual({ space: "sp3", tab: controllerOf(f, "sp3").tab, pane: `p-${controllerOf(f, "sp3").terminal}` });
		expect(fs.existsSync(lockOf(f))).toBe(false);
	});

	test("open tower gives up after 60 s of ctx.now() with a lock that stays held, makes nothing, and leaves the other's lock", async () => {
		const f = fixture();
		f.world.space("sp3", f.repo);
		shownIn(f, "sp3");
		fs.mkdirSync(lockOf(f), { recursive: true });
		const slept: number[] = [];
		const ctx: Context = {
			...f.ctx,
			sleep: async ms => {
				slept.push(ms);
				f.clock.now += ms;
			},
		};
		const began = f.clock.now;
		const error = await refused(open(ctx, "tower"));
		expect(error.message).toBe("a tick is running: try again in a moment");
		expect(slept.length).toBeGreaterThan(0);
		expect(slept.filter(ms => ms !== 500)).toEqual([]);
		expect(f.clock.now - began).toBeGreaterThanOrEqual(60_000);
		expect(f.clock.now - began).toBeLessThanOrEqual(60_500);
		expect(f.world.did("tab.new")).toEqual([]);
		expect(fs.existsSync(paths(f.state, "sp3").dir)).toBe(false);
		expect(fs.existsSync(lockOf(f))).toBe(true);
	});

	test("a restart restores a tower whose tab was lost, and a later tick with no live flight does not", async () => {
		const f = await staffed();
		f.world.closeTab(controllerOf(f, "sp1").tab);
		f.world.calls.length = 0;
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.did("tab.new")).toEqual([]);
		expect(await tick(f.ctx, true)).toEqual({ created: ["sp1"], errors: [], active: false });
		expect(f.world.did("tab.new")).toHaveLength(1);
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.did("tab.new")).toHaveLength(1);
	});

	test("a returned controller terminal that is a shell is taken up; one that runs an omp holds its conversation, and the next tower is not taken from it", async () => {
		const shell = returned();
		expect(await tick(shell.f.ctx, true)).toEqual({ created: ["sp7"], errors: [], active: false });
		expect([files(shell.f, "sp7"), files(shell.f, "sp1")]).toEqual([["sp1.jsonl"], []]);
		const omp = returned();
		omp.f.world.setState(omp.terminal, "live", "idle");
		expect(await tick(omp.f.ctx, true)).toEqual({ created: ["sp7"], errors: [], active: false });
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
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false });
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

	test("the tick's JSON has the keys it has always had: created, errors and active, and skipped or failed when it was", async () => {
		const f = fixture();
		three(f);
		expect(Object.keys(await tick(f.ctx, false)).sort()).toEqual(["active", "created", "errors"]);
		f.world.fail.set("ls", "no Herdr window");
		expect(Object.keys(await tick(f.ctx, false)).sort()).toEqual(["active", "created", "errors", "failed"]);
		f.world.fail.delete("ls");
		fs.mkdirSync(path.join(f.state, "tick.lock"), { recursive: true });
		expect(Object.keys(await tick(f.ctx, false)).sort()).toEqual(["active", "created", "errors", "skipped"]);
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
		expect(fs.existsSync(lockOf(f))).toBe(false);
	});

	test("a tick makes no tab, store, role file, terminal or session for a workspace with no store, for any folder, boot or not, and with a store of another workspace on the same folder", async () => {
		const f = fixture();
		three(f);
		f.world.space("sp4", f.userHome);
		earlierTower(f, "sp0", "t3", 2_000);
		for (const boot of [true, false, true]) {
			expect(await tick(f.ctx, boot)).toEqual({ created: [], errors: [], active: false });
		}
		expect(f.world.order()).toEqual([]);
		expect(f.world.ran("hc")).toEqual([]);
		for (const id of ["sp1", "sp2", "sp3", "sp4"]) expect(fs.existsSync(paths(f.state, id).dir)).toBe(false);
		expect(f.world.spaces.map(space => space.tabs.map(tab => tab.name))).toEqual([["1"], ["1"], ["1"], ["1"]]);
		expect(fs.readdirSync(path.join(f.state, "spaces"))).toEqual(["sp0"]);
		expect(files(f, "sp0")).toEqual(["sp0.jsonl"]);
	});

	test("a tick over a workspace with no store runs the one herdr-app ls and an hc get of each address in it that is an unlisted tower's controller terminal, and nothing else about it", async () => {
		const f = fixture();
		const space = f.world.space("sp7", f.repo);
		const first = space.tabs[0].terminals[0];
		const second = f.world.shell(f.repo);
		const bystander = f.world.shell(f.repo);
		space.tabs.push({ id: "tb-second", name: "2", terminals: [second, bystander] });
		for (const address of [first, second]) f.world.terminal(address).createdMs = 5_000;
		earlierTower(f, "sp1", first, 2_000);
		earlierTower(f, "sp2", second, 3_000);
		for (const boot of [false, true]) {
			f.world.calls.length = 0;
			expect(await tick(f.ctx, boot)).toEqual({ created: [], errors: [], active: false });
			expect(f.world.calls[0]).toEqual(["herdr-app", "ls"]);
			expect(f.world.calls.slice(1).map(call => call.join(" ")).sort()).toEqual([`hc get ${first} --json`, `hc get ${second} --json`].sort());
		}
	});

	test("a workspace with a store goes through ensureController as before: a boot tick or a live flight restores a lost tab, a controller at its shell is restarted after 60 s, and a store that cannot be read is reported", async () => {
		const f = fixture();
		three(f);
		await giveTowers(f.ctx, false);
		f.world.closeTab(controllerOf(f, "sp1").tab);
		f.world.calls.length = 0;
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.did("tab.new")).toEqual([]);
		expect(await tick(f.ctx, true)).toEqual({ created: ["sp1"], errors: [], active: false });
		addFlight(f, "a", {}, "sp2");
		f.world.closeTab(controllerOf(f, "sp2").tab);
		expect(await tick(f.ctx, false)).toEqual({ created: ["sp2"], errors: [], active: false });
		lose(f, "sp3");
		f.clock.now += 60_001;
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false, pending: true });
		expect(f.world.sent()).toEqual([["hc", "send", "--json", controllerOf(f, "sp3").terminal, launchLine(f, "sp3")]]);
		fs.writeFileSync(paths(f.state, "sp1").store, "{");
		expect((await tick(f.ctx, false)).errors).toEqual([`sp1: tower store is unreadable: ${paths(f.state, "sp1").store}`]);
	});

	test("the proof is the controller's terminal of an unlisted store held in a tab of the workspace and made no later than the controller was recorded; of several the newest controller's tower is the earlier one, and equal times go to the id that sorts first", async () => {
		// The workspace that holds the terminal is proved; one beside it is not.
		const beside = returned();
		beside.f.world.space("sp8", beside.f.plain);
		expect(await tick(beside.f.ctx, true)).toEqual({ created: ["sp7"], errors: [], active: false });
		expect(fs.existsSync(paths(beside.f.state, "sp8").dir)).toBe(false);
		// A creation time that is later than `since`, a text or none at all is no proof and no error line.
		for (const created of [2_001, "1500", null]) {
			const { f, terminal } = returned();
			f.world.terminal(terminal).createdMs = created as number;
			expect([created, await tick(f.ctx, true)]).toEqual([created, { created: [], errors: [], active: false }]);
		}
		// A workspace whose own store cannot be read is reported and left, and no proof is read for it.
		const broken = returned();
		const own = paths(broken.f.state, "sp7");
		fs.mkdirSync(own.dir, { recursive: true });
		fs.writeFileSync(own.store, "{");
		expect(await tick(broken.f.ctx, true)).toEqual({ created: [], errors: [`sp7: tower store is unreadable: ${own.store}`], active: false });
		expect(fs.readFileSync(own.store, "utf8")).toBe("{");
		expect(broken.f.world.calls.filter(call => call.includes(broken.terminal))).toEqual([]);
		// The newest controller wins although the other tower ranks first by its folder; equal times go to the first id although the other ranks first.
		const newest = pair([2_000, 3_000], [true, false]);
		await tick(newest.ctx, true);
		expect([files(newest, "sp7"), files(newest, "sp2"), files(newest, "sp1")]).toEqual([["sp2.jsonl"], [], ["sp1.jsonl"]]);
		const tied = pair([2_000, 2_000], [false, true]);
		await tick(tied.ctx, true);
		expect([files(tied, "sp7"), files(tied, "sp1"), files(tied, "sp2")]).toEqual([["sp1.jsonl"], [], ["sp2.jsonl"]]);
	});

	test("a tower that exists stays: no tick, chooser or open tower removes a store, a role file or a tab, listed or not", async () => {
		const f = fixture();
		three(f);
		await giveTowers(f.ctx, false);
		const kept = (): unknown[] => ["sp1", "sp2", "sp3"].map(id => [fs.readFileSync(paths(f.state, id).store, "utf8"), fs.readFileSync(paths(f.state, id).role, "utf8"), f.world.spaces.find(space => space.id === id)!.tabs.map(tab => tab.id)]);
		const before = kept();
		await tick(f.ctx, false);
		await tick(f.ctx, true);
		await open(f.ctx, "tower");
		await choose(f.ctx, "yazi", f.repo, quitIn(f.plain));
		expect(kept()).toEqual(before);
		f.world.spaces = f.world.spaces.filter(space => space.id !== "sp2");
		await tick(f.ctx, false);
		await tick(f.ctx, true);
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
		// A tick with proof.
		const proved = returned();
		notesOf(proved.f, "sp1");
		const atLaunch: unknown[] = [];
		proved.f.world.before = cmd => {
			if (cmd[0] === "herdr-app" && cmd[2] === "tab.new") atLaunch.push([files(proved.f, "sp7"), entries(proved.f, "sp7"), rows(proved.f)]);
		};
		expect(await tick(proved.f.ctx, true)).toEqual({ created: ["sp7"], errors: [], active: false });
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
		expect(await tick(away.ctx, true)).toEqual({ created: ["sp7"], errors: [], active: false });
		expect([files(away, "sp7"), files(away, "sp1")]).toEqual([[], ["sp1.jsonl"]]);
		// The proved tower has nothing to give, or holds its session in an omp: the next in the order is tried.
		const nothing = fixture();
		const holder = nothing.world.space("sp7", nothing.repo);
		earlierTower(nothing, "sp1", holder.tabs[0].terminals[0], 2_000, { session: false });
		earlierTower(nothing, "sp2", "t9", 1_000);
		expect(await tick(nothing.ctx, true)).toEqual({ created: ["sp7"], errors: [], active: false });
		expect([files(nothing, "sp7"), files(nothing, "sp2"), files(nothing, "sp1")]).toEqual([["sp2.jsonl"], [], []]);
		const busy = returned();
		busy.f.world.setState(busy.terminal, "live", "working");
		earlierTower(busy.f, "sp2", "t9", 1_000);
		expect(await tick(busy.f.ctx, true)).toEqual({ created: ["sp7"], errors: [], active: false });
		expect([files(busy.f, "sp7"), files(busy.f, "sp2"), files(busy.f, "sp1")]).toEqual([["sp2.jsonl"], [], ["sp1.jsonl"]]);
	});

});
