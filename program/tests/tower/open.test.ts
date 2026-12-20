import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { type Interactive } from "../../tower/types.ts";
import { choose, open } from "../../tower/open.ts";
import { type Context } from "../../../core/host/run.ts";
import { paths } from "../../../core/store/store.ts";
import { fixture, gitSandbox } from "../../../testing/world.ts";
import { staffed } from "../../../testing/program-world.ts";

gitSandbox();

describe("the folder chooser", () => {
	/** A chooser that is quit in `folder`, or without one: it writes the folder to the last file its command line names, or to the one its environment names. */
	const quitIn = (folder?: string): Interactive => async (cmd, options) => {
		if (folder) fs.writeFileSync(options.env.LAZYGIT_NEW_DIR_FILE ?? cmd[4], folder);
		return 0;
	};

	test("choose runs yazi where it was started, with two files of its own, opens a workspace in the folder yazi was quit in, gives it its tower and shows the tower tab", async () => {
		const f = await staffed();
		const before = f.world.order().length;
		const started: unknown[] = [];
		let dir = "";
		await choose(f.ctx, "yazi", f.repo, async (cmd, options) => {
			started.push({ cmd: [cmd[0], cmd[1], path.basename(cmd[2]), cmd[3], path.basename(cmd[4])], cwd: options.cwd, named: Object.keys(options.env) });
			dir = path.dirname(cmd[4]);
			expect(path.dirname(cmd[2])).toBe(dir);
			fs.writeFileSync(cmd[4], `${f.linked}\n`);
			return 0;
		});
		expect(started).toEqual([{ cmd: ["yazi", "--chooser-file", "picked", "--cwd-file", "folder"], cwd: f.repo, named: ["YAZI_CONFIG_HOME"] }]);
		expect(fs.existsSync(dir)).toBe(false);
		expect(f.world.order()[before]).toBe("space.new");
		expect(f.world.did("space.new")).toEqual([{ folder: f.linked }]);
		const opened = f.world.spaces.find(space => space.folder === f.linked);
		expect(opened?.tabs.map(entry => entry.name)).toEqual(["tower", "1"]);
		expect(f.world.shown).toEqual({ space: opened?.id ?? null, tab: opened?.tabs[0].id ?? null, pane: `p-${opened?.tabs[0].terminals[0]}` });
	});

	test("choose in a folder with neither git nor an entry opens the workspace with a plain omp tab and no tower, and says so", async () => {
		const f = fixture();
		const sp3 = f.world.space("sp3", f.repo);
		f.world.shown = { space: "sp3", tab: sp3.tabs[0].id };

		const said = await choose(f.ctx, "yazi", f.repo, quitIn(f.plain));

		const made = f.world.spaces.find(space => space.id !== "sp3")!;
		expect(f.world.did("tab.new")).toEqual([{ space: made.id, name: "omp", folder: f.plain, argv: ["omp"], focus: true }]);
		expect(said).toContain(`${f.plain} is plain omp, not an airport`);
		expect(fs.existsSync(paths(f.state, made.id).dir)).toBe(false);
	});

	test("yazi runs on a config folder of its own: the person's entries linked, and their keymap with Enter, q and Q put first; without a config of theirs, those three alone", async () => {
		const f = await staffed();
		const theirs = path.join(f.plain, "yazi");
		fs.mkdirSync(theirs);
		fs.writeFileSync(path.join(theirs, "theme.toml"), "");
		fs.writeFileSync(path.join(theirs, "keymap.toml"), `[mgr]\nprepend_keymap = [\n\t{ on = "<Enter>", run = "noop", desc = "Disabled" },\n]\n\n[pick]\nkeymap = []\n`);
		const keys = [{ on: "<Enter>", run: "open" }, { on: "q", run: "quit" }, { on: "Q", run: "quit --no-cwd-file" }];
		const seen: unknown[] = [];
		for (const env of [{ YAZI_CONFIG_HOME: theirs }, { XDG_CONFIG_HOME: path.join(f.plain, "none") }]) {
			await choose({ ...f.ctx, env }, "yazi", f.repo, async (_cmd, options) => {
				const config = options.env.YAZI_CONFIG_HOME;
				const links = fs.readdirSync(config).filter(entry => entry !== "keymap.toml").map(entry => fs.readlinkSync(path.join(config, entry)));
				seen.push({ links, keymap: Bun.TOML.parse(fs.readFileSync(path.join(config, "keymap.toml"), "utf8")) });
				return 0;
			});
		}
		expect(seen).toEqual([
			{ links: [path.join(theirs, "theme.toml")], keymap: { mgr: { prepend_keymap: [...keys, { on: "<Enter>", run: "noop", desc: "Disabled" }] }, pick: { keymap: [] } } },
			{ links: [], keymap: { mgr: { prepend_keymap: keys } } },
		]);
	});

	test("Enter in yazi picks the highlighted entry over the folder yazi is in: a folder is opened as it is, a file by the folder it is in", async () => {
		const f = await staffed();
		const inner = path.join(f.plain, "inner");
		fs.mkdirSync(inner);
		fs.writeFileSync(path.join(inner, "notes.txt"), "x\n");
		for (const picked of [inner, path.join(inner, "notes.txt")]) {
			await choose(f.ctx, "yazi", f.repo, async cmd => {
				fs.writeFileSync(cmd[2], `${picked}\n`);
				fs.writeFileSync(cmd[4], f.repo);
				return 0;
			});
		}
		expect(f.world.did("space.new")).toEqual([{ folder: inner }, { folder: inner }]);
	});

	test("yazi quit without a folder runs no command; quit in the folder it began in, it opens a workspace there", async () => {
		const f = await staffed();
		const before = f.world.calls.length;
		await choose(f.ctx, "yazi", f.repo, quitIn());
		expect(f.world.calls.slice(before)).toEqual([]);
		await choose(f.ctx, "yazi", f.repo, quitIn(f.repo));
		expect(f.world.did("space.new")).toEqual([{ folder: f.repo }]);
	});

	test("lazygit gets the file in its environment; ending at the top of the repository it began in, by any name of it or begun in a folder inside it, opens nothing, as does ending where it began outside any repository; ending elsewhere opens a workspace", async () => {
		const f = await staffed();
		const link = path.join(f.plain, "link-to-repo");
		fs.symlinkSync(f.repo, link);
		const inner = path.join(f.repo, "inner");
		fs.mkdirSync(inner);
		const started: unknown[] = [];
		await choose(f.ctx, "lazygit", link, async (cmd, options) => {
			started.push({ cmd, cwd: options.cwd, named: Object.keys(options.env) });
			fs.writeFileSync(options.env.LAZYGIT_NEW_DIR_FILE, f.repo);
			return 0;
		});
		expect(started).toEqual([{ cmd: ["lazygit"], cwd: link, named: ["LAZYGIT_NEW_DIR_FILE"] }]);
		await choose(f.ctx, "lazygit", inner, quitIn(f.repo));
		await choose(f.ctx, "lazygit", f.plain, quitIn(f.plain));
		expect(f.world.did("space.new")).toEqual([]);
		await choose(f.ctx, "lazygit", link, quitIn(f.plain));
		expect(f.world.did("space.new")).toEqual([{ folder: f.plain }]);
	});

	test("an unknown chooser, one that is not installed and one that fails are errors, and no command is run", async () => {
		const f = await staffed();
		const before = f.world.calls.length;
		await expect(choose(f.ctx, "finder", f.repo, quitIn(f.plain))).rejects.toThrow("choose needs a chooser: yazi or lazygit");
		await expect(choose(f.ctx, undefined, f.repo, quitIn(f.plain))).rejects.toThrow("choose needs a chooser: yazi or lazygit");
		await expect(choose(f.ctx, "yazi", f.repo, async () => 127)).rejects.toThrow("yazi is not on PATH");
		await expect(choose(f.ctx, "lazygit", f.repo, async () => 2)).rejects.toThrow("lazygit exited 2");
		expect(f.world.calls.slice(before)).toEqual([]);
	});

	type Answer = { code: number; body: unknown };
	/** What `herdr-app ls` and `hc ls` both answer: two workspaces, the second shown, and the terminals that run. */
	const listed = (terminals: unknown[]): Answer => ({ code: 0, body: { spaces: [{ id: "s1", folder: "/w/one", active: false }, { id: "s2", folder: "/w/two", active: true }], terminals } });
	const LISTS = [["herdr-app", "ls"], ["hc", "ls", "--json"]];
	const RUN_YAZI = ["hc", "run", "--bg", "--json", "--no-parent", "--rm", "--name", "enter-picks_shift-q-cancels", "--cwd", "/w/two", "--", "/i/airport", "choose", "yazi"];
	const PEEK_T9 = ["herdr-app", "do", "terminal.peek", '{"terminal":"t9"}'];

	/** A context whose commands `reply` answers (`{ok: true}` when it gives nothing), with the commands run and the waits made. */
	const scripted = (reply: (cmd: string[]) => Answer | undefined): { ctx: Context; calls: string[][]; waits: number[] } => {
		const calls: string[][] = [];
		const waits: number[] = [];
		const ctx: Context = {
			run: async cmd => {
				calls.push(cmd);
				const answer = reply(cmd) ?? { code: 0, body: { ok: true } };
				return { code: answer.code, stdout: JSON.stringify(answer.body), stderr: "" };
			},
			home: "/state", install: "/i", userHome: "/home/u", shell: "/bin/zsh", env: {},
			now: () => 0,
			sleep: async ms => {
				waits.push(ms);
			},
			random: () => 0,
		};
		return { ctx, calls, waits };
	};

	test("open starts the chooser in the shown workspace's folder as a terminal with no tab and no parent, named after the keys, and peeks at it; with no workspace shown it starts in the home folder", async () => {
		const shown = scripted(cmd => (cmd[1] === "ls" ? listed([{ address: "t1" }]) : cmd[1] === "run" ? { code: 0, body: { address: "t9" } } : undefined));
		await open(shown.ctx, "yazi");
		expect(shown.calls).toEqual([...LISTS, RUN_YAZI, PEEK_T9]);
		expect(shown.waits).toEqual([]);
		const none = scripted(cmd => (cmd[1] === "ls" ? { code: 0, body: { spaces: [], terminals: [] } } : cmd[1] === "run" ? { code: 0, body: { address: "t3" } } : undefined));
		await open(none.ctx, "lazygit");
		expect(none.calls[2].slice(6, 10)).toEqual(["--name", "ctrl-r-picks-repo_q-opens-it", "--cwd", "/home/u"]);
		expect(none.calls[2].slice(-3)).toEqual(["/i/airport", "choose", "lazygit"]);
	});

	test("the peek is tried again 300 ms later until Herdr knows the terminal", async () => {
		let refusals = 2;
		const unknown: Answer = { code: 1, body: { error: 'no running terminal "t9"' } };
		const late = scripted(cmd => (cmd[1] === "ls" ? listed([]) : cmd[1] === "run" ? { code: 0, body: { address: "t9" } } : refusals-- > 0 ? unknown : undefined));
		await open(late.ctx, "yazi");
		expect(late.calls.slice(3)).toEqual([PEEK_T9, PEEK_T9, PEEK_T9]);
		expect(late.waits).toEqual([300, 300]);
	});

	test("when the peek fails every time, open ends the terminal it started and gives Herdr's error; a terminal hc has already removed is done", async () => {
		const unknown: Answer = { code: 1, body: { error: 'no running terminal "t9"' } };
		const removed: Answer = { code: 1, body: { error: { kind: "not_found", message: "t9 was removed" } } };
		const failing = (killed: Answer) => scripted(cmd => (cmd[1] === "ls" ? listed([]) : cmd[1] === "run" ? { code: 0, body: { address: "t9" } } : cmd[1] === "kill" ? killed : unknown));
		const ended = failing({ code: 0, body: { address: "t9", state: "killed" } });
		await expect(open(ended.ctx, "yazi")).rejects.toThrow('herdr-app terminal.peek failed: no running terminal "t9"');
		expect(ended.calls.slice(3)).toEqual([...Array(10).fill(PEEK_T9), ["hc", "kill", "--json", "t9"]]);
		expect(ended.waits).toHaveLength(9);
		const gone = failing(removed);
		await expect(open(gone.ctx, "yazi")).rejects.toThrow('herdr-app terminal.peek failed: no running terminal "t9"');
		expect(gone.calls.at(-1)).toEqual(["hc", "kill", "--json", "t9"]);
	});

	test("asked again while the chooser's panel shows, open ends the chooser and starts none; a chooser whose panel was closed, or the other chooser, is ended and a fresh one peeked at; a kill that fails, or a failure of hc run, is an error and nothing is peeked at", async () => {
		const removed: Answer = { code: 1, body: { error: { kind: "not_found", message: "t4 was removed" } } };
		const ENDED = [...LISTS, ["herdr-app", "status"], ["hc", "kill", "--json", "t4"]];
		/** A Herdr where a terminal named `title` runs as t4 beside an unnamed one, and `overlays` show; hc answers the kill with `killed`. */
		const running = (title: string, overlays: string[], killed: Answer): ReturnType<typeof scripted> =>
			scripted(cmd => {
				if (cmd[1] === "ls") return listed([{ address: "t1" }, { address: "t4", name: title }]);
				if (cmd[1] === "status") return { code: 0, body: { overlays } };
				if (cmd[1] === "run") return { code: 0, body: { address: "t9" } };
				return cmd[1] === "kill" ? killed : undefined;
			});
		const shown = running("enter-picks_shift-q-cancels", ["toast", "layout"], removed);
		await open(shown.ctx, "yazi");
		expect(shown.calls).toEqual(ENDED);
		const hidden = running("enter-picks_shift-q-cancels", ["toast"], removed);
		await open(hidden.ctx, "yazi");
		expect(hidden.calls).toEqual([...ENDED, RUN_YAZI, PEEK_T9]);
		const other = running("ctrl-r-picks-repo_q-opens-it", ["layout"], { code: 0, body: { address: "t4", state: "killed" } });
		await open(other.ctx, "yazi");
		expect(other.calls).toEqual([...ENDED, RUN_YAZI, PEEK_T9]);
		const stuck = running("enter-picks_shift-q-cancels", [], { code: 1, body: { error: { kind: "io", message: "core is busy" } } });
		await expect(open(stuck.ctx, "yazi")).rejects.toThrow("hc kill failed: core is busy");
		expect(stuck.calls).toEqual(ENDED);
		const broken = scripted(cmd => (cmd[1] === "ls" ? listed([]) : { code: 1, body: { error: { kind: "spawn", message: "no such folder" } } }));
		await expect(open(broken.ctx, "yazi")).rejects.toThrow("hc run failed: no such folder");
		expect(broken.calls).toHaveLength(3);
		const unknown = scripted(() => undefined);
		await expect(open(unknown.ctx, "finder")).rejects.toThrow("open needs a chooser, a board or the tower: yazi or lazygit or tickets or tickets-tab or tower");
		expect(unknown.calls).toEqual([]);
	});

	test("open tickets shows the board as a popup when the shown workspace keeps none in a Tickets tab, and selects that tab, a shell beside the board or not, closing a popup board first, then gives the board the keyboard; with no workspace shown it refuses", async () => {
		const POPUP = ["herdr-app", "do", "mod.open", '{"name":"airport-tickets"}'];
		const FOCUS = ["herdr-app", "do", "airport-tickets.focus"];
		const tabs = (extra: unknown[]): Answer => ({ code: 0, body: { spaces: [{ id: "s1", active: false, tabs: [{ id: "tb9", name: "Tickets", terminals: [] }] }, { id: "s2", active: true, tabs: [{ id: "tb1", name: "tower", terminals: [{ terminal: "t4" }] }, ...extra] }] } });
		const herdr = (extra: unknown[], overlays: string[]) => scripted(cmd => (cmd[1] === "ls" ? tabs(extra) : cmd[1] === "status" ? { code: 0, body: { overlays } } : undefined));
		const fresh = herdr([{ id: "tb2", name: "tickets", terminals: [] }], []);
		await open(fresh.ctx, "tickets");
		expect(fresh.calls).toEqual([["herdr-app", "ls"], POPUP]);
		for (const terminals of [[], [{ terminal: "t8" }]]) {
			const kept = herdr([{ id: "tb3", name: "Tickets", terminals }], ["toast"]);
			await open(kept.ctx, "tickets");
			expect(kept.calls).toEqual([["herdr-app", "ls"], ["herdr-app", "status"], ["herdr-app", "do", "tab.select", '{"id":"tb3"}'], FOCUS]);
		}
		const both = herdr([{ id: "tb3", name: "Tickets", terminals: [] }], ["airport-tickets"]);
		await open(both.ctx, "tickets");
		expect(both.calls).toEqual([["herdr-app", "ls"], ["herdr-app", "status"], POPUP, ["herdr-app", "do", "tab.select", '{"id":"tb3"}'], FOCUS]);
		const none = scripted(cmd => (cmd[1] === "ls" ? { code: 0, body: { spaces: [{ id: "s1", active: false, tabs: [] }] } } : undefined));
		await expect(open(none.ctx, "tickets")).rejects.toThrow("open tickets needs a workspace");
		expect(none.calls).toEqual([["herdr-app", "ls"]]);
	});

	test("open tickets-tab keeps the board: it closes a popup board, then makes the workspace's Tickets tab holding the mod, given the workspace's id, or selects the one it has, and gives the board the keyboard", async () => {
		const POPUP = ["herdr-app", "do", "mod.open", '{"name":"airport-tickets"}'];
		const FOCUS = ["herdr-app", "do", "airport-tickets.focus"];
		const herdr = (tabs: unknown[], overlays: string[]) => scripted(cmd => (cmd[1] === "ls" ? { code: 0, body: { spaces: [{ id: "s2", active: true, tabs }] } } : cmd[1] === "status" ? { code: 0, body: { overlays } } : undefined));
		const fromPopup = herdr([], ["airport-tickets"]);
		await open(fromPopup.ctx, "tickets-tab");
		expect(fromPopup.calls).toEqual([["herdr-app", "ls"], ["herdr-app", "status"], POPUP, ["herdr-app", "do", "tab.new", '{"space":"s2","name":"Tickets","mod":"airport-tickets","props":{"space":"s2"}}'], FOCUS]);
		const plain = herdr([], []);
		await open(plain.ctx, "tickets-tab");
		expect(plain.calls.slice(2)).toEqual([["herdr-app", "do", "tab.new", '{"space":"s2","name":"Tickets","mod":"airport-tickets","props":{"space":"s2"}}'], FOCUS]);
		const kept = herdr([{ id: "tb3", name: "Tickets" }], []);
		await open(kept.ctx, "tickets-tab");
		expect(kept.calls.slice(2)).toEqual([["herdr-app", "do", "tab.select", '{"id":"tb3"}'], FOCUS]);
	});
});
