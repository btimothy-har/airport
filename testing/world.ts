import { afterAll, beforeAll } from "bun:test";
import * as path from "node:path";
import type { Run } from "../core/host/run.ts";
import type { Flight, WorkingCopy } from "../core/store/store.ts";

const ENV_KEYS = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"] as const;

/** Registers, for the test file that calls it at its top level, the git environment. */
export function gitSandbox(): void {
	const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
	beforeAll(() => {
		for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
		process.env.GIT_CONFIG_GLOBAL = "/dev/null";
		process.env.GIT_CONFIG_NOSYSTEM = "1";
	});
	afterAll(() => {
		for (const key of ENV_KEYS) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
	});
}

export const git = (cwd: string, ...args: string[]): void => {
	const proc = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd });
	if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
};

interface FakeTerminal {
	cwd: string;
	state: "live" | "finished";
	status: { app: string; state: string } | null;
	/** When the agent status last changed, in epoch milliseconds, as `hc get` reports it; `hc ls` has none. */
	status_ms?: number;
	/** The terminal's root process, which `hc get` reports; a test deletes it to script an `hc` that does not. */
	pid?: number;
	/** The command the terminal was started with, as `hc get` reports it; a plain shell after herdr-core lost it. */
	argv: string[];
	/** `pid` is the terminal's own when its own shell is in front, and another process's when a program runs in front. */
	foreground: { name: string; pid?: number; cwd: string; argv: string[] };
	/** The terminal an `hc run --parent` named. */
	parent: string | null;
	/** The `hc run --name`; none for a terminal Herdr made. */
	name: string | null;
	/** The terminal's own labels (`hc run --label` or `hc label`); `hc get` adds workspace labels. */
	labels: Record<string, string>;
	/** `created_ms` of `hc get`: when the core made the terminal, in the clock of the airport's `ctx.now()`. A test deletes it to script an `hc` that gives none. */
	createdMs?: number;
}
/** A tab's panes as Herdr keeps them: a binary tree of splits whose leaves are terminals and mod panes. `ls` lists only the terminals. */
export type PaneNode =
	| { kind: "terminal"; pane: string; terminal: string }
	| { kind: "mod"; pane: string; mod: string; props: unknown }
	| { kind: "row" | "column"; children: [PaneNode, PaneNode] };
interface FakeTab {
	id: string;
	name: string;
	terminals: string[];
	/** Set for a tab the world made; a test that pushes a tab of its own has none. */
	tree?: PaneNode;
}

const terminalLeaf = (terminal: string): PaneNode => ({ kind: "terminal", pane: `p-${terminal}`, terminal });
/** `node` with the leaf `pane` split in the direction of `kind`, the new leaf after it. */
const splitLeaf = (node: PaneNode, pane: string, leaf: PaneNode, kind: "row" | "column"): PaneNode =>
	"children" in node
		? { ...node, children: node.children.map(child => splitLeaf(child, pane, leaf, kind)) as [PaneNode, PaneNode] }
		: node.pane === pane
			? { kind, children: [node, leaf] }
			: node;
/** `node` without the leaf `pane`; its sibling takes the place of their split. */
const withoutLeaf = (node: PaneNode, pane: string): PaneNode | undefined => {
	if (!("children" in node)) return node.pane === pane ? undefined : node;
	const [first, second] = node.children.map(child => withoutLeaf(child, pane));
	return first && second ? { ...node, children: [first, second] } : (first ?? second);
};
interface FakeSpace {
	id: string;
	folder: string;
	machine: string | null;
	tabs: FakeTab[];
}
type Args = Record<string, unknown>;
type Result = { code: number; stdout: string; stderr: string };
/** What `hc wait` prints. */
interface WaitReply {
	reason: string;
	ended: boolean;
	exit_code: number | null;
}
/** One `hc run` of the airport's shape, taken apart. */
interface LaunchCall {
	parent?: string;
	name: string;
	cwd: string;
	labels: Record<string, string>;
	/** Everything after `--`: `[<shell>, "-lic", <line>, "flight", <charter>, <id>, <flight.yml>, <home>, <space>, <extension>, <repo key>, <repo label>, <repo main>, <role file>, <title>]`, and the omp session id to resume after the title when the line resumes one. */
	argv: string[];
}

