import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openScratchpad, SCRATCHPAD_FILE } from "../../../core/store/scratchpad.ts";
import { inboxFile, openInbox } from "../../../core/store/inbox/store.ts";
import { controllerArgv } from "../../tower/controller-command.ts";
import { tick } from "../../tower/tick.ts";
import { load, paths } from "../../../core/store/store.ts";
import { type Fixture, fixture, gitSandbox, giveTowers, staffed, controllerOf, ticketsOf } from "../../../testing/world.ts";

gitSandbox();

describe("a tower across a new workspace id", () => {
	/** A tower on the fixture's repository with a conversation: a session file, scratchpad entries (a standing one, a struck one, and another tower's between) and a controllers row. */
	const conversation = async (): Promise<Fixture> => {
		const f = await staffed();
		const p = paths(f.state, "sp1");
		fs.mkdirSync(p.ompSessions, { recursive: true });
		fs.writeFileSync(path.join(p.ompSessions, "a.jsonl"), "the conversation");
		const pad = openScratchpad(path.join(f.state, SCRATCHPAD_FILE));
		try {
			pad.write("sp1", "a rule", true, 1);
			pad.write("other", "not mine", false, 2);
			pad.strike("sp1", pad.write("sp1", "done thing", false, 3).id, "done", 4);
		} finally {
			pad.dispose();
		}
		const tickets = ticketsOf(f);
		try {
			tickets.setWatch("sp1", 45);
			tickets.markRead("sp1", { log: 3, messages: 2 }, new Map());
		} finally {
			tickets.dispose();
		}
		return f;
	};
	/** Herdr starting again: the workspace goes, and its terminals end unless `terminals` is false. */
	const end = (f: Fixture, id: string, terminals = true): void => {
		const space = f.world.spaces.find(candidate => candidate.id === id)!;
		if (terminals) for (const tab of space.tabs) for (const terminal of tab.terminals) f.world.setState(terminal, "finished");
		f.world.spaces = f.world.spaces.filter(candidate => candidate !== space);
	};
	const files = (f: Fixture, id: string): string[] => (fs.existsSync(paths(f.state, id).ompSessions) ? fs.readdirSync(paths(f.state, id).ompSessions) : []);
	const entries = (f: Fixture, id: string): [number, string, boolean][] => {
		const pad = openScratchpad(path.join(f.state, SCRATCHPAD_FILE));
		try {
			return pad.all(id).map(entry => [entry.id, entry.text, entry.struck !== null]);
		} finally {
			pad.dispose();
		}
	};
	const rows = (f: Fixture): unknown[] => {
		const db = new Database(path.join(f.state, "airport.db"), { readonly: true });
		try {
			return db.query("SELECT space, watch, logCursor, messageCursor FROM controllers ORDER BY space").all();
		} finally {
			db.close();
		}
	};
	const ENTRIES: [number, string, boolean][] = [[1, "a rule", false], [3, "done thing", true]];

	test("a workspace that comes back under a new id on the same folder continues the earlier tower's conversation, entries with their numbers, struck ones included, cursors and reports switches (opt-in and opt-out), all there before the controller is launched, and leaves the earlier tower's own files", async () => {
		const f = await conversation();
		for (const name of ["reports", "no-reports"]) fs.writeFileSync(path.join(paths(f.state, "sp1").dir, name), "");
		const earlier = load(paths(f.state, "sp1"));
		end(f, "sp1");
		f.world.space("sp9", f.repo);
		const atLaunch: unknown[] = [];
		f.world.before = cmd => {
			if (cmd[0] === "herdr-app" && cmd[2] === "tab.new") atLaunch.push([files(f, "sp9"), entries(f, "sp9"), rows(f)]);
		};
		expect(await giveTowers(f.ctx, false)).toEqual(["sp9"]);
		expect(atLaunch).toEqual([[["a.jsonl"], ENTRIES, [{ space: "sp9", watch: 45, logCursor: 3, messageCursor: 2 }]]]);
		expect(f.world.did("tab.new").at(-1)?.argv).toEqual(controllerArgv(f.install, f.state, "sp9", paths(f.state, "sp9"), false));
		expect(fs.readFileSync(path.join(paths(f.state, "sp9").ompSessions, "a.jsonl"), "utf8")).toBe("the conversation");
		expect([files(f, "sp1"), entries(f, "sp1"), entries(f, "other")]).toEqual([[], [], [[2, "not mine", false]]]);
		for (const name of ["reports", "no-reports"]) expect(fs.existsSync(path.join(paths(f.state, "sp9").dir, name))).toBe(true);
		expect(fs.existsSync(path.join(paths(f.state, "sp9").dir, "taken-from"))).toBe(false);
		expect(load(paths(f.state, "sp1"))).toEqual(earlier);
		expect(fs.existsSync(paths(f.state, "sp1").role)).toBe(true);
		expect(load(paths(f.state, "sp9"))).toMatchObject({ space: "sp9", spaceFolder: f.repo, flights: [] });
	});

	/** The subjects of the threads of tower `space` in the inbox file, which the take-up gives to the new tower. */
	const threadsOf = (f: Fixture, space: string): string[] => {
		const box = openInbox(inboxFile(f.state));
		try {
			return box.list(space, "controller").map(row => row.subject);
		} finally {
			box.dispose();
		}
	};

	test("a workspace that comes back under a new id takes the earlier tower's threads along, and another tower's stay", async () => {
		const f = await conversation();
		const box = openInbox(inboxFile(f.state));
		try {
			for (const space of ["sp1", "other"]) box.write({ space, author: "controller", subject: `Of ${space}`, text: "hello" }, 1);
		} finally {
			box.dispose();
		}
		end(f, "sp1");
		f.world.space("sp9", f.repo);
		expect(await giveTowers(f.ctx, false)).toEqual(["sp9"]);
		expect([threadsOf(f, "sp9"), threadsOf(f, "sp1"), threadsOf(f, "other")]).toEqual([["Of sp1"], [], ["Of other"]]);
	});

	test("a take-up that a newer threads file refuses leaves the earlier tower's scratchpad entries, which the next try finds it by", async () => {
		const f = await conversation();
		openInbox(inboxFile(f.state)).dispose();
		const db = new Database(inboxFile(f.state));
		db.run("PRAGMA user_version = 99");
		db.close();
		end(f, "sp1");
		f.world.space("sp9", f.repo);
		await expect(giveTowers(f.ctx, false)).rejects.toThrow("threads.db has version 99");
		expect(entries(f, "sp1")).toEqual(ENTRIES);
	});

	test("a take-up of a tower that has no threads file makes none", async () => {
		const f = await conversation();
		end(f, "sp1");
		f.world.space("sp9", f.repo);
		expect(await giveTowers(f.ctx, false)).toEqual(["sp9"]);
		expect(fs.existsSync(inboxFile(f.state))).toBe(false);
	});

	test("an earlier tower with entries and no session is taken up too, and no sessions folder is made", async () => {
		const f = await conversation();
		fs.rmSync(paths(f.state, "sp1").ompSessions, { recursive: true });
		end(f, "sp1");
		f.world.space("sp9", f.repo);
		expect(await giveTowers(f.ctx, false)).toEqual(["sp9"]);
		expect([entries(f, "sp9"), entries(f, "sp1"), fs.existsSync(paths(f.state, "sp9").ompSessions)]).toEqual([ENTRIES, [], false]);
	});

	test("a second workspace on the folder while the first is still listed starts fresh and takes nothing", async () => {
		const f = await conversation();
		f.world.space("sp2", f.repo);
		expect(await giveTowers(f.ctx, false)).toEqual(["sp2"]);
		expect([files(f, "sp2"), entries(f, "sp2")]).toEqual([[], []]);
		expect([files(f, "sp1"), entries(f, "sp1")]).toEqual([["a.jsonl"], ENTRIES]);
	});

	test("a tower whose workspace is still listed is not taken from, though its controller's tab was closed and no terminal of it is live", async () => {
		const f = await conversation();
		f.world.closeTab(controllerOf(f, "sp1").tab);
		f.world.space("sp2", f.repo);
		await giveTowers(f.ctx, false);
		expect([files(f, "sp2"), entries(f, "sp2")]).toEqual([[], []]);
		expect([files(f, "sp1"), entries(f, "sp1")]).toEqual([["a.jsonl"], ENTRIES]);
	});

	test("a new tower that already holds a session file of its own takes nothing and raises no error", async () => {
		const f = await conversation();
		end(f, "sp1");
		f.world.space("sp9", f.repo);
		fs.mkdirSync(paths(f.state, "sp9").ompSessions, { recursive: true });
		fs.writeFileSync(path.join(paths(f.state, "sp9").ompSessions, "b.jsonl"), "its own");
		expect(await giveTowers(f.ctx, false)).toEqual(["sp9"]);
		expect([files(f, "sp9"), entries(f, "sp9"), files(f, "sp1"), entries(f, "sp1")]).toEqual([["b.jsonl"], [], ["a.jsonl"], ENTRIES]);
	});

	test("an earlier tower whose controller terminal is still live is not taken from, though Herdr no longer lists its workspace", async () => {
		const f = await conversation();
		end(f, "sp1", false);
		f.world.space("sp9", f.repo);
		await giveTowers(f.ctx, false);
		expect([files(f, "sp9"), entries(f, "sp9")]).toEqual([[], []]);
		expect([files(f, "sp1"), entries(f, "sp1")]).toEqual([["a.jsonl"], ENTRIES]);
	});

	test("a tower of another folder is not taken from", async () => {
		const f = await conversation();
		end(f, "sp1");
		f.world.space("sp9", f.plain);
		await giveTowers(f.ctx, false);
		expect([files(f, "sp9"), entries(f, "sp9")]).toEqual([[], []]);
		expect([files(f, "sp1"), entries(f, "sp1")]).toEqual([["a.jsonl"], ENTRIES]);
	});

	test("a chain of new ids carries the conversation on, and the towers it left hold none", async () => {
		const f = await conversation();
		end(f, "sp1");
		f.world.space("sp9", f.repo);
		await giveTowers(f.ctx, false);
		f.clock.now += 10_000;
		end(f, "sp9");
		f.world.space("sp11", f.repo);
		await giveTowers(f.ctx, false);
		expect([files(f, "sp11"), entries(f, "sp11"), rows(f)]).toEqual([["a.jsonl"], ENTRIES, [{ space: "sp11", watch: 45, logCursor: 3, messageCursor: 2 }]]);
		expect([files(f, "sp1"), entries(f, "sp1"), files(f, "sp9"), entries(f, "sp9")]).toEqual([[], [], [], []]);
	});

	test("the newest earlier tower with anything to take up is taken up, whatever its id sorts as, and once: the older one goes to the next new workspace", async () => {
		const f = await conversation();
		f.clock.now += 10_000;
		f.world.space("sp0", f.repo);
		await giveTowers(f.ctx, false);
		fs.mkdirSync(paths(f.state, "sp0").ompSessions, { recursive: true });
		fs.writeFileSync(path.join(paths(f.state, "sp0").ompSessions, "b.jsonl"), "newer");
		end(f, "sp1");
		end(f, "sp0");
		f.world.space("sp3", f.repo);
		await giveTowers(f.ctx, false);
		expect([files(f, "sp3"), files(f, "sp0"), files(f, "sp1")]).toEqual([["b.jsonl"], [], ["a.jsonl"]]);
		f.world.space("sp4", f.repo);
		await giveTowers(f.ctx, false);
		expect([files(f, "sp4"), files(f, "sp3"), files(f, "sp1"), entries(f, "sp4"), entries(f, "sp3")]).toEqual([["a.jsonl"], ["b.jsonl"], [], ENTRIES, []]);
	});

	test("a tick that fails before the sessions move leaves them with the earlier tower, and the next tick finishes the move", async () => {
		const f = await conversation();
		end(f, "sp1");
		f.world.space("sp9", f.repo);
		// The new tower's own folder cannot be made: a file stands in its place.
		fs.writeFileSync(paths(f.state, "sp9").dir, "");
		await expect(giveTowers(f.ctx, false)).rejects.toThrow();
		expect(files(f, "sp1")).toEqual(["a.jsonl"]);
		fs.rmSync(paths(f.state, "sp9").dir);
		expect(await giveTowers(f.ctx, false)).toEqual(["sp9"]);
		expect([files(f, "sp9"), entries(f, "sp9"), files(f, "sp1"), entries(f, "sp1"), rows(f)]).toEqual([["a.jsonl"], ENTRIES, [], [], [{ space: "sp9", watch: 45, logCursor: 3, messageCursor: 2 }]]);
	});

	test("a tick that fails at the cursors, which move first, leaves the sessions and the entries with the earlier tower, and the next tick takes them up", async () => {
		const f = await conversation();
		end(f, "sp1");
		f.world.space("sp9", f.repo);
		const db = path.join(f.state, "airport.db");
		const saved = fs.readFileSync(db);
		fs.writeFileSync(db, "not a database");
		fs.rmSync(`${db}-wal`, { force: true });
		fs.rmSync(`${db}-shm`, { force: true });
		await expect(giveTowers(f.ctx, false)).rejects.toThrow();
		expect([files(f, "sp1"), entries(f, "sp1"), files(f, "sp9"), entries(f, "sp9")]).toEqual([["a.jsonl"], ENTRIES, [], []]);
		fs.writeFileSync(db, saved);
		expect(await giveTowers(f.ctx, false)).toEqual(["sp9"]);
		expect([files(f, "sp9"), entries(f, "sp9"), files(f, "sp1"), rows(f)]).toEqual([["a.jsonl"], ENTRIES, [], [{ space: "sp9", watch: 45, logCursor: 3, messageCursor: 2 }]]);
	});

	test("a tick that fails at the entries, after the cursors moved, leaves the sessions with the earlier tower and a marker naming it, and the next tick finishes", async () => {
		const f = await conversation();
		end(f, "sp1");
		f.world.space("sp9", f.repo);
		const file = path.join(f.state, SCRATCHPAD_FILE);
		const saved = fs.readFileSync(file);
		const raw = new Database(file);
		raw.run("DROP TABLE entries");
		raw.close();
		await expect(giveTowers(f.ctx, false)).rejects.toThrow();
		expect([files(f, "sp1"), files(f, "sp9"), rows(f)]).toEqual([["a.jsonl"], [], [{ space: "sp9", watch: 45, logCursor: 3, messageCursor: 2 }]]);
		expect(fs.readFileSync(path.join(paths(f.state, "sp9").dir, "taken-from"), "utf8")).toBe("sp1");
		for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${file}${suffix}`, { force: true });
		fs.writeFileSync(file, saved);
		expect(await giveTowers(f.ctx, false)).toEqual(["sp9"]);
		expect([files(f, "sp9"), entries(f, "sp9"), files(f, "sp1"), entries(f, "sp1"), fs.existsSync(path.join(paths(f.state, "sp9").dir, "taken-from"))]).toEqual([["a.jsonl"], ENTRIES, [], [], false]);
	});

	test("a launch that fails after a take-up is retried with that tower alone: no other tower is taken into the same id", async () => {
		const f = await conversation();
		f.clock.now += 10_000;
		f.world.space("sp2", f.repo);
		await giveTowers(f.ctx, false);
		const pad = openScratchpad(path.join(f.state, SCRATCHPAD_FILE));
		try {
			pad.write("sp2", "newer note", false, 5);
		} finally {
			pad.dispose();
		}
		end(f, "sp1");
		end(f, "sp2");
		f.world.space("sp9", f.repo);
		f.world.fail.set("tab.new", "scripted failure");
		await expect(giveTowers(f.ctx, false)).rejects.toThrow("scripted failure");
		f.world.fail.delete("tab.new");
		expect(await giveTowers(f.ctx, false)).toEqual(["sp9"]);
		expect([entries(f, "sp9"), files(f, "sp9"), files(f, "sp1"), entries(f, "sp1")]).toEqual([[[4, "newer note", false]], [], ["a.jsonl"], ENTRIES]);
	});

	test("a newer earlier tower whose controller terminal is live is passed over for an older one that is not", async () => {
		const f = await conversation();
		f.clock.now += 10_000;
		f.world.space("sp2", f.repo);
		await giveTowers(f.ctx, false);
		fs.mkdirSync(paths(f.state, "sp2").ompSessions, { recursive: true });
		fs.writeFileSync(path.join(paths(f.state, "sp2").ompSessions, "b.jsonl"), "newer");
		end(f, "sp1");
		end(f, "sp2", false);
		f.world.space("sp3", f.repo);
		await giveTowers(f.ctx, false);
		expect([files(f, "sp3"), entries(f, "sp3"), files(f, "sp2")]).toEqual([["a.jsonl"], ENTRIES, ["b.jsonl"]]);
	});

	test("a tower that has a store takes nothing when its lost tab is made again", async () => {
		const f = await conversation();
		f.world.space("sp9", f.repo);
		await giveTowers(f.ctx, false);
		end(f, "sp1");
		f.world.closeTab(controllerOf(f, "sp9").tab);
		expect(await tick(f.ctx, true)).toEqual({ created: ["sp9"], errors: [], active: false });
		expect([files(f, "sp9"), entries(f, "sp9"), files(f, "sp1"), entries(f, "sp1")]).toEqual([[], [], ["a.jsonl"], ENTRIES]);
	});

	test("a take-up works when the earlier tower's files exist but no scratchpad or ticket file does, and makes neither", async () => {
		const f = await staffed();
		fs.mkdirSync(paths(f.state, "sp1").ompSessions, { recursive: true });
		fs.writeFileSync(path.join(paths(f.state, "sp1").ompSessions, "a.jsonl"), "the conversation");
		end(f, "sp1");
		f.world.space("sp9", f.repo);
		expect(await giveTowers(f.ctx, false)).toEqual(["sp9"]);
		expect([files(f, "sp9"), files(f, "sp1"), fs.existsSync(path.join(f.state, SCRATCHPAD_FILE)), fs.existsSync(path.join(f.state, "airport.db"))]).toEqual([["a.jsonl"], [], false, false]);
	});

	test("two workspaces on one repository that come back in one tick each take up the tower made for their own folder, not the newest", async () => {
		const f = fixture();
		f.world.space("sp1", f.repo);
		await giveTowers(f.ctx, false);
		f.clock.now += 10_000;
		// The same repository, from a workspace made in another folder.
		f.world.space("sp2", f.plain, f.linked);
		await giveTowers(f.ctx, false);
		for (const [id, name] of [["sp1", "a.jsonl"], ["sp2", "b.jsonl"]]) {
			fs.mkdirSync(paths(f.state, id).ompSessions, { recursive: true });
			fs.writeFileSync(path.join(paths(f.state, id).ompSessions, name), id);
		}
		end(f, "sp1");
		end(f, "sp2");
		f.world.space("sp3", f.repo);
		f.world.space("sp4", f.plain, f.linked);
		await giveTowers(f.ctx, false);
		expect([files(f, "sp3"), files(f, "sp4")]).toEqual([["a.jsonl"], ["b.jsonl"]]);
	});
});
