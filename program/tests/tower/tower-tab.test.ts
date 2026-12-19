import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { controllerArgv } from "../../tower/controller-command.ts";
import { tick } from "../../tower/tick.ts";
import { type Context } from "../../../core/host/run.ts";
import { load, paths, update } from "../../../core/store/store.ts";
import { addFlight, fixture, gitSandbox, giveTowers, IN_REPO, flight, launchLine, lose, NO_REPO, staffed, controllerOf, three } from "../../../testing/world.ts";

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
		f.clock.now += 60_001;
		await tick(f.ctx, true);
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
		f.clock.now += 60_001;
		await tick(f.ctx, true);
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
		f.clock.now += 60_001;
		await tick(ctx, true);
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
		f.clock.now += 60_001;
		await tick(f.ctx, true);
		expect(f.world.sent()).toHaveLength(1);
		expect(f.world.sent()[0][4]).not.toContain("--allow-home");
	});

	test("a controller is not at the home folder when its recorded folder is only a link to it: the store's folder is compared as recorded", async () => {
		const f = fixture();
		const link = path.join(f.plain, "home-link");
		fs.symlinkSync(f.userHome, link);
		update(paths(f.state, "sp1"), () => ({ version: 2, space: "sp1", label: "~", folder: link, spaceFolder: link, flights: [] }));
		f.world.space("sp1", f.userHome);
		await tick(f.ctx, true);
		expect(f.world.did("tab.new")[0]).toMatchObject({ folder: link });
		expect(f.world.did("tab.new")[0].argv).not.toContain("--allow-home");
		lose(f, "sp1");
		f.clock.now += 60_001;
		await tick(f.ctx, true);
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
		await tick(f.ctx, false);
		expect(f.world.did("tab.new")).toHaveLength(1);
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["1", "tower"]);
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.did("tab.new")).toHaveLength(1);
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["tower", "1"]);
	});

	test("a controller's tab that no store names is adopted, not made again", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		// What a tick leaves when it dies between tab.new and saving the store, or when the state folder is deleted.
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
		await tick(f.ctx, true);
		expect(f.world.did("tab.new")).toEqual([]);
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["tower", "1"]);
	});

	test("a store whose controller tab is gone adopts another controller's tab on any tick, also one back at its shell, and keeps its flights", async () => {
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
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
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

	test("a later tick runs no Herdr command and reads no controller", async () => {
		const f = fixture();
		three(f);
		await giveTowers(f.ctx, false);
		const before = f.world.calls.length;
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		const later = f.world.calls.slice(before);
		expect(later.filter(call => call[0] === "herdr-app" && call[1] === "do")).toEqual([]);
		expect(later.filter(call => call[0] === "hc" && call[1] !== "ls")).toEqual([]);
	});

	test("a closed tower tab stays closed on a tick that is not a boot tick", async () => {
		const f = await staffed();
		f.world.closeTab(controllerOf(f, "sp1").tab);
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.did("tab.new")).toHaveLength(1);
	});

	test("a boot tick puts a closed tower tab back, in the folder the store recorded", async () => {
		const f = await staffed();
		const old = controllerOf(f, "sp1");
		f.world.closeTab(old.tab);
		fs.rmSync(paths(f.state, "sp1").role);
		f.clock.now += 5_000;
		expect(await tick(f.ctx, true)).toEqual({ created: ["sp1"], errors: [], active: false });
		expect(f.world.did("tab.new")[1]).toEqual({ space: "sp1", name: "tower", folder: f.repo, argv: controllerArgv(f.install, f.state, "sp1", paths(f.state, "sp1"), false), focus: false });
		const controller = controllerOf(f, "sp1");
		expect(controller.terminal).not.toBe(old.terminal);
		expect(controller).toEqual({ terminal: f.world.spaces[0].tabs[0].terminals[0], tab: f.world.spaces[0].tabs[0].id, since: f.clock.now, launched: f.clock.now });
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["tower", "1"]);
		expect(fs.existsSync(paths(f.state, "sp1").role)).toBe(true);
	});

	test("a tick that is not a boot tick puts the tab back while a flight's terminal is live", async () => {
		const f = await staffed();
		f.world.closeTab(controllerOf(f, "sp1").tab);
		const flightTerminal = f.world.shell(f.plain);
		const added = addFlight(f, "a", { terminal: flightTerminal });
		expect(await tick(f.ctx, false)).toEqual({ created: ["sp1"], errors: [], active: false });
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["tower", "1"]);
		expect(load(paths(f.state, "sp1"))?.flights).toEqual([added]);
	});

	test("a flight whose terminal has finished does not make a tick restore the tab", async () => {
		const f = await staffed();
		f.world.closeTab(controllerOf(f, "sp1").tab);
		const flightTerminal = f.world.shell(f.plain);
		f.world.terminal(flightTerminal).state = "finished";
		addFlight(f, "a", { terminal: flightTerminal });
		// Herdr-core lists no terminal for this flight at all.
		addFlight(f, "b", { terminal: "t999" });
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
	});

	test("a tick restores a lost tab when one of a workspace's flight terminals is live and another is finished or not listed", async () => {
		const f = await staffed();
		f.world.closeTab(controllerOf(f, "sp1").tab);
		const done = f.world.shell(f.plain);
		f.world.terminal(done).state = "finished";
		addFlight(f, "a", { terminal: done });
		addFlight(f, "b", { terminal: "t999" });
		addFlight(f, "c", { terminal: f.world.shell(f.plain) });
		expect(await tick(f.ctx, false)).toEqual({ created: ["sp1"], errors: [], active: false });
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["tower", "1"]);
	});

	test("a flight's terminal is looked up by its whole address: no other spelling of a live terminal's address makes a tick restore the tab", async () => {
		const f = await staffed();
		f.world.closeTab(controllerOf(f, "sp1").tab);
		const live = f.world.shell(f.plain);
		// Herdr-core lists `live` only: these are a longer, a shorter and a differently written address of it.
		for (const [index, terminal] of [`${live}0`, live.slice(0, -1), live.toUpperCase(), ` ${live}`, `${live} `, `${live}/`].entries()) addFlight(f, `l${index}`, { terminal });
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["1"]);
	});

	test("only the flight terminals of a workspace make a tick restore that workspace's controller", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		f.world.space("sp2", f.plain);
		await giveTowers(f.ctx, false);
		addFlight(f, "a", {}, "sp2");
		f.world.closeTab(controllerOf(f, "sp1").tab);
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.did("tab.new").map(made => made.space)).toEqual(["sp1", "sp2"]);
		expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["1"]);
	});

	test("a flight terminal that is live counts for the restore whatever agent it shows, however long ago the flight launched", async () => {
		for (const status of [null, "working", "idle", "blocked", "error"]) {
			const f = await staffed();
			f.world.closeTab(controllerOf(f, "sp1").tab);
			const terminal = f.world.shell(f.plain);
			f.world.setState(terminal, "live", status);
			addFlight(f, "a", { terminal });
			f.clock.now += 600_000;
			expect(await tick(f.ctx, false)).toEqual({ created: ["sp1"], errors: [], active: false });
			expect(f.world.spaces[0].tabs.map(tab => tab.name)).toEqual(["tower", "1"]);
		}
	});

	test("a tick that cannot read the terminal list reports it for every workspace that has flights, reads the list once, and handles the rest", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		f.world.space("sp2", f.plain);
		f.world.space("sp3", f.plain);
		await giveTowers(f.ctx, false);
		addFlight(f, "a", {}, "sp1");
		addFlight(f, "b", {}, "sp2");
		f.world.closeTab(controllerOf(f, "sp1").tab);
		f.world.closeTab(controllerOf(f, "sp3").tab);
		f.world.failHc("ls", "internal", "core is down");
		f.world.calls.length = 0;
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: ["alpha: hc ls failed: core is down", "plain: hc ls failed: core is down"], active: false });
		expect(f.world.ran("hc", "ls")).toHaveLength(1);
		expect(f.world.did("tab.new")).toEqual([]);
	});

	test("a boot tick reads no terminal list: an unreadable one changes nothing, and the tab is restored although no flight is live", async () => {
		const f = await staffed();
		f.world.setState(addFlight(f, "a").terminal, "finished");
		f.world.closeTab(controllerOf(f, "sp1").tab);
		f.world.failHc("ls", "internal", "core is down");
		f.world.calls.length = 0;
		expect(await tick(f.ctx, true)).toEqual({ created: ["sp1"], errors: [], active: false });
		expect(f.world.ran("hc", "ls")).toEqual([]);
	});

	test("a store belongs to the workspace of exactly its id: a workspace whose id is spelled another way has none, so its tick reads no terminal list", async () => {
		for (const id of ["SP1", "sp10", "sp"]) {
			const f = await staffed();
			addFlight(f, "a");
			f.world.spaces[0].id = id;
			f.world.shown.space = id;
			f.world.failHc("ls", "internal", "core is down");
			f.world.calls.length = 0;
			expect(await tick(f.ctx, false)).toMatchObject({ errors: [], active: false });
			expect(f.world.ran("hc", "ls")).toEqual([]);
		}
	});

	test("a boot tick moves the tower tab back to first, and other ticks leave it", async () => {
		const f = await staffed();
		const controller = controllerOf(f, "sp1");
		await f.world.run(["herdr-app", "do", "tab.move", JSON.stringify({ id: controller.tab, index: 2 })]);
		f.world.calls.length = 0;
		await tick(f.ctx, false);
		expect(f.world.did("tab.move")).toEqual([]);
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.did("tab.move")).toEqual([{ id: controller.tab, index: 1 }]);
		expect(f.world.spaces[0].tabs[0].id).toBe(controller.tab);
		expect(f.world.did("space.select")).toEqual([]);
	});

	test("a boot tick restarts a controller whose terminal is back at its shell, at most once a minute", async () => {
		const f = await staffed();
		const controller = controllerOf(f, "sp1");
		lose(f, "sp1");
		fs.rmSync(paths(f.state, "sp1").role);
		f.clock.now += 60_001;
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false, pending: true });
		expect(f.world.sent()).toEqual([["hc", "send", "--json", controller.terminal, launchLine(f, "sp1")]]);
		expect(controllerOf(f, "sp1")).toEqual({ ...controller, launched: f.clock.now });
		expect(fs.readFileSync(paths(f.state, "sp1").role, "utf8")).toContain("controller of alpha");
		f.clock.now += 30_000;
		await tick(f.ctx, true);
		expect(f.world.sent()).toHaveLength(1);
		f.clock.now += 30_001;
		await tick(f.ctx, true);
		expect(f.world.sent()).toHaveLength(2);
		expect(f.world.did("tab.new")).toHaveLength(1);
	});

	test("a login shell named -zsh counts as the shell", async () => {
		const f = await staffed();
		lose(f, "sp1", "-zsh");
		f.clock.now += 60_001;
		await tick(f.ctx, true);
		expect(f.world.sent()).toHaveLength(1);
	});

	test("a controller back at any usual login shell is restarted", async () => {
		for (const shell of ["bash", "-bash", "fish", "sh", "dash", "ksh"]) {
			const f = await staffed();
			lose(f, "sp1", shell);
			f.clock.now += 60_001;
			await tick(f.ctx, true);
			expect(f.world.sent()).toHaveLength(1);
		}
	});

	test("the restart line for a controller at the home folder has --allow-home", async () => {
		const f = fixture();
		f.world.space("sp1", f.userHome);
		await giveTowers(f.ctx, false);
		lose(f, "sp1");
		f.clock.now += 60_001;
		await tick(f.ctx, true);
		const p = paths(f.state, "sp1");
		expect(f.world.sent().map(call => call[4])).toEqual([`env AIRPORT_ROLE=controller AIRPORT_HOME=${f.state} AIRPORT_SPACE=sp1 ${path.join(f.install, "program", "tower", "controller.sh")} --allow-home --system-prompt-template=${p.role} --extension=${path.join(f.install, "omp-session", "shared", "extension.ts")} --plugin-dir=${path.join(f.install, "prompts", "commands")} --plugin-dir=${path.join(f.install, "prompts")} --config=${path.join(f.install, "omp-session", "controller", "controller.yml")} --session-dir=${p.ompSessions} --continue`]);
	});

	test("a flight another command records while the restart line is typed stays in the store", async () => {
		const f = await staffed();
		lose(f, "sp1");
		f.clock.now += 60_001;
		f.world.before = cmd => {
			if (cmd[1] === "send") addFlight(f, "a");
		};
		await tick(f.ctx, true);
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
		expect(await tick(f.ctx, true)).toEqual({ created: ["sp1"], errors: [], active: false });
		expect(load(paths(f.state, "sp1"))?.flights.map(stored => stored.id)).toEqual(["a"]);
	});

	test("nothing is typed into a controller terminal that runs another program, runs omp, or was launched within a minute", async () => {
		const editing = await staffed();
		lose(editing, "sp1", "vim");
		editing.clock.now += 60_001;
		await tick(editing.ctx, true);
		expect(editing.world.sent()).toEqual([]);

		const running = await staffed();
		running.clock.now += 60_001;
		expect(await tick(running.ctx, true)).toEqual({ created: [], errors: [], active: false });
		expect(running.world.sent()).toEqual([]);

		const fresh = await staffed();
		lose(fresh, "sp1");
		fresh.clock.now += 60_000;
		await tick(fresh.ctx, true);
		expect(fresh.world.sent()).toEqual([]);
	});

	test("a boot tick answers pending while a controller is at its own shell but was launched less than a minute ago", async () => {
		const f = await staffed();
		lose(f, "sp1");
		f.clock.now += 60_000;
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false, pending: true });
		expect(f.world.sent()).toEqual([]);
	});

	test("a boot tick answers pending in the tick that typed the restart line", async () => {
		const f = await staffed();
		lose(f, "sp1");
		f.clock.now += 60_001;
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false, pending: true });
		expect(f.world.sent()).toHaveLength(1);
	});

	test("a restart line the terminal could not take leaves the controller's launch time as it was and is reported", async () => {
		const f = await staffed();
		const controller = controllerOf(f, "sp1");
		lose(f, "sp1");
		f.clock.now += 60_001;
		f.world.failHc("send", "internal", "no room");
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: ["alpha: hc send failed: no room"], active: false, pending: true });
		expect(controllerOf(f, "sp1")).toEqual(controller);
	});

	test("a boot tick answers pending while a controller runs a program that is neither an agent nor a shell", async () => {
		const f = await staffed();
		lose(f, "sp1", "vim");
		f.clock.now += 60_001;
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false, pending: true });
		expect(f.world.sent()).toEqual([]);
	});

	test("a boot tick answers pending when a workspace's controller could not be checked", async () => {
		const f = await staffed();
		f.world.hcFail.set("get", { kind: "internal", message: "hc is down" });
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: ["alpha: hc get failed: hc is down"], active: false, pending: true });
	});

	test("a boot tick has no pending key when every controller reports a status", async () => {
		const f = fixture();
		three(f);
		await giveTowers(f.ctx, false);
		f.world.terminal(controllerOf(f, "sp2").terminal).status = { app: "omp", state: "working" };
		const result = await tick(f.ctx, true);
		expect(result).toEqual({ created: [], errors: [], active: false });
		expect("pending" in result).toBe(false);
	});

	test("a tick that is not a boot tick never answers pending", async () => {
		const f = await staffed();
		lose(f, "sp1");
		// A live flight terminal makes this tick look at the controller too.
		addFlight(f, "a", { terminal: f.world.shell(f.plain) });
		f.clock.now += 60_001;
		const restarted = await tick(f.ctx, false);
		expect(f.world.sent()).toHaveLength(1);
		expect("pending" in restarted).toBe(false);
		f.world.hcFail.set("get", { kind: "internal", message: "hc is down" });
		const failed = await tick(f.ctx, false);
		expect(failed.errors).toEqual(["alpha: hc get failed: hc is down"]);
		expect("pending" in failed).toBe(false);
	});

	test("a shell started inside the controller's terminal is never typed into", async () => {
		const f = await staffed();
		lose(f, "sp1", "zsh", { nested: true });
		f.clock.now += 60_001;
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false, pending: true });
		expect(f.world.sent()).toEqual([]);
	});

	test("a controller whose terminal does not report its processes is never typed into", async () => {
		const f = await staffed();
		lose(f, "sp1");
		const terminal = f.world.terminal(controllerOf(f, "sp1").terminal);
		delete terminal.pid;
		delete terminal.foreground.pid;
		f.clock.now += 60_001;
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false, pending: true });
		expect(f.world.sent()).toEqual([]);
	});

	test("a tick that is not a boot tick types nothing into a lost controller", async () => {
		const f = await staffed();
		lose(f, "sp1");
		f.clock.now += 60_001;
		await tick(f.ctx, false);
		expect(f.world.sent()).toEqual([]);
	});

	test("a lost controller is restarted on any tick while a flight's terminal is live", async () => {
		const f = await staffed();
		lose(f, "sp1");
		const flightTerminal = f.world.shell(f.plain);
		addFlight(f, "a", { terminal: flightTerminal });
		f.clock.now += 60_001;
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		expect(f.world.sent().map(call => call.slice(0, 4))).toEqual([["hc", "send", "--json", controllerOf(f, "sp1").terminal]]);
	});

	test("a tower record with no controller is reopened on a non-boot tick while a flight's terminal is live", async () => {
		const f = fixture();
		const flightTerminal = f.world.shell(f.plain);
		update(paths(f.state, "sp1"), () => ({
			version: 2,
			space: "sp1",
			label: "alpha",
			folder: f.repo,
			spaceFolder: f.repo,
			flights: [{ id: "a", title: "Work", repo: f.repo, terminal: flightTerminal, since: 1, worktree: f.repo }],
		}));
		f.world.space("sp1", f.repo);
		expect(await tick(f.ctx, false)).toEqual({ created: ["sp1"], errors: [], active: false });
		expect(f.world.did("tab.new")).toHaveLength(1);
		expect(controllerOf(f, "sp1").terminal).toBeTruthy();
	});
});