const reply = (body: unknown, code = 0): Result => ({ code, stdout: JSON.stringify(body), stderr: "" });
const hcError = (kind: string, message: string): Result => reply({ error: { kind, message } }, 1);

/** The index of the terminal address in each `hc` command that names one. */
const TERMINAL_ARG: Record<string, number> = { get: 1, wait: 1, read: 1, kill: 2, rm: 2, send: 2 };

/** An `hc run` as the airport makes it; undefined for any other shape. */
function parseRun(args: string[]): LaunchCall | undefined {
	const dash = args.indexOf("--");
	if (args[0] !== "run" || dash < 0) return undefined;
	const flags = args.slice(1, dash);
	const argv = args.slice(dash + 1);
	const fixed = ["--bg", "--json", "--outlive-parent", "--no-notify"];
	if (fixed.some((flag, index) => flags[index] !== flag)) return undefined;
	const rest = flags.slice(fixed.length);
	const parent = rest[0] === "--parent" ? rest.splice(0, 2)[1] : undefined;
	if (rest.length < 4 || rest.length % 2 !== 0 || rest[0] !== "--name" || rest[2] !== "--cwd") return undefined;
	if (argv.length < 15 || argv.length > 18 || argv[1] !== "-lic" || argv[3] !== "flight") return undefined;
	const labels: Record<string, string> = {};
	for (let i = 4; i < rest.length; i += 2) {
		const eq = rest[i + 1].indexOf("=");
		if (rest[i] !== "--label" || eq <= 0) return undefined;
		labels[rest[i + 1].slice(0, eq)] = rest[i + 1].slice(eq + 1);
	}
	return { parent, name: rest[1], cwd: rest[3], labels, argv };
}

/**
 * A scripted Herdr window, herdr-core and omp. It answers the commands the airport runs (`hc get`, `ls`, `send`, `run`,
 * `wait`, `read`, `kill` and `rm`, `herdr-app ls`, `status` and `do`) and runs git for real; any other command throws, so a test fails
 * when the code runs one. A launched flight is a live terminal showing an agent; what omp does inside it, a test scripts with
 * `setState`.
 */
export class World {
	spaces: FakeSpace[] = [];
	/** Mod popups currently showing, by name: `mod.open` toggles one and `herdr-app status` lists them. */
	overlays: string[] = [];
	terminals = new Map<string, FakeTerminal>();
	shown: { space: string | null; tab: string | null; pane?: string } = { space: null, tab: null };
	calls: string[][] = [];
	/** Error text by command (`ls`, `tab.move`), or by command and its `space` or `id` (`tab.new:sp1`). */
	fail = new Map<string, string>();
	/** Called with each command before it is answered; a test uses it to let time pass. */
	before?: (cmd: string[]) => void;
	/** An `hc` failure by subcommand (`send`) or by subcommand and terminal (`send:t5`): exit 1 and `{"error": {kind, message}}`. */
	hcFail = new Map<string, { kind: string; message: string }>();
	/** What `hc wait` prints by terminal; without an entry a live terminal times out and a finished one reports its exit. */
	waits = new Map<string, WaitReply>();
	/** The `hc wait` reply of the terminal the next `hc run` makes: a failed launch is scripted before its address is known. */
	nextWait?: WaitReply;
	/** What `hc read` prints by terminal; a terminal without an entry has printed nothing. */
	screens = new Map<string, string>();
	#next = 100;
	#lastPid = 4000;

