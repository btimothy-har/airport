import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { main } from "../program/cli/cli.ts";
import { type Context, type Run } from "../core/host/run.ts";
import { airportHome, type Flight, load, paths } from "../core/store/store.ts";
import { addFlight, type Fixture, giveTowers, register, staffed, ticketsOf } from "./world.ts";

const tempDirs: string[] = [];

export const cleanTempDirs = (): void => {
	for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
};

export type Reply = { code?: number; stdout?: string; stderr?: string };

export interface Harness {
	io: Parameters<typeof main>[1];
	out: string[];
	err: string[];
	calls: string[][];
	userHome: string;
}

/** The io `main` gets, with every command answered by `reply`, `stdin` as its input and the airport's folders in a temp folder. */
export const harness = (reply: (cmd: string[]) => Reply, stdin = ""): Harness => {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-cli-")));
	tempDirs.push(root);
	const install = path.join(root, "airport");
	const userHome = path.join(root, "home");
	fs.mkdirSync(path.join(install, "prompts", "templates"), { recursive: true });
	fs.mkdirSync(userHome);
	fs.writeFileSync(path.join(install, "prompts", "templates", "CONTROLLER_TEMPLATE.md"), "controller of {{label}} {{scope}}\n");
	fs.writeFileSync(path.join(install, "prompts", "templates", "FLIGHT_TEMPLATE.md"), "flight of {{label}} {{scope}}\n");
	const out: string[] = [];
	const err: string[] = [];
	const calls: string[][] = [];
	const run: Run = async cmd => {
		calls.push(cmd);
		const answer = reply(cmd);
		return { code: answer.code ?? 0, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
	};
	const io: Harness["io"] = {
		run,
		interactive: async () => 0,
		anyKey: async () => {
			err.push("(a key)");
		},
		env: { AIRPORT_HOME: path.join(root, "state") },
		cwd: root,
		install,
		userHome,
		stdin: async () => stdin,
		out: text => out.push(text),
		err: text => err.push(text),
		now: () => 1_000,
		random: () => 0,
		sleep: async () => {},
	};
	return { io, out, err, calls, userHome };
};

export const json = (body: unknown): Reply => ({ stdout: JSON.stringify(body) });

/** The context `main` builds from a harness's io, which `giveTowers` needs to give a workspace its tower before a tick; resolves to the workspaces that got one. */
export const towersOf = (h: Harness, restore = false): Promise<string[]> => {
	const ctx: Context = { run: h.io.run, home: airportHome(h.io.env), install: h.io.install, userHome: h.io.userHome, shell: "/bin/zsh", env: h.io.env, now: h.io.now, sleep: h.io.sleep, random: h.io.random };
	return giveTowers(ctx, restore);
};

/** A Herdr window with no workspace, or with `open` a workspace at the home folder that a person opened, whose only tab is a shell; `controller` is the status `hc get` shows for the tower's terminal. The airport makes no workspace of its own: `space.new` is not answered. */
export const emptyWindow = (userHome: () => string, controller: { app: string; state: string } | null = { app: "omp", state: "idle" }, open = false) => {
	const tabs: { id: string; name: string; terminals: { terminal: string; pane: string }[] }[] = open ? [{ id: "tb1", name: "1", terminals: [{ terminal: "t1", pane: "p1" }] }] : [];
	let nextPane = 10;
	return (cmd: string[]): Reply => {
		const [program, a, b, c] = cmd;
		if (program === "git") return { code: 128, stderr: "fatal: not a git repository (or any of the parent directories): .git" };
		if (program === "hc" && a === "ls") return json({ terminals: [] });
		if (program === "hc" && a === "get") return json({ cwd: userHome(), status: b === "t2" ? controller : null, foreground: { name: "zsh", cwd: userHome() }, labels: {} });
		if (program === "herdr-app" && a === "ls") return json({ spaces: tabs.length > 0 ? [{ id: "sp1", folder: userHome(), machine: null, tabs }] : [] });
		if (program === "herdr-app" && a === "do") {
			const args = JSON.parse(c) as { id?: string; mod?: string; pane?: string };
			if (b === "tab.new") {
				tabs.push({ id: "tb2", name: "tower", terminals: [{ terminal: "t2", pane: "p2" }] });
				return json({ space: "sp1", tab: "tb2", terminal: "t2" });
			}
			if (b === "tab.move") {
				tabs.reverse();
				return json({ ok: true });
			}
			if (b === "tab.close") {
				tabs.splice(tabs.findIndex(tab => tab.id === args.id), 1);
				return json({ ok: true });
			}
			if (b === "pane.split") {
				const id = ++nextPane;
				const pane = `p${id}`;
				if (args.mod) return json({ pane });
				const terminal = `t${id}`;
				tabs.find(tab => tab.terminals.some(entry => entry.pane === args.pane))?.terminals.push({ terminal, pane });
				return json({ pane, terminal });
			}
			if (b === "space.move") return json({ ok: true });
		}
		throw new Error(`unexpected command: ${cmd.join(" ")}`);
	};
};

export const USAGE = "usage: airport new | start <flight> | assign <flight> <ticket> [text...] | send <flight> [text...] | close <flight> | status [--json [--with-text]] | sessions [<flight>] [--limit <n>] | flightplan show <flight> | flightplan continue <flight> <holds> <words...> | flightplan approve <flight> <holds> [words...] | flightplan refuse <flight> <holds> <reason...> | tickets [--closed] | ticket <n> [--json [--space <id>]] | scratchpad [--space <id>] [--struck] | inbox list <space id> [--archived] | inbox thread <space id> <thread> [--seen] | inbox write <space id> --text <text> [--thread <id> | --subject <text>] [--send-now] | inbox move <space id> <message> --subject <text> | inbox set <space id> <thread> [--labels a,b] [--archive <message> | --unarchive] | board <space id> [--scope tower|all|<place key>] [--assignee <name>|-] [--label <name>] [--find <text>] | open <yazi|lazygit|tickets|tickets-tab|inbox|tower> | tick [--boot] | install <herdr home> | upgrade [<version>] [--force] | park | version";
export const NEW_USAGE = "new needs JSON on stdin: {id?, title, charter, repo?, effort?}";
export const REOPEN = "Close and reopen an open ticket board or inbox pane: it keeps the earlier version's script.";
export const FLIGHT_STDIN = JSON.stringify({ id: "a", title: "Checkout flow", charter: "Build the checkout." });

export interface InController {
	f: Fixture;
	io: Harness["io"];
	out: string[];
	err: string[];
}

/** A staffed workspace `sp1` whose scripted Herdr answers every command, and the io of an `airport` run from its controller; `env` adds to the environment. */
export const inController = async (stdin = "", env: NodeJS.ProcessEnv = {}): Promise<InController> => {
	const f = await staffed();
	const controller = load(paths(f.state, "sp1"))?.controller;
	const out: string[] = [];
	const err: string[] = [];
	f.world.calls.length = 0;
	const io: Harness["io"] = {
		run: f.world.run,
		interactive: async () => 0,
		anyKey: async () => {},
		env: { AIRPORT_HOME: f.state, HC_TERMINAL_ID: controller?.terminal, ...env },
		cwd: f.repo,
		install: f.install,
		userHome: f.userHome,
		stdin: async () => stdin,
		out: text => out.push(text),
		err: text => err.push(text),
		now: f.ctx.now,
		random: f.ctx.random,
		sleep: f.ctx.sleep,
	};
	return { f, io, out, err };
};

/** A live flight that has reported in from the linked worktree, so `assign` may tell it. */
export const placed = (f: Fixture, id = "a", overrides: Partial<Flight> = {}): Flight => {
	const added = addFlight(f, id, overrides);
	register(f, added, f.linked);
	return added;
};

/** Files `count` tickets in the fixture's repository and puts them in the queue. */
export const fileReady = (f: Fixture, count: number): void => {
	const t = ticketsOf(f);
	try {
		const key = path.join(f.repo, ".git");
		for (let n = 1; n <= count; n++) t.ready(key, [t.file({ repo: key, repoLabel: "alpha", title: "Fix it", body: "details", by: "controller:sp1" }, f.clock.now).id], "controller:sp1", f.clock.now);
	} finally {
		t.dispose();
	}
};

export const storedFlights = (f: Fixture): Flight[] | undefined => load(paths(f.state, "sp1"))?.flights;
