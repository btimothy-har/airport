import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { open } from "../../tower/open.ts";
import { controllerArgv } from "../../tower/controller-command.ts";
import { tick } from "../../tower/tick.ts";
import { type Context } from "../../../core/host/run.ts";
import { load, paths, update } from "../../../core/store/store.ts";
import { addFlight, type Fixture, fixture, gitSandbox, giveTowers, flight, lose, register, staffed, controllerOf, three, ticketsOf } from "../../../testing/world.ts";

gitSandbox();

describe("a workspace at the home folder", () => {
	test("a first boot tick makes no workspace of its own and writes no marker, with other workspaces open or none", async () => {
		const empty = fixture();
		expect(await tick(empty.ctx, true)).toEqual({ created: [], errors: [], active: false });
		expect(empty.world.did("space.new")).toEqual([]);
		expect(fs.readdirSync(empty.state)).toEqual([]);

		const f = fixture();
		f.world.space("sp1", f.repo);
		expect(await giveTowers(f.ctx, true)).toEqual(["sp1"]);
		const result = await tick(f.ctx, true);
		expect(result.errors).toEqual([]);
		expect(f.world.did("space.new")).toEqual([]);
		expect(f.world.spaces.map(space => space.id)).toEqual(["sp1"]);
		expect(fs.readdirSync(f.state)).toEqual(["spaces"]);
	});

	test("one a person opens gets a tower labelled ~, started with --allow-home, and is not touched otherwise", async () => {
		const f = fixture();
		f.world.space("sp1", f.userHome);
		expect(await giveTowers(f.ctx, true)).toEqual(["sp1"]);
		expect(f.world.did("space.new")).toEqual([]);
		expect(f.world.did("space.move")).toEqual([]);
		expect(load(paths(f.state, "sp1"))).toMatchObject({ label: "~", folder: f.userHome });
		expect(f.world.did("tab.new")[0].argv).toEqual(controllerArgv(f.install, f.state, "sp1", paths(f.state, "sp1"), true));
	});
});

