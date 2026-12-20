import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { controllerArgv } from "../../tower/controller-command.ts";
import { open } from "../../tower/open.ts";
import { CONTROLLER_STARTING_MS, ensureController } from "../../tower/tower-tab.ts";
import { type Context } from "../../../core/host/run.ts";
import { load, paths, update } from "../../../core/store/store.ts";
import { addFlight, fixture, gitSandbox, IN_REPO, flight, launchLine, lose, NO_REPO, controllerOf, three } from "../../../testing/world.ts";
import { giveTowers, staffed } from "../../../testing/program-world.ts";

gitSandbox();

describe("the tower tab", () => {
	test("giveTowers gives every local workspace a tower tab, first, without showing it: nothing is selected and the shown tab stays", async () => {
		const f = fixture();
		three(f);
		const shown = { ...f.world.shown };
		const created = await giveTowers(f.ctx, false);
		expect(created).toEqual(["sp1", "sp2", "sp3"]);
		const made = f.world.did("tab.new");
		expect(made.map(a => [a.space, a.name, a.folder, a.focus])).toEqual([
			["sp1", "tower", f.repo, false],
			["sp2", "tower", f.repo, false],
			["sp3", "tower", f.plain, false],
		]);
		for (const [index, id] of ["sp1", "sp2", "sp3"].entries()) expect(made[index].argv).toEqual(controllerArgv(f.install, f.state, id, paths(f.state, id), false));
		expect(f.world.spaces.map(space => space.tabs.map(tab => tab.name))).toEqual([
			["tower", "1"],
			["tower", "1"],
			["tower", "1"],
		]);
		expect(f.world.did("tab.move")).toEqual(f.world.spaces.map(space => ({ id: space.tabs[0].id, index: 1 })));
		expect([f.world.did("space.select"), f.world.did("tab.select"), f.world.did("pane.focus")]).toEqual([[], [], []]);
		expect(f.world.shown).toEqual(shown);
		expect(f.world.sent()).toEqual([]);
	});

	test("a new tower's store records the controller, and its role file is filled in", async () => {
		const f = fixture();
		three(f);
		await giveTowers(f.ctx, false);
		const p = paths(f.state, "sp1");
		const tab = f.world.spaces[0].tabs[0];
		expect(load(p)).toEqual({
			version: 2,
			space: "sp1",
			label: "alpha",
			folder: f.repo,
			spaceFolder: f.repo,
			repo: { key: path.join(f.repo, ".git"), label: "alpha", main: f.repo },
			controller: { terminal: tab.terminals[0], tab: tab.id, since: 1_000_000, launched: 1_000_000 },
			flights: [],
		});
		expect(fs.readFileSync(p.role, "utf8")).toBe(`controller of alpha\n${IN_REPO}\n`);
		const plain = load(paths(f.state, "sp3"));
		expect(plain).toMatchObject({ label: "plain", folder: f.plain });
		expect(plain?.repo).toBeUndefined();
		expect(fs.readFileSync(paths(f.state, "sp3").role, "utf8")).toBe(`controller of plain\n${NO_REPO}\n`);
	});

	test("a workspace's first store is written as version 2 with an empty flights list", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		await giveTowers(f.ctx, false);
		const stored = JSON.parse(fs.readFileSync(paths(f.state, "sp1").store, "utf8"));
		expect(stored.version).toBe(2);
		expect(stored.flights).toEqual([]);
	});

	test("a controller's tab and the line typed into its own shell both start with the env words for its role, home and workspace", async () => {
		const f = await staffed();
		const env = ["env", "AIRPORT_ROLE=controller", `AIRPORT_HOME=${f.state}`, "AIRPORT_SPACE=sp1"];
		expect((f.world.did("tab.new")[0].argv as string[]).slice(0, 4)).toEqual(env);
		lose(f, "sp1");
		f.clock.now += CONTROLLER_STARTING_MS;
		await giveTowers(f.ctx, true);
		expect(f.world.sent()).toHaveLength(1);
		expect(f.world.sent()[0][4]).toStartWith(`${env.join(" ")} `);
	});

	test("the line typed into a controller's shell is quoted for the shell where a word has a space", async () => {
		const f = fixture();
		const spaced = path.join(path.dirname(f.state), "state dir");
		fs.mkdirSync(f.state, { recursive: true });
		fs.renameSync(f.state, spaced);
		f.state = spaced;
		f.ctx.home = spaced;
		f.world.space("sp1", f.repo);
		await giveTowers(f.ctx, false);
		lose(f, "sp1");
		f.clock.now += CONTROLLER_STARTING_MS;
		await giveTowers(f.ctx, true);
		expect(f.world.sent()).toHaveLength(1);
		expect(f.world.sent()[0][4]).toStartWith(`env AIRPORT_ROLE=controller 'AIRPORT_HOME=${spaced}' AIRPORT_SPACE=sp1 `);
		expect(f.world.sent()[0][4]).toContain(`'--system-prompt-template=${paths(spaced, "sp1").role}'`);
	});

	test("a workspace at the home folder gets a controller started with --allow-home", async () => {
		const f = fixture();
		f.world.space("sp1", f.userHome);
		await giveTowers(f.ctx, false);
		expect(f.world.did("tab.new")).toEqual([{ space: "sp1", name: "tower", folder: f.userHome, argv: controllerArgv(f.install, f.state, "sp1", paths(f.state, "sp1"), true), focus: false }]);
		expect(load(paths(f.state, "sp1"))).toMatchObject({ label: "~", folder: f.userHome });
	});

	test("a controller is started with --allow-home when its folder is the home folder, however the home folder is named", async () => {
		const f = fixture();
		const link = path.join(f.plain, "home-link");
		fs.symlinkSync(f.userHome, link);
		const ctx: Context = { ...f.ctx, userHome: link };
		f.world.space("sp1", f.userHome);
		await giveTowers(ctx, false);
		expect(f.world.did("tab.new")[0].argv).toContain("--allow-home");
		lose(f, "sp1");
		f.clock.now += CONTROLLER_STARTING_MS;
		await giveTowers(ctx, true);
		expect(f.world.sent()).toHaveLength(1);
		expect(f.world.sent()[0][4]).toContain(" --allow-home ");
	});

	test("a controller whose store folder is not the home folder is started and restarted without --allow-home, whatever folder its workspace has", async () => {
		const f = fixture();
		f.world.space("sp1", f.userHome, f.repo);
		await giveTowers(f.ctx, false);
		expect(f.world.did("tab.new")[0].argv).not.toContain("--allow-home");
		expect(load(paths(f.state, "sp1"))?.folder).toBe(f.repo);
		lose(f, "sp1");
		f.clock.now += CONTROLLER_STARTING_MS;
		await giveTowers(f.ctx, true);
		expect(f.world.sent()).toHaveLength(1);
		expect(f.world.sent()[0][4]).not.toContain("--allow-home");
	});

	test("a controller is not at the home folder when its recorded folder is only a link to it: the store's folder is compared as recorded", async () => {
		const f = fixture();
		const link = path.join(f.plain, "home-link");
		fs.symlinkSync(f.userHome, link);
		update(paths(f.state, "sp1"), () => ({ version: 2, space: "sp1", label: "~", folder: link, spaceFolder: link, flights: [] }));
		f.world.space("sp1", f.userHome);
		await giveTowers(f.ctx, true);
		expect(f.world.did("tab.new")[0]).toMatchObject({ folder: link });
		expect(f.world.did("tab.new")[0].argv).not.toContain("--allow-home");
		lose(f, "sp1");
		f.clock.now += CONTROLLER_STARTING_MS;
		await giveTowers(f.ctx, true);
		expect(f.world.sent()).toHaveLength(1);
		expect(f.world.sent()[0][4]).not.toContain("--allow-home");
	});

	test("the store is saved before the tab is moved, so a failed move leads to no second tab, and the shown tab stays", async () => {
		const f = fixture();
		const shown = { space: "sp1", tab: f.world.space("sp1", f.repo).tabs[0].id };
		f.world.shown = { ...shown };
		f.world.fail.set("tab.move", "cannot move");
		await expect(giveTowers(f.ctx, false)).rejects.toThrow("cannot move");
		expect(load(paths(f.state, "sp1"))?.controller?.terminal).toBe(f.world.spaces[0].tabs[1].terminals[0]);
		expect(f.world.shown).toEqual(shown);
		f.world.fail.clear();
		await giveTowers(f.ctx, false);
		expect(f.world.did("tab.new")).toHaveLength(1);
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["1", "tower"]);
		expect(await giveTowers(f.ctx, true)).toEqual([]);
		expect(f.world.did("tab.new")).toHaveLength(1);
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["tower", "1"]);
	});

	test("a controller's tab that no store names is adopted, not made again", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		// What open tower leaves when it dies between tab.new and saving the store, or when the state folder is deleted.
		await f.world.run(["herdr-app", "do", "tab.new", JSON.stringify({ space: "sp1", name: "tower", folder: f.repo, argv: controllerArgv(f.install, f.state, "sp1", paths(f.state, "sp1"), false) })]);
		const orphan = f.world.spaces[0].tabs[1];
		f.world.calls.length = 0;
		f.clock.now += 5_000;
		expect(await giveTowers(f.ctx, false)).toEqual([]);
		expect(f.world.order()).toEqual([]);
		expect(load(paths(f.state, "sp1"))).toMatchObject({
			label: "alpha",
			folder: f.repo,
			repo: { label: "alpha", main: f.repo },
			controller: { terminal: orphan.terminals[0], tab: orphan.id, since: f.clock.now, launched: f.clock.now },
			flights: [],
		});
		expect(fs.readFileSync(paths(f.state, "sp1").role, "utf8")).toContain("controller of alpha");
		await giveTowers(f.ctx, true);
		expect(f.world.did("tab.new")).toEqual([]);
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["tower", "1"]);
	});

	test("a store whose controller tab is gone adopts another controller's tab, also one back at its shell, and keeps its flights", async () => {
		const f = await staffed();
		update(paths(f.state, "sp1"), tower => ({ ...tower!, flights: [flight("a")] }));
		f.world.closeTab(controllerOf(f, "sp1").tab);
		await f.world.run(["herdr-app", "do", "tab.new", JSON.stringify({ space: "sp1", name: "tower", folder: f.repo, argv: controllerArgv(f.install, f.state, "sp1", paths(f.state, "sp1"), false) })]);
		const orphan = f.world.spaces[0].tabs[1];
		// Its omp has exited: only the command the terminal was started with still names the role file.
		const terminal = f.world.terminal(orphan.terminals[0]);
		terminal.status = null;
		terminal.foreground = { name: "zsh", pid: terminal.pid, cwd: f.repo, argv: ["/bin/zsh", "-li"] };
		f.world.calls.length = 0;
		f.clock.now += 5_000;
		expect(await giveTowers(f.ctx, false)).toEqual([]);
		expect(f.world.order()).toEqual([]);
		expect(f.world.sent()).toEqual([]);
		expect(controllerOf(f, "sp1")).toEqual({ terminal: orphan.terminals[0], tab: orphan.id, since: f.clock.now, launched: f.clock.now });
		expect(load(paths(f.state, "sp1"))?.flights).toEqual([flight("a")]);
	});

	test("a controller's tab is adopted through what its terminal runs now when its own command no longer names the role file", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		await f.world.run(["herdr-app", "do", "tab.new", JSON.stringify({ space: "sp1", name: "tower", folder: f.repo, argv: controllerArgv(f.install, f.state, "sp1", paths(f.state, "sp1"), false) })]);
		const orphan = f.world.spaces[0].tabs[1];
		f.world.terminal(orphan.terminals[0]).argv = ["/bin/zsh", "-l"];
		f.world.calls.length = 0;
		f.clock.now += 5_000;
		expect(await giveTowers(f.ctx, false)).toEqual([]);
		expect(f.world.did("tab.new")).toEqual([]);
		expect(controllerOf(f, "sp1")).toEqual({ terminal: orphan.terminals[0], tab: orphan.id, since: f.clock.now, launched: f.clock.now });
	});

	test("a tab named tower that was not started as this workspace's controller is left alone", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		await f.world.run(["herdr-app", "do", "tab.new", JSON.stringify({ space: "sp1", name: "tower", folder: f.repo, argv: ["omp", "--system-prompt-template=/elsewhere/controller.md"] })]);
		const theirs = f.world.spaces[0].tabs[1];
		f.world.calls.length = 0;
		expect(await giveTowers(f.ctx, true)).toEqual(["sp1"]);
		expect(f.world.did("tab.new")).toEqual([{ space: "sp1", name: "tower", folder: f.repo, argv: controllerArgv(f.install, f.state, "sp1", paths(f.state, "sp1"), false), focus: false }]);
		const controller = controllerOf(f, "sp1");
		expect(controller.tab).not.toBe(theirs.id);
		expect(f.world.spaces[0].tabs[0].id).toBe(controller.tab);
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["tower", "1", "tower"]);
		expect(f.world.sent()).toEqual([]);
	});

	test("only a tab named exactly tower that runs this workspace's controller command is adopted as its controller", async () => {
		for (const name of ["Tower", "TOWER", "tower2", "tower-old", "my tower"]) {
			const f = fixture();
			f.world.space("sp1", f.repo);
			await f.world.run(["herdr-app", "do", "tab.new", JSON.stringify({ space: "sp1", name, folder: f.repo, argv: controllerArgv(f.install, f.state, "sp1", paths(f.state, "sp1"), false) })]);
			const theirs = f.world.spaces[0].tabs[1];
			expect(await giveTowers(f.ctx, true)).toEqual(["sp1"]);
			expect(controllerOf(f, "sp1").tab).not.toBe(theirs.id);
			expect(f.world.did("tab.new")).toHaveLength(2);
		}
	});

	test("a tab named tower is adopted only when a word of its command is exactly the role file option of this workspace", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		const role = paths(f.state, "sp1").role;
		await f.world.run(["herdr-app", "do", "tab.new", JSON.stringify({ space: "sp1", name: "tower", folder: f.repo, argv: ["omp", `--system-prompt-template=${role}.bak`] })]);
		const theirs = f.world.spaces[0].tabs[1];
		expect(await giveTowers(f.ctx, true)).toEqual(["sp1"]);
		expect(controllerOf(f, "sp1").tab).not.toBe(theirs.id);
		expect(f.world.did("tab.new")).toHaveLength(2);
	});

	test("when a tab named tower cannot be read, nothing is made and the error is reported", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo).tabs.push({ id: "tb-unread", name: "tower", terminals: ["t999"] });
		await expect(giveTowers(f.ctx, true)).rejects.toThrow("hc get failed: no terminal t999");
		expect(f.world.order()).toEqual([]);
		expect(load(paths(f.state, "sp1"))).toBeUndefined();
	});

	test("a closed tower tab stays closed when restore is false", async () => {
		const f = await staffed();
		f.world.closeTab(controllerOf(f, "sp1").tab);
		expect(await giveTowers(f.ctx, false)).toEqual([]);
		expect(f.world.did("tab.new")).toHaveLength(1);
	});

	test("open tower puts a closed tower tab back, in the folder the store recorded", async () => {
		const f = await staffed();
		const old = controllerOf(f, "sp1");
		f.world.closeTab(old.tab);
		fs.rmSync(paths(f.state, "sp1").role);
		f.clock.now += 5_000;
		await open(f.ctx, "tower");
		expect(f.world.did("tab.new")[1]).toEqual({ space: "sp1", name: "tower", folder: f.repo, argv: controllerArgv(f.install, f.state, "sp1", paths(f.state, "sp1"), false), focus: false });
		const controller = controllerOf(f, "sp1");
		expect(controller.terminal).not.toBe(old.terminal);
		expect(controller).toEqual({ terminal: f.world.spaces[0].tabs[0].terminals[0], tab: f.world.spaces[0].tabs[0].id, since: f.clock.now, launched: f.clock.now });
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["tower", "1"]);
		expect(fs.existsSync(paths(f.state, "sp1").role)).toBe(true);
	});

	test("open tower moves the tower tab back to first, and non-restore leaves it", async () => {
		const f = await staffed();
		const controller = controllerOf(f, "sp1");
		await f.world.run(["herdr-app", "do", "tab.move", JSON.stringify({ id: controller.tab, index: 2 })]);
		f.world.calls.length = 0;
		await giveTowers(f.ctx, false);
		expect(f.world.did("tab.move")).toEqual([]);
		await open(f.ctx, "tower");
		expect(f.world.did("tab.move")).toEqual([{ id: controller.tab, index: 1 }]);
		expect(f.world.spaces[0].tabs[0].id).toBe(controller.tab);
		expect(f.world.did("space.select")).toEqual([]);
	});

	test("open tower skips relaunch while controller is still starting (<10 s) and relaunches at once once past the startup window", async () => {
		const f = await staffed();
		const controller = controllerOf(f, "sp1");
		lose(f, "sp1");
		fs.rmSync(paths(f.state, "sp1").role);
		// Within CONTROLLER_STARTING_MS: refuses to type a second launch line and reports starting.
		f.clock.now = controller.launched + CONTROLLER_STARTING_MS - 1;
		expect(await open(f.ctx, "tower")).toBe("the controller is still starting: try again in a few seconds");
		expect(f.world.sent()).toEqual([]);

		// At CONTROLLER_STARTING_MS: relaunches immediately.
		f.world.calls.length = 0;
		f.clock.now = controller.launched + CONTROLLER_STARTING_MS;
		expect(await open(f.ctx, "tower")).toBeUndefined();
		expect(f.world.sent()).toEqual([["hc", "send", "--json", controller.terminal, launchLine(f, "sp1")]]);
		expect(controllerOf(f, "sp1")).toEqual({ ...controller, launched: f.clock.now });
		expect(fs.readFileSync(paths(f.state, "sp1").role, "utf8")).toContain("controller of alpha");
		expect(f.world.did("pane.focus")).toEqual([{ pane: `p-${controller.terminal}` }]);
		expect(f.world.did("tab.new")).toEqual([]);
	});

	test("a login shell named -zsh counts as the shell", async () => {
		const f = await staffed();
		lose(f, "sp1", "-zsh");
		f.clock.now += CONTROLLER_STARTING_MS;
		await giveTowers(f.ctx, true);
		expect(f.world.sent()).toHaveLength(1);
	});

	test("a controller back at any usual login shell is restarted", async () => {
		for (const shell of ["bash", "-bash", "fish", "sh", "dash", "ksh"]) {
			const f = await staffed();
			lose(f, "sp1", shell);
			f.clock.now += CONTROLLER_STARTING_MS;
			await giveTowers(f.ctx, true);
			expect(f.world.sent()).toHaveLength(1);
		}
	});

	test("the restart line for a controller at the home folder has --allow-home", async () => {
		const f = fixture();
		f.world.space("sp1", f.userHome);
		await giveTowers(f.ctx, false);
		lose(f, "sp1");
		f.clock.now += CONTROLLER_STARTING_MS;
		await giveTowers(f.ctx, true);
		const p = paths(f.state, "sp1");
		expect(f.world.sent().map(call => call[4])).toEqual([`env AIRPORT_ROLE=controller AIRPORT_HOME=${f.state} AIRPORT_SPACE=sp1 ${path.join(f.install, "omp-session", "controller", "controller.sh")} --allow-home --system-prompt-template=${p.role} --extension=${path.join(f.install, "omp-session", "shared", "extension.ts")} --plugin-dir=${path.join(f.install, "prompts", "commands")} --plugin-dir=${path.join(f.install, "prompts")} --config=${path.join(f.install, "omp-session", "controller", "controller.yml")} --session-dir=${p.ompSessions} --continue`]);
	});

	test("a flight another command records while the restart line is typed stays in the store", async () => {
		const f = await staffed();
		lose(f, "sp1");
		f.clock.now += CONTROLLER_STARTING_MS;
		f.world.before = cmd => {
			if (cmd[1] === "send") addFlight(f, "a");
		};
		await giveTowers(f.ctx, true);
		expect(f.world.sent()).toHaveLength(1);
		expect(load(paths(f.state, "sp1"))?.flights.map(stored => stored.id)).toEqual(["a"]);
		expect(controllerOf(f, "sp1").launched).toBe(f.clock.now);
	});

	test("a flight another command records while a lost tower tab is made again stays in the store", async () => {
		const f = await staffed();
		f.world.closeTab(controllerOf(f, "sp1").tab);
		f.world.before = cmd => {
			if (cmd[2] === "tab.new") addFlight(f, "a");
		};
		expect(await giveTowers(f.ctx, true)).toEqual(["sp1"]);
		expect(load(paths(f.state, "sp1"))?.flights.map(stored => stored.id)).toEqual(["a"]);
	});

	test("nothing is typed into a controller terminal that runs another program or runs omp", async () => {
		const editing = await staffed();
		lose(editing, "sp1", "vim");
		const editingSpaces = JSON.parse((await editing.world.run(["herdr-app", "ls"])).stdout).spaces;
		expect(await ensureController(editing.ctx, editingSpaces[0], true, new Set(["sp1"]))).toBe("kept");
		expect(editing.world.sent()).toEqual([]);

		const running = await staffed();
		const runningSpaces = JSON.parse((await running.world.run(["herdr-app", "ls"])).stdout).spaces;
		expect(await ensureController(running.ctx, runningSpaces[0], true, new Set(["sp1"]))).toBe("kept");
		expect(running.world.sent()).toEqual([]);
	});

	test("a restart line the terminal could not take leaves the controller's launch time as it was and is reported", async () => {
		const f = await staffed();
		const controller = controllerOf(f, "sp1");
		lose(f, "sp1");
		f.clock.now += CONTROLLER_STARTING_MS;
		f.world.failHc("send", "internal", "no room");
		await expect(open(f.ctx, "tower")).rejects.toThrow("hc send failed: no room");
		expect(controllerOf(f, "sp1")).toEqual(controller);
	});

	test("a shell started inside the controller's terminal is never typed into", async () => {
		const f = await staffed();
		lose(f, "sp1", "zsh", { nested: true });
		await open(f.ctx, "tower");
		expect(f.world.sent()).toEqual([]);
	});

	test("a controller whose terminal does not report its processes is never typed into", async () => {
		const f = await staffed();
		lose(f, "sp1");
		const terminal = f.world.terminal(controllerOf(f, "sp1").terminal);
		delete terminal.pid;
		delete terminal.foreground.pid;
		await open(f.ctx, "tower");
		expect(f.world.sent()).toEqual([]);
	});

	test("a tower record with no controller is reopened by open tower", async () => {
		const f = fixture();
		update(paths(f.state, "sp1"), () => ({
			version: 2,
			space: "sp1",
			label: "alpha",
			folder: f.repo,
			spaceFolder: f.repo,
			flights: [],
		}));
		const space = f.world.space("sp1", f.repo);
		f.world.shown = { space: "sp1", tab: space.tabs[0].id };
		await open(f.ctx, "tower");
		expect(f.world.did("tab.new")).toHaveLength(1);
		expect(controllerOf(f, "sp1").terminal).toBeTruthy();
	});
});
