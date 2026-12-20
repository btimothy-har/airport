import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { main } from "../program/cli/cli.ts";
import { type Run } from "../core/host/run.ts";
import { type Flight, load, paths } from "../core/store/store.ts";
import { addFlight, type Fixture, register, ticketsOf } from "./world.ts";
import { staffed } from "./program-world.ts";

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


export const USAGE = "usage: airport new | start <flight> | assign <flight> <ticket> [text...] | send <flight> [text...] | close <flight> | status [--json [--with-text]] | sessions [<flight>] [--limit <n>] | flightplan show <flight> | flightplan continue <flight> <holds> <words...> | flightplan approve <flight> <holds> [words...] | flightplan refuse <flight> <holds> <reason...> | tickets [--closed] | ticket <n> [--json [--space <id>]] | scratchpad [--space <id>] [--struck] | board <space id> [--scope tower|all|<place key>] [--assignee <name>|-] [--label <name>] [--find <text>] | open <yazi|lazygit|tickets|tickets-tab|tower> | tower release [<folder>] | place set|list|show|remove ... | install <herdr home> [--server <path> | --local] | server-agent <on|off|restart|status> | upgrade [<version>] [--force] | park | version";
export const NEW_USAGE = "new needs JSON on stdin: {id?, title, charter, repo?, effort?}";
export const REOPEN = "Close and reopen an open ticket board: it keeps the earlier version's script.";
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