describe("the tick", () => {
	/** Three workspaces with their towers and every tower tab closed: a boot tick makes the tabs again. */
	const lost = async (): Promise<Fixture> => {
		const f = fixture();
		three(f);
		await giveTowers(f.ctx, false);
		for (const id of ["sp1", "sp2", "sp3"]) f.world.closeTab(controllerOf(f, id).tab);
		f.world.calls.length = 0;
		return f;
	};

	test("a tick started while another holds the lock does nothing", async () => {
		const f = fixture();
		three(f);
		fs.mkdirSync(path.join(f.state, "tick.lock"), { recursive: true });
		expect(await tick(f.ctx, true)).toEqual({ skipped: true, created: [], errors: [], active: true });
		expect(f.world.calls).toEqual([]);
		expect(fs.existsSync(path.join(f.state, "heartbeat"))).toBe(false);
	});

	test("a tick that is skipped leaves the lock of the tick that holds it", async () => {
		const f = fixture();
		three(f);
		const lock = path.join(f.state, "tick.lock");
		fs.mkdirSync(lock, { recursive: true });
		for (const boot of [false, true]) {
			expect((await tick(f.ctx, boot)).skipped).toBe(true);
			expect(fs.existsSync(lock)).toBe(true);
		}
	});

	test("a tick lock younger than 180 seconds holds the tick off, and an older one is taken over", async () => {
		const f = await lost();
		const lock = path.join(f.state, "tick.lock");
		fs.mkdirSync(lock, { recursive: true });
		let held = new Date(Date.now() - 179_000);
		fs.utimesSync(lock, held, held);
		expect(await tick(f.ctx, false)).toEqual({ skipped: true, created: [], errors: [], active: true });
		expect(f.world.calls).toEqual([]);
		held = new Date(Date.now() - 181_000);
		fs.utimesSync(lock, held, held);
		expect(await tick(f.ctx, true)).toEqual({ created: ["sp1", "sp2", "sp3"], errors: [], active: false });
		expect(fs.existsSync(lock)).toBe(false);
	});

	test("a tick that ran releases its lock and writes no heartbeat", async () => {
		const f = fixture();
		three(f);
		await tick(f.ctx, false);
		expect(fs.existsSync(path.join(f.state, "tick.lock"))).toBe(false);
		expect(fs.existsSync(path.join(f.state, "heartbeat"))).toBe(false);
	});

	test("a tick that throws releases its lock", async () => {
		const f = fixture();
		const ctx: Context = {
			...f.ctx,
			run: async () => {
				throw new Error("boom");
			},
		};
		await expect(tick(ctx, false)).rejects.toThrow("boom");
		expect(fs.existsSync(path.join(f.state, "tick.lock"))).toBe(false);
		expect(fs.existsSync(path.join(f.state, "heartbeat"))).toBe(false);
	});

	test("a tick that has run for 90 seconds starts no further command", async () => {
		const f = await lost();
		const labels = ["sp1", "sp2", "sp3"].map(id => load(paths(f.state, id))?.label);
		f.world.before = cmd => {
			if (cmd[2] === "tab.new") f.clock.now += 90_001;
		};
		const result = await tick(f.ctx, true);
		expect(f.world.order()).toEqual(["tab.new"]);
		expect(result.created).toEqual([]);
		expect(result.errors).toEqual(labels.map(label => `${label}: tick out of time`));
		expect(fs.existsSync(path.join(f.state, "tick.lock"))).toBe(false);
	});

	test("a command that starts exactly 90 seconds into the tick still runs", async () => {
		const f = await lost();
		let moved = false;
		f.world.before = cmd => {
			if (cmd[2] === "tab.new" && !moved) {
				moved = true;
				f.clock.now += 90_000;
			}
		};
		const result = await tick(f.ctx, true);
		expect(result.errors).toEqual([]);
		expect(result.created).toEqual(["sp1", "sp2", "sp3"]);
	});

	test("a tick writes under its state folder, one folder per workspace, and nowhere else", async () => {
		const f = fixture();
		three(f);
		await giveTowers(f.ctx, false);
		await tick(f.ctx, false);
		expect(fs.readdirSync(f.state).sort()).toEqual(["spaces"]);
		expect(fs.readdirSync(path.join(f.state, "spaces")).sort()).toEqual(["sp1", "sp2", "sp3"]);
		expect(fs.readdirSync(path.dirname(f.state)).sort()).toEqual(["airport", "alpha", "alpha-wt", "home", "plain", "state"]);
		expect(fs.readdirSync(f.userHome)).toEqual([]);
		expect(fs.readdirSync(f.plain)).toEqual([]);
		expect(fs.readdirSync(f.install)).toEqual(["prompts"]);
		expect(fs.readdirSync(path.join(f.install, "prompts"))).toEqual(["templates"]);
		expect(fs.readdirSync(path.join(f.install, "prompts", "templates")).sort()).toEqual(["CONTROLLER_TEMPLATE.md", "FLIGHT_TEMPLATE.md"]);
		expect(fs.readdirSync(f.repo)).toEqual([".git"]);
		expect(fs.readdirSync(f.linked)).toEqual([".git"]);
	});

	test("no tick, boot or not, adds a file or a folder to the state folder once the towers exist, with flights live or finished", async () => {
		const tree = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => (entry.isDirectory() ? [`${entry.name}/`, ...tree(path.join(dir, entry.name)).map(name => `${entry.name}/${name}`)] : [entry.name]));
		const f = await staffed();
		const before = tree(f.state).sort();
		expect(before).toEqual(["spaces/", "spaces/sp1/", "spaces/sp1/controller.md", "spaces/sp1/store.json"]);
		addFlight(f, "a");
		f.world.setState(addFlight(f, "b").terminal, "finished");
		for (const boot of [false, true, false, true]) await tick(f.ctx, boot);
		expect(tree(f.state).sort()).toEqual(before);
	});

	test("a tick that cannot list Herdr reports failed, writes no heartbeat and releases its lock", async () => {
		for (const boot of [true, false]) {
			const f = fixture();
			three(f);
			f.world.fail.set("ls", "no Herdr window at /x/herdr-app.sock");
			const result = await tick(f.ctx, boot);
			expect(result).toEqual({ failed: true, created: [], errors: ["herdr-app ls failed: herdr-app: no Herdr window at /x/herdr-app.sock"], active: true });
			expect(f.world.order()).toEqual([]);
			expect(fs.existsSync(path.join(f.state, "heartbeat"))).toBe(false);
			expect(fs.existsSync(path.join(f.state, "tick.lock"))).toBe(false);
		}
	});

	test("a boot tick re-syncs the airport layout from main, and other ticks do not", async () => {
		const f = fixture();
		const layouts = path.join(f.herdr, "layouts");
		fs.mkdirSync(layouts);
		const main = { id: "root", type: "row", children: [{ id: "work", type: "column", children: [{ id: "tabs", type: "block", content: { mod: "tabs" } }] }] };
		fs.writeFileSync(path.join(layouts, "main.json"), JSON.stringify(main));
		fs.writeFileSync(path.join(layouts, "airport.json"), JSON.stringify({ ...main, cloned_from: { name: "main", version: "0.1.16" } }));
		await tick(f.ctx, false);
		expect(fs.readFileSync(path.join(layouts, "airport.json"), "utf8")).not.toContain("airport-keeper");
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false });
		const synced = JSON.parse(fs.readFileSync(path.join(layouts, "airport.json"), "utf8"));
		expect(synced.children[0].children.at(-1)).toEqual({ id: "airport-keeper", type: "block", size: { px: 1 }, content: { mod: "airport" } });
		expect(synced.cloned_from).toEqual({ name: "main", version: "0.1.16" });
	});

	test("a layout that cannot be synced is reported and does not stop the tick", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		await giveTowers(f.ctx, false);
		f.world.closeTab(controllerOf(f, "sp1").tab);
		const layouts = path.join(f.herdr, "layouts");
		fs.mkdirSync(layouts);
		fs.writeFileSync(path.join(layouts, "main.json"), JSON.stringify({ id: "root", type: "row", children: [] }));
		fs.writeFileSync(path.join(layouts, "airport.json"), JSON.stringify({ id: "root", type: "row", children: [] }));
		expect(await tick(f.ctx, true)).toEqual({ created: ["sp1"], errors: ['layout: layouts/main.json has no "work" column: Herdr\'s main layout changed'], active: false });
	});

	test("an error in one workspace is reported and the others are still handled; a tower that could not be made leaves no store", async () => {
		const f = await lost();
		const before = controllerOf(f, "sp1");
		const label = load(paths(f.state, "sp1"))?.label;
		f.world.fail.set("tab.new:sp1", "no such space");
		const result = await tick(f.ctx, true);
		expect(result.created).toEqual(["sp2", "sp3"]);
		expect(result.errors).toEqual([`${label}: herdr-app tab.new failed: no such space`]);
		expect(controllerOf(f, "sp1")).toEqual(before);
		const g = fixture();
		three(g);
		g.world.fail.set("tab.new:sp1", "no such space");
		await expect(giveTowers(g.ctx, false)).rejects.toThrow("herdr-app tab.new failed: no such space");
		expect(load(paths(g.state, "sp1"))).toBeUndefined();
	});

	test("a workspace whose folder git cannot read gets no tower and no store, the same error each time, and its tower once git answers", async () => {
		const f = fixture();
		f.world.space("sp1", f.plain);
		let refusing = true;
		const dubious = `fatal: detected dubious ownership in repository at '${f.plain}'`;
		const run: typeof f.ctx.run = async (cmd, options) => (refusing && cmd[0] === "git" && options?.cwd === f.plain ? { code: 128, stdout: "", stderr: `${dubious}\nTo add an exception for this directory, call:` } : f.world.run(cmd, options));
		const ctx = { ...f.ctx, run };
		for (const boot of [true, false]) {
			await expect(giveTowers(ctx, boot)).rejects.toThrow(`git cannot read ${f.plain}: ${dubious}`);
		}
		expect(load(paths(f.state, "sp1"))).toBeUndefined();
		expect(f.world.ran("herdr-app", "do", "tab.new")).toEqual([]);
		refusing = false;
		expect(await giveTowers(ctx, false)).toEqual(["sp1"]);
		expect(load(paths(f.state, "sp1"))).toMatchObject({ folder: f.plain, label: "plain" });
	});

	test("a tick that ended with an error in a workspace is not active, boot or not", async () => {
		for (const boot of [false, true]) {
			const f = fixture();
			three(f);
			await giveTowers(f.ctx, false);
			f.world.closeTab(controllerOf(f, "sp2").tab);
			f.world.closeTab(controllerOf(f, "sp3").tab);
			const p = paths(f.state, "sp1");
			fs.writeFileSync(p.store, "{");
			expect(await tick(f.ctx, boot)).toMatchObject({ created: boot ? ["sp2", "sp3"] : [], errors: [`sp1: tower store is unreadable: ${p.store}`], active: false });
		}
	});

	test("an error in a workspace that has a store is reported under its label", async () => {
		const f = await staffed();
		const controller = controllerOf(f, "sp1");
		await f.world.run(["herdr-app", "do", "tab.move", JSON.stringify({ id: controller.tab, index: 2 })]);
		f.world.fail.set("tab.move", "cannot move");
		expect((await tick(f.ctx, true)).errors).toEqual(["alpha: herdr-app tab.move failed: cannot move"]);
	});

	test("an unreadable store is reported, is left as it is, and gets no tab", async () => {
		const f = fixture();
		three(f);
		await giveTowers(f.ctx, false);
		f.world.closeTab(controllerOf(f, "sp1").tab);
		f.world.calls.length = 0;
		const p = paths(f.state, "sp1");
		fs.writeFileSync(p.store, "{");
		const result = await tick(f.ctx, true);
		expect(result.errors).toContain(`sp1: tower store is unreadable: ${p.store}`);
		expect(result.created).not.toContain("sp1");
		expect(f.world.did("tab.new").map(a => a.space)).not.toContain("sp1");
		expect(fs.readFileSync(p.store, "utf8")).toBe("{");
	});

	test("a store with no flights list is unreadable for its own workspace only", async () => {
		const f = fixture();
		three(f);
		await giveTowers(f.ctx, false);
		for (const id of ["sp2", "sp3"]) f.world.closeTab(controllerOf(f, id).tab);
		f.world.calls.length = 0;
		const p = paths(f.state, "sp1");
		const stored = JSON.stringify({ version: 2, space: "sp1", label: "alpha", folder: f.repo });
		fs.writeFileSync(p.store, stored);
		expect(await tick(f.ctx, true)).toEqual({ created: ["sp2", "sp3"], errors: [`sp1: tower store is unreadable: ${p.store}`], active: false });
		expect(f.world.did("tab.new").map(a => a.space)).toEqual(["sp2", "sp3"]);
		expect(fs.readFileSync(p.store, "utf8")).toBe(stored);
	});

	test("the store of a workspace that is no longer listed is left alone and does not keep the timer fast", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		const flightTerminal = f.world.shell(f.plain);
		const gone = paths(f.state, "sp-gone");
		update(gone, () => ({ version: 2, space: "sp-gone", label: "old", folder: f.plain, spaceFolder: f.plain, controller: { terminal: "t1", tab: "tb1", since: 0, launched: 0 }, flights: [flight("a", { terminal: flightTerminal })] }));
		const before = fs.readFileSync(gone.store, "utf8");
		expect(await giveTowers(f.ctx, true)).toEqual(["sp1"]);
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false });
		expect(fs.readFileSync(gone.store, "utf8")).toBe(before);
		expect(f.world.calls.filter(call => call.includes(flightTerminal) || call.includes("t1"))).toEqual([]);
		expect(f.world.terminals.get(flightTerminal)?.state).toBe("live");
	});

	test("a workspace on another machine gets no tower: a tick skips it though it holds an earlier tower's controller terminal, and open tower refuses it when it is shown", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		const remote = f.world.space("sp2", f.plain, f.plain, "remote");
		update(paths(f.state, "sp0"), () => ({ version: 2, space: "sp0", label: "plain", folder: f.plain, spaceFolder: f.plain, controller: { terminal: remote.tabs[0].terminals[0], tab: "tb1", since: 2_000, launched: 2_000 }, flights: [] }));
		expect(await tick(f.ctx, true)).toEqual({ created: [], errors: [], active: false });
		f.world.shown = { space: "sp2", tab: remote.tabs[0].id };
		await expect(open(f.ctx, "tower")).rejects.toThrow("a workspace on another machine gets no tower");
		expect(f.world.did("tab.new")).toEqual([]);
		expect(f.world.spaces[1].tabs.map(tab => tab.name)).toEqual(["1"]);
		expect(fs.existsSync(paths(f.state, "sp2").dir)).toBe(false);
	});

	test("a tick for a flight whose terminal has finished runs no command for it and leaves its ticket and the stored flight as they were", async () => {
		const f = await staffed();
		const a = addFlight(f, "a");
		const session = register(f, a, f.linked);
		const t = ticketsOf(f);
		try {
			const filed = t.file({ repo: a.repo.key, repoLabel: "alpha", title: "Fix it", body: "details", by: "controller:sp1" }, f.clock.now);
			t.ready(a.repo.key, [filed.id], "controller:sp1", f.clock.now);
			t.claim(filed.id, session, f.clock.now);
			const before = t.get(filed.id);
			f.world.setState(a.terminal, "finished");
			f.world.calls.length = 0;
			f.clock.now += 300_000;
			expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
			for (const command of ["send", "run", "kill", "read"]) expect(f.world.ran("hc", command)).toEqual([]);
			expect(f.world.ran("git")).toEqual([]);
			expect(t.get(filed.id)).toEqual(before);
			expect(t.get(filed.id).state).toBe("claimed");
			expect(load(paths(f.state, "sp1"))?.flights).toEqual([a]);
		} finally {
			t.dispose();
		}
	});

	test("a tick that restores a lost controller because a flight's terminal is live does nothing else for the flight and changes no ticket", async () => {
		const f = await staffed();
		const a = addFlight(f, "a");
		const session = register(f, a, f.linked);
		const t = ticketsOf(f);
		try {
			const filed = t.file({ repo: a.repo.key, repoLabel: "alpha", title: "Fix it", body: "details", by: "controller:sp1" }, f.clock.now);
			t.ready(a.repo.key, [filed.id], "controller:sp1", f.clock.now);
			t.claim(filed.id, session, f.clock.now);
			const before = t.get(filed.id);
			lose(f, "sp1");
			f.world.calls.length = 0;
			f.clock.now += 60_001;
			expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
			expect(f.world.sent().map(call => call.slice(0, 4))).toEqual([["hc", "send", "--json", controllerOf(f, "sp1").terminal]]);
			for (const command of ["run", "kill", "read"]) expect(f.world.ran("hc", command)).toEqual([]);
			expect(t.get(filed.id)).toEqual(before);
			expect(load(paths(f.state, "sp1"))?.flights).toEqual([a]);
		} finally {
			t.dispose();
		}
	});

	test("active is false for a tick that ended normally, with no flight, a live flight and a finished one, and no heartbeat file is written", async () => {
		const f = await staffed();
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		const a = addFlight(f, "a");
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		f.world.setState(a.terminal, "finished");
		expect(await tick(f.ctx, false)).toEqual({ created: [], errors: [], active: false });
		expect(fs.existsSync(path.join(f.state, "heartbeat"))).toBe(false);
	});
});