	/** Adds a terminal running a shell in `cwd` and returns its address. */
	shell(cwd: string): string {
		const address = `t${++this.#next}`;
		const pid = ++this.#lastPid;
		this.terminals.set(address, {
			cwd,
			state: "live",
			status: null,
			pid,
			argv: ["/bin/zsh", "-l"],
			foreground: { name: "zsh", pid, cwd, argv: ["/bin/zsh", "-l"] },
			parent: null,
			name: null,
			labels: {},
			createdMs: 0,
		});
		return address;
	}

	/** Adds a space with one tab whose terminal is a shell in `cwd`. */
	space(id: string, folder: string, cwd = folder, machine: string | null = null): FakeSpace {
		const tab = `tb${++this.#next}`;
		const first = this.shell(cwd);
		const space: FakeSpace = { id, folder, machine, tabs: [{ id: tab, name: "1", terminals: [first], tree: terminalLeaf(first) }] };
		this.spaces.push(space);
		return space;
	}

	/** The terminal at `address`; a test that names one that does not exist is wrong. */
	terminal(address: string): FakeTerminal {
		const terminal = this.terminals.get(address);
		if (!terminal) throw new Error(`no terminal ${address} in the world`);
		return terminal;
	}

	/** The tab and space holding `pane`: a terminal's `p-<address>`. */
	#pane(pane: string): { space: FakeSpace; tab: FakeTab } | undefined {
		for (const space of this.spaces) {
			for (const tab of space.tabs) {
				if (tab.terminals.some(terminal => `p-${terminal}` === pane)) return { space, tab };
			}
		}
		return undefined;
	}

	/** The split tree of a tab the world made. */
	treeOf(tab: string): PaneNode | undefined {
		return this.spaces.flatMap(space => space.tabs).find(candidate => candidate.id === tab)?.tree;
	}

	/** Closes one pane, as a person closing it or its shell exiting does: a terminal ends, and a tab left with no pane closes. */
	closePane(pane: string): void {
		const found = this.#pane(pane);
		if (!found) return;
		const { tab } = found;
		const terminal = tab.terminals.find(address => `p-${address}` === pane);
		if (terminal) {
			tab.terminals = tab.terminals.filter(address => address !== terminal);
			this.terminal(terminal).state = "finished";
		}
		tab.tree = tab.tree && withoutLeaf(tab.tree, pane);
		if (tab.terminals.length === 0 && !tab.tree) this.closeTab(tab.id);
	}

	/**
	 * Closes a tab the way Herdr does: its terminals end, and a space left without tabs goes. Closing the shown tab shows
	 * a remaining tab of its space (seen on Herdr 0.1.16 with one left: it was shown and had the keyboard); with none left, nothing is shown.
	 */
	closeTab(id: string): void {
		for (const space of this.spaces) {
			const tab = space.tabs.find(candidate => candidate.id === id);
			if (!tab) continue;
			for (const address of tab.terminals) {
				const terminal = this.terminals.get(address);
				if (terminal) terminal.state = "finished";
			}
			space.tabs = space.tabs.filter(candidate => candidate !== tab);
			if (this.shown.tab === id) this.shown = space.tabs.length > 0 ? { space: space.id, tab: space.tabs[0].id } : { space: null, tab: null };
		}
		this.spaces = this.spaces.filter(space => space.tabs.length > 0);
	}

	/** The arguments of every `herdr-app do <command>` call so far. */
	did(command: string): Args[] {
		return this.calls.filter(call => call[0] === "herdr-app" && call[1] === "do" && call[2] === command).map(call => JSON.parse(call[3]) as Args);
	}

	/** The names of the `herdr-app do` commands so far, in order. */
	order(): string[] {
		return this.calls.filter(call => call[0] === "herdr-app" && call[1] === "do").map(call => call[2]);
	}

	/** Every `hc send` call so far. */
	sent(): string[][] {
		return this.calls.filter(call => call[0] === "hc" && call[1] === "send");
	}

	/** Every call so far that starts with `prefix`: `ran("hc", "kill")`, `ran("git")`. */
	ran(...prefix: string[]): string[][] {
		return this.calls.filter(call => prefix.every((word, index) => call[index] === word));
	}

	/** Puts a terminal in a state: `live` with the agent `status` it shows (none: a plain shell), `finished`, or `gone`, which `hc ls` no longer lists. */
	setState(address: string, state: "live" | "finished" | "gone", status: string | null = null): void {
		const terminal = this.terminal(address);
		if (state === "gone") {
			this.terminals.delete(address);
			return;
		}
		terminal.state = state;
		terminal.status = state === "live" && status !== null ? { app: "omp", state: status } : null;
	}

	/** Makes an `hc` command fail with an hc error of `kind`, for every terminal or for `terminal` only: `failHc("ls", "internal")`, `failHc("kill", "denied", "no", "t5")`. */
	failHc(command: string, kind: string, message = `scripted ${kind}`, terminal?: string): void {
		this.hcFail.set(terminal ? `${command}:${terminal}` : command, { kind, message });
	}

	/** Every `hc run` call so far, taken apart. */
	runs(): LaunchCall[] {
		return this.calls.filter(call => call[0] === "hc" && call[1] === "run").flatMap(call => parseRun(call.slice(1)) ?? []);
	}

	run: Run = async (cmd, options) => {
		this.calls.push(cmd);
		this.before?.(cmd);
		if (cmd[0] === "git") {
			try {
				const proc = Bun.spawnSync(cmd, { cwd: options?.cwd, stdin: "ignore" });
				return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
			} catch (error) {
				return { code: 127, stdout: "", stderr: String(error) };
			}
		}
		if (cmd[0] === "hc") return this.#hc(cmd.slice(1));
		if (cmd[0] === "herdr-app") return this.#app(cmd.slice(1));
		throw new Error(`unexpected command: ${cmd.join(" ")}`);
	};

	#hc(args: string[]): Result {
		const addressIndex = args[0] === "label" ? (args[1] === "--json" ? 2 : 1) : TERMINAL_ARG[args[0]];
		const target = args[addressIndex];
		const failure = this.hcFail.get(`${args[0]}:${target}`) ?? this.hcFail.get(args[0]);
		if (failure) return hcError(failure.kind, failure.message);
		if (args[0] === "get" && args[2] === "--json" && args.length === 3) {
			const terminal = this.terminals.get(args[1]);
			if (!terminal) return hcError("not_found", `no terminal ${args[1]}`);
			const labels: Record<string, string> = { ...terminal.labels };
			for (const space of this.spaces) {
				const tab = space.tabs.find(candidate => candidate.terminals.includes(args[1]));
				if (tab) Object.assign(labels, { "herdr.space": space.id, "herdr.tab": tab.id });
			}
			return reply({ address: args[1], ...terminal, labels, created_ms: terminal.createdMs });
		}
		if (args[0] === "label") {
			const terminal = this.terminals.get(target);
			if (!terminal) return hcError("not_found", `no terminal ${target}`);
			const assignments = args.slice(addressIndex + 1);
			if (assignments.length === 0 || assignments.some(label => label.indexOf("=") <= 0)) {
				return hcError("invalid_params", "expected key=value labels");
			}
			for (const label of assignments) {
				const eq = label.indexOf("=");
				const key = label.slice(0, eq);
				const value = label.slice(eq + 1);
				if (value === "") delete terminal.labels[key];
				else terminal.labels[key] = value;
			}
			return reply({ address: target, ...terminal });
		}
		if (args.join(" ") === "ls --all --json") {
			const terminals = [...this.terminals].map(([address, terminal]) => ({ address, state: terminal.state, ...(terminal.status ? { status: terminal.status.state } : {}) }));
			return reply({ hidden_finished: 0, terminals });
		}
		if (args[0] === "run") {
			const launch = parseRun(args);
			if (!launch) throw new Error(`unexpected command: hc ${args.join(" ")}`);
			const taken = [...this.terminals].find(([, terminal]) => terminal.state === "live" && terminal.name === launch.name);
			if (taken) return hcError("name_taken", `name ${launch.name} is used by ${taken[0]}`);
			const address = `t${++this.#next}`;
			this.terminals.set(address, {
				cwd: launch.cwd,
				state: "live",
				status: { app: "omp", state: "working" },
				pid: ++this.#lastPid,
				argv: launch.argv,
				foreground: { name: "bun", pid: ++this.#lastPid, cwd: launch.cwd, argv: launch.argv },
				parent: launch.parent ?? null,
				name: launch.name,
				labels: launch.labels,
				createdMs: 0,
			});
			if (this.nextWait) {
				this.waits.set(address, this.nextWait);
				this.nextWait = undefined;
			}
			return reply({ address, parent: launch.parent ?? null, name: launch.name, state: "live", cwd: launch.cwd, labels: null });
		}
		if (args[0] === "wait" && args[2] === "--timeout" && args[3] === "5" && args[4] === "--json" && args.length === 5) {
			const terminal = this.terminals.get(args[1]);
			if (!terminal) return hcError("not_found", `no terminal ${args[1]}`);
			const exited: WaitReply = { reason: "exit", ended: true, exit_code: 0 };
			return reply(this.waits.get(args[1]) ?? (terminal.state === "finished" ? exited : { reason: "timeout", ended: false, exit_code: null }));
		}
		// Like hc 0.1.21, killing a finished terminal succeeds.
		if (args[0] === "kill" && args[1] === "--json" && args.length === 3) {
			const terminal = this.terminals.get(args[2]);
			if (!terminal) return hcError("not_found", `no terminal ${args[2]}`);
			terminal.state = "finished";
			return reply({ address: args[2], state: "finished" });
		}
		if (args[0] === "rm" && args[1] === "--json" && args.length === 3) {
			const terminal = this.terminals.get(args[2]);
			if (!terminal) return hcError("not_found", `no terminal ${args[2]}`);
			if (terminal.state === "live") return hcError("live", `${args[2]} is still running`);
			this.terminals.delete(args[2]);
			return reply({ removed: args[2] });
		}
		if (args[0] === "read" && args[2] === "--lines" && args[4] === "--json" && args.length === 5) {
			if (!this.terminals.has(args[1])) return hcError("not_found", `no terminal ${args[1]}`);
			return reply({ complete: true, how: "history", text: this.screens.get(args[1]) ?? "" });
		}
		// Only the controller's restart line is sent to a terminal; a message to a flight goes through its mailbox, so a `send` of any other shape is an unexpected command.
		const plain = args.length === 4 && args[1] === "--json";
		if (args[0] === "send" && plain) {
			const address = args[2];
			const terminal = this.terminals.get(address);
			if (!terminal) return hcError("not_found", `no terminal ${address}`);
			if (terminal.state === "finished") return hcError("finished", `terminal ${address} has finished`);
			if (terminal.status?.state === "blocked") return hcError("blocked", `terminal ${address} is blocked on a dialog`);
			return reply({ started: null, status: null, turn: 0 });
		}
		throw new Error(`unexpected command: hc ${args.join(" ")}`);
	}

	#app(args: string[]): Result {
		if (args.length === 1 && args[0] === "ls") {
			const failure = this.fail.get("ls");
			if (failure) return { code: 1, stdout: "", stderr: `herdr-app: ${failure}\n` };
			const spaces = this.spaces.map(space => ({
				id: space.id,
				name: path.basename(space.folder),
				folder: space.folder,
				machine: space.machine,
				active: space.id === this.shown.space,
				tabs: space.tabs.map(tab => ({
					id: tab.id,
					name: tab.name,
					active: tab.id === this.shown.tab,
					terminals: tab.terminals.map(terminal => ({ terminal, pane: `p-${terminal}`, status: this.terminals.get(terminal)?.status?.state ?? null })),
				})),
			}));
			return reply({ spaces, recent: [] });
		}
		if (args.length === 1 && args[0] === "status") return reply({ overlays: [...this.overlays] });
		if (args[0] === "do" && args.length === 2 && args[1] === "airport-tickets.focus") return reply({ ok: true });
		if (args[0] !== "do" || args.length !== 3) throw new Error(`unexpected command: herdr-app ${args.join(" ")}`);
		const command = args[1];
		const a = JSON.parse(args[2]) as Args;
		const failure = this.fail.get(command) ?? this.fail.get(`${command}:${String(a.space ?? a.id ?? a.pane)}`) ?? this.fail.get(`${command}:${String(a.direction)}`);
		if (failure) return reply({ error: failure }, 1);
		const owner = (tab: unknown): FakeSpace | undefined => this.spaces.find(space => space.tabs.some(candidate => candidate.id === tab));
		switch (command) {
			case "tab.new": {
				const space = this.spaces.find(candidate => candidate.id === a.space);
				if (!space) return reply({ error: "no such space" }, 1);
				// A tab made for a mod holds the mod's pane and no terminal.
				if (typeof a.mod === "string") {
					const modTab: FakeTab = { id: `tb${++this.#next}`, name: String(a.name), terminals: [], tree: { kind: "mod", pane: `pm${++this.#next}`, mod: a.mod, props: a.props } };
					space.tabs.push(modTab);
					if (a.focus !== false) this.shown = { space: space.id, tab: modTab.id };
					return reply({ space: space.id, tab: modTab.id });
				}
				const argv = a.argv as string[];
				const folder = String(a.folder);
				const terminal = `t${++this.#next}`;
				const status = argv.some(arg => arg === "omp" || arg.endsWith("/controller.sh")) ? { app: "omp", state: "idle" } : null;
				// Herdr starts a tab's program through the user's login shell, which stays after the program exits.
				this.terminals.set(terminal, {
					cwd: folder,
					state: "live",
					status,
					pid: ++this.#lastPid,
					argv: ["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh", ...argv],
					foreground: { name: "bun", pid: ++this.#lastPid, cwd: folder, argv },
					parent: null,
					name: null,
					labels: {},
					createdMs: 0,
				});
				const tab: FakeTab = { id: `tb${++this.#next}`, name: String(a.name), terminals: [terminal], tree: terminalLeaf(terminal) };
				space.tabs.push(tab);
				// Herdr: `focus: false` adds the tab last and keeps what is shown; otherwise the new tab is shown.
				if (a.focus !== false) this.shown = { space: space.id, tab: tab.id };
				return reply({ space: space.id, tab: tab.id, terminal });
			}
			case "pane.split": {
				const found = this.#pane(String(a.pane));
				if (!found) return reply({ error: "no such pane" }, 1);
				const tab = found.tab;
				tab.tree ??= terminalLeaf(tab.terminals[0]);
				const kind = a.direction === "down" ? "column" : "row";
				const source = tab.terminals.find(entry => `p-${entry}` === String(a.pane)) ?? tab.terminals[0];
				const terminal = this.shell(this.terminals.get(source)?.cwd ?? "/");
				tab.terminals.push(terminal);
				tab.tree = splitLeaf(tab.tree, String(a.pane), terminalLeaf(terminal), kind);
				return reply({ pane: `p-${terminal}`, terminal });
			}
			case "pane.focus": {
				const found = this.#pane(String(a.pane));
				if (!found) return reply({ error: "no such pane" }, 1);
				this.shown = { space: found.space.id, tab: found.tab.id, pane: String(a.pane) };
				return reply({ ok: true });
			}
			case "tab.move": {
				const space = owner(a.id);
				if (!space) return reply({ error: "no such tab" }, 1);
				const tab = space.tabs.find(candidate => candidate.id === a.id) as FakeTab;
				space.tabs = space.tabs.filter(candidate => candidate !== tab);
				space.tabs.splice(Number(a.index) - 1, 0, tab);
				return reply({ ok: true });
			}
			case "tab.close":
				if (a.confirmed !== true) return reply({ error: "close needs confirmed" }, 1);
				this.closeTab(String(a.id));
				return reply({ ok: true });
			case "tab.select": {
				const space = owner(a.id);
				if (!space) return reply({ error: "no such tab" }, 1);
				this.shown = { space: space.id, tab: String(a.id) };
				return reply({ ok: true });
			}
			case "space.new": {
				const space = this.space(`sp${++this.#next}`, String(a.folder));
				// Herdr: `focus: false` keeps the shown space, and shows the new one only when none was.
				if (a.focus !== false || this.shown.space === null) this.shown = { space: space.id, tab: space.tabs[0].id };
				return reply({ space: space.id, tab: space.tabs[0].id, terminal: space.tabs[0].terminals[0] });
			}
			case "space.move": {
				const space = this.spaces.find(candidate => candidate.id === a.id);
				if (!space) return reply({ error: "no such space" }, 1);
				this.spaces = this.spaces.filter(candidate => candidate !== space);
				this.spaces.splice(Number(a.index) - 1, 0, space);
				return reply({ ok: true });
			}
			case "terminal.park": {
				// Herdr answers a park of a terminal in no tab, or of none, as it answers any other.
				for (const space of this.spaces) for (const tab of space.tabs) tab.terminals = tab.terminals.filter(terminal => terminal !== a.terminal);
				return reply({ pending: true, terminal: a.terminal });
			}
			case "mod.open": {
				const name = String(a.name);
				const index = this.overlays.indexOf(name);
				if (index >= 0) this.overlays.splice(index, 1);
				else this.overlays.push(name);
				return reply({ ok: true });
			}
			default:
				throw new Error(`unexpected command: herdr-app do ${command}`);
		}
	}
}

export const IN_REPO = "Flights work in this repository's folder the tower is opened at; another repository needs a tower of its own.";
export const NO_REPO = "This tower is not in a repository: tickets filed without repo are kept under its own folder, and it cannot make flights; open a tower in a git repository to fly work there.";

const DEFAULT_COPY: WorkingCopy = { path: "/k/wt", branch: "wt/20260101-000000", base: "refs/remotes/origin/main" };
export const flight = (id: string, overrides: Partial<Flight> = {}): Flight => ({
	id,
	title: id,
	charter: "a charter",
	repo: { key: "/k/.git", label: "alpha", main: "/k" },
	terminal: "t1",
	launched: 0,
	copy: DEFAULT_COPY,
	...overrides,
});

/** Controller launch argv matching `cli/src/tower/controller_command.rs`, used by live omp tests. */
export function controllerArgv(install: string, home: string, space: string, atHome: boolean): string[] {
	const dir = path.join(home, "spaces", space);
	return [
		"env",
		"AIRPORT_ROLE=controller",
		`AIRPORT_HOME=${home}`,
		`AIRPORT_SPACE=${space}`,
		path.join(install, "omp-session", "controller", "controller.sh"),
		...(atHome ? ["--allow-home"] : []),
		`--system-prompt-template=${path.join(dir, "controller.md")}`,
		`--extension=${path.join(install, "omp-session", "shared", "extension.ts")}`,
		`--plugin-dir=${path.join(install, "prompts", "commands")}`,
		`--plugin-dir=${path.join(install, "prompts")}`,
		`--config=${path.join(install, "omp-session", "controller", "controller.yml")}`,
		`--session-dir=${path.join(dir, "sessions")}`,
		"--continue",
	];
}
