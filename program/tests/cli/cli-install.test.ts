import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { main } from "../../cli/cli.ts";
import { type Run } from "../../../core/host/run.ts";
import { load, paths } from "../../../core/store/store.ts";
import { checkoutWithTemplates } from "../../../testing/templates.ts";
import { type Fixture, fixture, gitSandbox } from "../../../testing/world.ts";
import { cleanTempDirs, type Reply, type Harness, harness, json, USAGE, REOPEN } from "../../../testing/cli.ts";

gitSandbox();

afterAll(cleanTempDirs);

describe("airport install, upgrade and version", () => {
	const SOURCE = checkoutWithTemplates();
	const BUILD = { version: "0.2.0", commit: "0123456789abcdef" };
	const MAIN = { id: "root", type: "row", children: [{ id: "work", type: "column", children: [] }] };

	// `install` finds hc, herdr-app and git with Bun.which, which reads the PATH the process started with: these tests answer for them (the scripted `run` answers every command).
	let which: { mockRestore: () => void };
	beforeAll(() => {
		which = spyOn(Bun, "which").mockImplementation(name => (["hc", "herdr-app", "git"].includes(name) ? `/stub/${name}` : null));
	});
	afterAll(() => which.mockRestore());

	interface Installing extends Harness {
		/** The Herdr home beside the harness's folders, with the shipped main layout. */
		home: string;
		state: string;
	}

	/** A harness that installs the product's own files into a Herdr home with a scripted window (`status`, `layout.clone`, an `hc ls` with no terminals) and `build` as its build; `others` answers first. */
	const installing = (others: (cmd: string[]) => Reply | undefined = () => undefined): Installing => {
		const h: Harness = harness(cmd => {
			const answer = others(cmd);
			if (answer) return answer;
			const [program, a, b] = cmd;
			if (program === "herdr-app" && a === "status") return json({ layout: "main", space: null, tab: null });
			if (program === "herdr-app" && a === "do" && b === "layout.clone") {
				fs.writeFileSync(path.join(home, "layouts", "airport.json"), JSON.stringify({ ...MAIN, cloned_from: { name: "main", version: "0.1.16" } }));
				return json({ ok: true });
			}
			if (program === "hc" && a === "ls") return json({ terminals: [] });
			throw new Error(`unexpected command: ${cmd.join(" ")}`);
		});
		const home = path.join(path.dirname(h.userHome), "herdr");
		fs.mkdirSync(path.join(home, "layouts"), { recursive: true });
		fs.writeFileSync(path.join(home, "layouts", "main.json"), JSON.stringify(MAIN));
		h.io.install = SOURCE;
		h.io.build = BUILD;
		return { ...h, home, state: h.io.env.AIRPORT_HOME as string };
	};

	/** What `install` counts as written: every file under the program's folder and the mods' folder, all of them new in a fresh home. */
	const installedFiles = (home: string): number => ["airport", "mods"].reduce((sum, dir) => sum + fs.readdirSync(path.join(home, dir), { recursive: true, withFileTypes: true }).filter(entry => !entry.isDirectory()).length, 0);

	const NO_KEYS = (home: string): string =>
		`Did not set up the airport's keys: ${path.join(home, "keys.json")} does not exist. Add them to its "layout:airport" section: "cmd-shift-n": "airport.yazi", "cmd-alt-n": "airport.lazygit", "cmd-alt-t": "airport.tower", "cmd-shift-t": "mod.open:airport-tickets".`;
	// These installs have no agent folder in their environment, and the source they install has no extras folder to lay.
	const NO_EXTRAS = "extras: no omp agent folder (set PI_CODING_AGENT_DIR or HOME): extras were not laid";
	const SESSIONS_INTRO = "Running the files they started with (type /restart in each controller when its input box is empty; end each flight's omp and start the flight again with `airport start <id>`):";

	test("install prints the Installed line with the build's text, then its notes, the line for keys it could not set up, then the sessions on the files they started with, and sends nothing into a terminal", async () => {
		const s: Installing = installing(cmd => {
			if (cmd[0] !== "hc") return undefined;
			if (cmd[1] === "ls") return json({ terminals: [{ address: "t1", state: "live", status: "idle" }, { address: "t2", state: "live", status: "working" }, { address: "t3", state: "finished", status: null }] });
			if (cmd[1] === "get" && cmd[2] === "t1") return json({ argv: ["omp", `--system-prompt-template=${paths(s.state, "sp1").role}`] });
			if (cmd[1] === "get" && cmd[2] === "t2") return json({ labels: { flight: "door" } });
			if (cmd[1] === "send" || cmd[1] === "keys") return json({ ok: true });
			return undefined;
		});
		const bin = path.join(path.dirname(s.home), "bin");
		s.io.env.XDG_BIN_HOME = bin;
		s.io.env.PATH = `/usr/bin:${bin}`;
		const p = paths(s.state, "sp1");
		fs.mkdirSync(p.dir, { recursive: true });
		const door = { id: "door", title: "Door", charter: "c", repo: { key: "/r/.git", label: "repo", main: "/r" }, terminal: "t2", launched: 0 };
		const gate = { ...door, id: "gate", terminal: "t3" };
		fs.writeFileSync(p.store, JSON.stringify({ version: 2, space: "sp1", label: "repo", folder: "/r", controller: { terminal: "t1", tab: "tb1", since: 0, launched: 0 }, flights: [door, gate] }));

		expect(await main(["install", s.home], s.io)).toBe(0);

		const program = path.join(s.home, "airport");
		expect(s.out.join("\n").split("\n")).toEqual([
			`Installed the airport 0.2.0 (0123456) into ${program} (${installedFiles(s.home)} files).`,
			"Mode: local.",
			`State folder: ${s.state}.`,
			`Linked ${path.join(bin, "airport")} to ${path.join(program, "airport")}.`,
			NO_EXTRAS,
			NO_KEYS(s.home),
			SESSIONS_INTRO,
			"- repo's controller (terminal t1)",
			"- repo's flight door (terminal t2)",
			REOPEN,
		]);
		expect(s.err).toEqual([]);
		expect(fs.readFileSync(path.join(program, "version"), "utf8")).toBe("0.2.0 0123456789abcdef\n");
		expect(s.calls.filter(cmd => cmd[0] === "hc" && (cmd[1] === "send" || cmd[1] === "keys"))).toEqual([]);
	});

	/** An install whose scripted Herdr lists a controller that runs on the old files, so the "Running the files…" block prints; the bin folder is on PATH, so the one note is the link. */
	const onOldFiles = (): Installing => {
		const s: Installing = installing(cmd => {
			if (cmd[0] !== "hc") return undefined;
			if (cmd[1] === "ls") return json({ terminals: [{ address: "t1", state: "live", status: "idle" }] });
			if (cmd[1] === "get" && cmd[2] === "t1") return json({ argv: ["omp", `--system-prompt-template=${paths(s.state, "sp1").role}`] });
			return undefined;
		});
		const bin = path.join(path.dirname(s.home), "bin");
		s.io.env.XDG_BIN_HOME = bin;
		s.io.env.PATH = `/usr/bin:${bin}`;
		const p = paths(s.state, "sp1");
		fs.mkdirSync(p.dir, { recursive: true });
		fs.writeFileSync(p.store, JSON.stringify({ version: 2, space: "sp1", label: "repo", folder: "/r", controller: { terminal: "t1", tab: "tb1", since: 0, launched: 0 }, flights: [] }));
		return s;
	};
	const RUNNING = [SESSIONS_INTRO, "- repo's controller (terminal t1)", REOPEN];

	test("install prints the Installed line, then the notes, the key lines and the sessions block", async () => {
		const s = onOldFiles();
		const keys = path.join(s.home, "keys.json");
		fs.writeFileSync(keys, JSON.stringify({ global: {}, terminal: {} }, null, 2));
		expect(await main(["install", s.home], s.io)).toBe(0);
		const program = path.join(s.home, "airport");
		const lines = s.out.join("\n").split("\n");
		expect(lines.slice(0, 6)).toEqual([
			`Installed the airport 0.2.0 (0123456) into ${program} (${installedFiles(s.home)} files).`,
			"Mode: local.",
			`State folder: ${s.state}.`,
			`Linked ${path.join(s.io.env.XDG_BIN_HOME as string, "airport")} to ${path.join(program, "airport")}.`,
			NO_EXTRAS,
			`Bound in ${keys} "layout:airport": cmd-shift-n airport.yazi, cmd-alt-n airport.lazygit, cmd-alt-t airport.tower, cmd-shift-t mod.open:airport-tickets`,
		]);
		expect(lines.slice(6)).toEqual(RUNNING);
	});

	test("install that cannot list the live sessions prints a note for them and still ends 0", async () => {
		const s = installing(cmd => (cmd[0] === "hc" && cmd[1] === "ls" ? { code: 1, stderr: "herdr is not running" } : undefined));
		s.io.env.XDG_BIN_HOME = path.join(path.dirname(s.home), "bin");
		expect(await main(["install", s.home], s.io)).toBe(0);
		expect(s.out.slice(-2)).toEqual(["Could not list the live sessions (hc ls failed: herdr is not running): type /restart in each controller when its input box is empty; end each flight's omp and start the flight again with `airport start <id>`", REOPEN]);
		expect(s.err).toEqual([]);
	});

	test("install with no session on old files and no keys file prints no sessions block, and a bin folder off PATH adds a note", async () => {
		const s = installing();
		const bin = path.join(path.dirname(s.home), "bin");
		s.io.env.XDG_BIN_HOME = bin;
		s.io.env.PATH = "/usr/bin";
		expect(await main(["install", s.home], s.io)).toBe(0);
		const program = path.join(s.home, "airport");
		const lines = s.out.join("\n").split("\n");
		expect(lines[0]).toBe(`Installed the airport 0.2.0 (0123456) into ${program} (${installedFiles(s.home)} files).`);
		expect(lines[1]).toBe("Mode: local.");
		expect(lines[2]).toBe(`State folder: ${s.state}.`);
		expect(lines.slice(3).sort()).toEqual([`${bin} is not on PATH: add it to your shell's PATH, or run ${path.join(program, "airport")}`, `Linked ${path.join(bin, "airport")} to ${path.join(program, "airport")}.`, NO_EXTRAS, NO_KEYS(s.home)].sort());
	});

	test("an install over an earlier one that names no session still says to reopen an open board; the first install does not", async () => {
		// The second install finds the layout the first made and switches to it.
		const s = installing(cmd => (cmd[0] === "herdr-app" && cmd[1] === "do" && cmd[2] === "layout.switch" ? json({ ok: true }) : undefined));
		s.io.env.XDG_BIN_HOME = path.join(path.dirname(s.home), "bin");
		expect(await main(["install", s.home], s.io)).toBe(0);
		expect(s.out).not.toContain(REOPEN);
		s.out.length = 0;
		expect(await main(["install", s.home], s.io)).toBe(0);
		expect(s.out.at(-1)).toBe(REOPEN);
		expect(s.out.join("\n")).not.toContain("Running the files");
	});

	const MODE_ADVICE =
		"Mode changed: running sessions' `airport` commands follow the new mode at once while their own extension keeps the old mode — end and start each session afresh before using it again (end each controller's omp so the airport starts it again; end each flight's omp and start the flight again with `airport start <id>`)";

	const modeSandbox = (failLs = false) => {
		const s = installing(cmd => {
			if (cmd[0] === "herdr-app" && cmd[1] === "do" && cmd[2] === "layout.switch") return json({ ok: true });
			if (cmd[0] === "hc" && cmd[1] === "ls") {
				return failLs ? { code: 1, stderr: "herdr is not running" } : json({ terminals: [{ address: "t1", state: "live", status: "idle" }] });
			}
			if (cmd[0] === "hc" && cmd[1] === "get" && cmd[2] === "t1") return json({ argv: ["omp", `--system-prompt-template=${paths(s.state, "sp1").role}`] });
			return undefined;
		});
		const bin = path.join(path.dirname(s.home), "bin");
		const srvHome = path.join(path.dirname(s.home), "srv-home");
		const srvBin = path.join(path.dirname(s.home), "airport-server");
		fs.writeFileSync(srvBin, "#!/bin/sh\necho server\n", { mode: 0o755 });
		s.io.env.XDG_BIN_HOME = bin;
		s.io.env.PATH = `/usr/bin:${bin}`;
		s.io.env.AIRPORT_SERVER_HOME = srvHome;
		const p = paths(s.state, "sp1");
		fs.mkdirSync(p.dir, { recursive: true });
		fs.writeFileSync(p.store, JSON.stringify({ version: 2, space: "sp1", label: "repo", folder: "/r", controller: { terminal: "t1", tab: "tb1", since: 0, launched: 0 }, flights: [] }));
		return { s, srvHome, srvBin };
	};

	test("local -> server transition prints server mode and exact mode-change advice without /restart", async () => {
		const { s, srvHome, srvBin } = modeSandbox();
		expect(await main(["install", s.home], s.io)).toBe(0);
		s.out.length = 0;
		expect(await main(["install", s.home, "--server", srvBin], s.io)).toBe(0);
		const program = path.join(s.home, "airport");
		expect(s.out).toEqual([
			`Installed the airport 0.2.0 (0123456) into ${program} (${installedFiles(s.home)} files).`,
			`Mode: server (${path.join(srvHome, "server.url")}).`,
			`State folder: ${s.state}.`,
			NO_EXTRAS,
			NO_KEYS(s.home),
			[`${MODE_ADVICE}:`, "- repo's controller (terminal t1)", REOPEN].join("\n"),
		]);
	});

	test("server -> server plain install keeps server mode, prints kept line, lists via server store, and omits mode-change advice", async () => {
		const { s, srvBin } = modeSandbox();
		expect(await main(["install", s.home, "--server", srvBin], s.io)).toBe(0);
		s.out.length = 0;
		delete s.io.env.AIRPORT_SERVER_HOME;
		expect(await main(["install", s.home], s.io)).toBe(0);
		const program = path.join(s.home, "airport");
		expect(s.out).toEqual([
			`Installed the airport 0.2.0 (0123456) into ${program} (${installedFiles(s.home)} files).`,
			"Mode: server (kept; the server binary was not rebuilt).",
			`State folder: ${s.state}.`,
			NO_EXTRAS,
			NO_KEYS(s.home),
			"Could not list the live sessions (AIRPORT_ADMIN_TOKEN_FILE or human-token under the server home is required for host operations): type /restart in each controller when its input box is empty; end each flight's omp and start the flight again with `airport start <id>`",
			REOPEN,
		]);
	});

	test("server -> server rebuild (--server) prints replaced-binary notice and omits mode-change advice", async () => {
		const { s, srvHome, srvBin } = modeSandbox();
		expect(await main(["install", s.home, "--server", srvBin], s.io)).toBe(0);
		s.out.length = 0;
		expect(await main(["install", s.home, "--server", srvBin], s.io)).toBe(0);
		const program = path.join(s.home, "airport");
		expect(s.out).toEqual([
			`Installed the airport 0.2.0 (0123456) into ${program} (${installedFiles(s.home)} files).`,
			`Mode: server (${path.join(srvHome, "server.url")}).`,
			`State folder: ${s.state}.`,
			`Replaced bin/airport-server: a running server keeps the old build until restarted (run \`airport server-agent on\` on macOS, or stop and start \`AIRPORT_SERVER_HOME=${srvHome} ${path.join(program, "bin", "airport-server")} serve\`).`,
			NO_EXTRAS,
			NO_KEYS(s.home),
			"Could not list the live sessions (AIRPORT_ADMIN_TOKEN_FILE or human-token under the server home is required for host operations): type /restart in each controller when its input box is empty; end each flight's omp and start the flight again with `airport start <id>`",
			REOPEN,
		]);
	});

	test("server -> server with a new AIRPORT_SERVER_HOME prints mode-change advice", async () => {
		const { s, srvBin } = modeSandbox(true);
		expect(await main(["install", s.home, "--server", srvBin], s.io)).toBe(0);
		s.out.length = 0;
		const nextHome = path.join(path.dirname(s.home), "srv-home-2");
		s.io.env.AIRPORT_SERVER_HOME = nextHome;
		expect(await main(["install", s.home, "--server", srvBin], s.io)).toBe(0);
		const program = path.join(s.home, "airport");
		expect(s.out).toEqual([
			`Installed the airport 0.2.0 (0123456) into ${program} (${installedFiles(s.home)} files).`,
			`Mode: server (${path.join(nextHome, "server.url")}).`,
			`State folder: ${s.state}.`,
			`Replaced bin/airport-server: a running server keeps the old build until restarted (run \`airport server-agent on\` on macOS, or stop and start \`AIRPORT_SERVER_HOME=${nextHome} ${path.join(program, "bin", "airport-server")} serve\`).`,
			NO_EXTRAS,
			NO_KEYS(s.home),
			`Could not list the live sessions (hc ls failed: herdr is not running). ${MODE_ADVICE}.`,
			REOPEN,
		]);
	});

	test("server -> local (--local) prints local mode and mode-change advice without /restart when listing fails", async () => {
		const { s, srvBin } = modeSandbox(true);
		expect(await main(["install", s.home, "--server", srvBin], s.io)).toBe(0);
		s.out.length = 0;
		expect(await main(["install", s.home, "--local"], s.io)).toBe(0);
		const program = path.join(s.home, "airport");
		expect(s.out).toEqual([
			`Installed the airport 0.2.0 (0123456) into ${program} (${installedFiles(s.home)} files).`,
			"Mode: local.",
			`State folder: ${s.state}.`,
			NO_EXTRAS,
			NO_KEYS(s.home),
			`Could not list the live sessions (hc ls failed: herdr is not running). ${MODE_ADVICE}.`,
			REOPEN,
		]);
	});

	test("install prints the state folder, omits the change line for the same real folder, and prints it when the real folder changes", async () => {
		const s = installing(cmd => (cmd[0] === "herdr-app" && cmd[1] === "do" && cmd[2] === "layout.switch" ? json({ ok: true }) : undefined));
		const bin = path.join(path.dirname(s.home), "bin");
		s.io.env.XDG_BIN_HOME = bin;
		s.io.env.PATH = `/usr/bin:${bin}`;
		const program = path.join(s.home, "airport");
		const runAndCheck = async (state: string, extra: { changedFrom?: string; first?: boolean } = {}) => {
			s.io.env.AIRPORT_HOME = state;
			s.out.length = 0;
			expect(await main(["install", s.home], s.io)).toBe(0);
			const expected = [
				`Installed the airport 0.2.0 (0123456) into ${program} (${installedFiles(s.home)} files).`,
				"Mode: local.",
				...(extra.changedFrom
					? [`State folder changed: was ${extra.changedFrom}, now ${state}: running sessions and the tickets of local mode stay in the old folder; install again with AIRPORT_HOME=${extra.changedFrom} to keep it.`]
					: []),
				`State folder: ${state}.`,
				...(extra.first ? [`Linked ${path.join(bin, "airport")} to ${path.join(program, "airport")}.`] : []),
				NO_EXTRAS,
				NO_KEYS(s.home),
				...(extra.first ? [] : [REOPEN]),
			];
			expect(s.out).toEqual(expected);
		};

		await runAndCheck(s.state, { first: true });
		await runAndCheck(s.state);

		const stateLink = path.join(path.dirname(s.home), "state-link");
		fs.symlinkSync(s.state, stateLink);
		await runAndCheck(stateLink);
		await runAndCheck(s.state);

		const nextState = path.join(path.dirname(s.home), "state-2");
		const nextStateLink = path.join(path.dirname(s.home), "state-2-link");
		fs.mkdirSync(nextState, { recursive: true });
		fs.symlinkSync(nextState, nextStateLink);
		await runAndCheck(nextStateLink, { changedFrom: s.state });

		fs.rmSync(nextState, { recursive: true, force: true });
		const thirdState = path.join(path.dirname(s.home), "state-3");
		await runAndCheck(thirdState, { changedFrom: nextStateLink });
		expect(s.err).toEqual([]);
	});
	test("install --server without a path refuses", async () => {
		const s = installing();
		expect(await main(["install", s.home, "--server"], s.io)).toBe(1);
		expect(s.err).toEqual(["--server needs a value"]);
	});

	test("server-agent refuses missing, unknown, or extra arguments", async () => {
		const bad = harness(() => ({}));
		for (const args of [["server-agent"], ["server-agent", "reload"], ["server-agent", "on", "extra"]]) {
			bad.err.length = 0;
			expect(await main(args, bad.io)).toBe(1);
			expect(bad.err).toEqual(["server-agent needs on | off | restart | status"]);
		}
	});

	test("server-agent on, off, and restart are refused inside a controller or flight session while status stays allowed", async () => {
		for (const role of ["controller", "flight"]) {
			for (const action of ["on", "off", "restart"]) {
				const h = harness(() => ({ code: 0 }));
				h.io.env.AIRPORT_ROLE = role;
				expect(await main(["server-agent", action], h.io)).toBe(1);
				expect(h.err).toEqual(["airport server-agent on|off|restart runs in a terminal of yours, not in a controller's or flight's session"]);
			}
			const status = harness(() => ({ code: 1 }));
			status.io.env.AIRPORT_ROLE = role;
			status.io.env.AIRPORT_SERVER_AGENT_LABEL = "only-one-override";
			expect(await main(["server-agent", "status"], status.io)).toBe(1);
			// Reached serverAgent() rather than the session guard (refuses either off-macOS or partial overrides).
			expect(status.err[0]).not.toContain("not in a controller's or flight's session");
		}
	});

	test("run from a checkout, with no build of its own, install is the build dev at the commit git names for the product's folder, or unknown when git fails", async () => {
		const cases: [Reply, string, string][] = [
			[{ stdout: "abcdef0123456789abcdef\n" }, "dev (abcdef0)", "dev abcdef0123456789abcdef\n"],
			[{ code: 128, stderr: "fatal: not a git repository" }, "dev (unknown)", "dev unknown\n"],
		];
		for (const [reply, shown, file] of cases) {
			const s = installing(cmd => (cmd[0] === "git" ? reply : undefined));
			delete s.io.build;
			expect(await main(["install", s.home], s.io)).toBe(0);
			expect(s.calls.filter(cmd => cmd[0] === "git")).toEqual([["git", "-C", SOURCE, "rev-parse", "HEAD"]]);
			expect(s.out[0]).toBe(`Installed the airport ${shown} into ${path.join(s.home, "airport")} (${installedFiles(s.home)} files).`);
			expect(fs.readFileSync(path.join(s.home, "airport", "version"), "utf8")).toBe(file);
		}
		const given = installing();
		expect(await main(["install", given.home], given.io)).toBe(0);
		expect(given.calls.filter(cmd => cmd[0] === "git")).toEqual([]);
	});

	test("install links the program from XDG_BIN_HOME, else from HOME's .local/bin, else from the user's home folder's", async () => {
		const cases: [(s: Installing) => NodeJS.ProcessEnv, (s: Installing) => string][] = [
			[s => ({ XDG_BIN_HOME: path.join(path.dirname(s.home), "xdg"), HOME: path.join(path.dirname(s.home), "h") }), s => path.join(path.dirname(s.home), "xdg")],
			[s => ({ HOME: path.join(path.dirname(s.home), "h") }), s => path.join(path.dirname(s.home), "h", ".local", "bin")],
			[() => ({}), s => path.join(s.userHome, ".local", "bin")],
		];
		for (const [env, binOf] of cases) {
			const s = installing();
			Object.assign(s.io.env, env(s));
			expect(await main(["install", s.home], s.io)).toBe(0);
			const link = path.join(binOf(s), "airport");
			const wrapper = path.join(s.home, "airport", "airport");
			expect(s.out).toContain(`Linked ${link} to ${wrapper}.`);
			expect(fs.readlinkSync(link)).toBe(wrapper);
		}
	});

	test("version prints the build the version file names, and says when there is none", async () => {
		const cases: [string | undefined, string][] = [
			["0.2.0 0123456789abcdef\n", "0.2.0 (0123456)"],
			["dev\n", "dev (unknown)"],
			[undefined, "none (no version file)"],
		];
		for (const [text, shown] of cases) {
			const h = harness(() => ({}));
			if (text !== undefined) fs.writeFileSync(path.join(h.io.install, "version"), text);
			expect(await main(["version"], h.io)).toBe(0);
			expect(h.out).toEqual([shown]);
			expect(h.err).toEqual([]);
			expect(h.calls).toEqual([]);
		}
	});

	test("upgrade is refused in a controller's or flight's session, in the compiled program too, before anything runs", async () => {
		for (const role of ["flight", "controller"]) {
			for (const binary of [undefined, "/x/airport"]) {
				const h = harness(() => ({}));
				h.io.env.AIRPORT_ROLE = role;
				h.io.binary = binary;
				expect(await main(["upgrade"], h.io)).toBe(1);
				expect(h.err).toEqual(["airport upgrade runs in a terminal of yours, not in a controller's or flight's session"]);
				expect(h.out).toEqual([]);
				expect(h.calls).toEqual([]);
			}
		}
	});

	test("the compiled program runs upgrade like any other command: it has no prototype refusal, and an empty AIRPORT_ROLE is no role", async () => {
		const h = harness(() => ({}));
		h.io.env.AIRPORT_ROLE = "";
		h.io.binary = "/x/airport";
		expect(await main(["upgrade"], h.io)).toBe(1);
		expect(h.err).toEqual(["airport upgrade: run it from an installed airport: <herdr home>/airport/airport upgrade"]);
	});

	test("upgrade passes the version it is given and --force to the upgrade, and ends with the new install's exit code", async () => {
		const asked: string[] = [];
		const real = globalThis.fetch;
		const github = Object.assign(
			async (input: string | URL | Request) => {
				asked.push(String(input));
				return new Response("#!/bin/sh\nversion=0.3.0\n");
			},
			{ preconnect: real.preconnect },
		);
		Object.defineProperty(globalThis, "fetch", { value: github, configurable: true, writable: true });
		try {
			const upgrading = (installed: string) => {
				const h = harness(() => ({}));
				fs.writeFileSync(path.join(h.io.install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
				fs.writeFileSync(path.join(h.io.install, "version"), installed);
				const launched: string[][] = [];
				h.io.interactive = async cmd => {
					launched.push(cmd);
					return 7;
				};
				return { h, launched };
			};

			const named = upgrading("0.2.0 0123456789abcdef\n");
			expect(await main(["upgrade", "0.3.0"], named.h.io)).toBe(7);
			expect(asked.at(-1)).toBe("https://github.com/btimothy-har/airport/releases/download/airport-v0.3.0/install.sh");
			expect(named.launched).toHaveLength(1);
			expect([named.launched[0][0], named.launched[0][1], ...named.launched[0].slice(3)]).toEqual(["sh", "-c", "sh", path.dirname(named.h.io.install)]);

			const bare = upgrading("0.2.0 0123456789abcdef\n");
			expect(await main(["upgrade"], bare.h.io)).toBe(7);
			expect(asked.at(-1)).toBe("https://github.com/btimothy-har/airport/releases/latest/download/install.sh");
			expect([bare.launched[0][0], bare.launched[0][1], ...bare.launched[0].slice(3)]).toEqual(["sh", "-c", "sh", path.dirname(bare.h.io.install)]);

			// --force reaches the upgrade: a development install is refused without it, and with it the version is the next check.
			const dev = upgrading("dev 0123456789abcdef\n");
			expect(await main(["upgrade", "x"], dev.h.io)).toBe(1);
			expect(dev.h.err).toEqual(["airport upgrade: this is a development install (dev (0123456)): run it again with --force to replace it with a release"]);
			const forced = upgrading("dev 0123456789abcdef\n");
			expect(await main(["upgrade", "--force", "x"], forced.h.io)).toBe(1);
			expect(forced.h.err).toEqual(["airport upgrade: not a version: x (one looks like 0.2.0)"]);
		} finally {
			Object.defineProperty(globalThis, "fetch", { value: real, configurable: true, writable: true });
		}
	});
});

/** The io of an `airport` run in a terminal of the fixture's Herdr window: every command goes to its scripted world, or to `run`. */
const ioOf = (f: Fixture, run: Run = f.world.run): { io: Harness["io"]; out: string[]; err: string[] } => {
	const out: string[] = [];
	const err: string[] = [];
	const io: Harness["io"] = {
		run,
		interactive: async () => 0,
		anyKey: async () => {},
		env: { AIRPORT_HOME: f.state },
		cwd: f.repo,
		install: f.install,
		userHome: f.userHome,
		stdin: async () => "",
		out: text => out.push(text),
		err: text => err.push(text),
		now: f.ctx.now,
		random: f.ctx.random,
		sleep: f.ctx.sleep,
	};
	return { io, out, err };
};

describe("airport open tower", () => {
	test("an unknown open name lists the tower among the names, and the usage line offers open <yazi|lazygit|tickets|tickets-tab|tower>", async () => {
		const finder = harness(() => ({}));
		expect(await main(["open", "finder"], finder.io)).toBe(1);
		expect(finder.err).toEqual(["open needs a chooser, a board or the tower: yazi or lazygit or tickets or tickets-tab or tower"]);
		expect(finder.out).toEqual([]);
		expect(finder.calls).toEqual([]);
		const unknown = harness(() => ({}));
		expect(await main(["nope"], unknown.io)).toBe(1);
		expect(unknown.err).toEqual([USAGE]);
		expect(unknown.out).toEqual([]);
		expect(unknown.calls).toEqual([]);
	});

	test("with no workspace shown it says it needs one, exits 1 and makes nothing", async () => {
		const f = fixture();
		f.world.space("sp1", f.plain);
		const s = ioOf(f);
		expect(await main(["open", "tower"], s.io)).toBe(1);
		expect(s.err).toEqual(["open tower needs a workspace"]);
		expect(s.out).toEqual([]);
		expect(f.world.order()).toEqual([]);
		expect(f.world.ran("hc")).toEqual([]);
		expect(load(paths(f.state, "sp1"))).toBeUndefined();
		expect(fs.existsSync(path.join(f.state, "spaces", "sp1"))).toBe(false);
	});

	test("a shown workspace on another machine gets no tower: it says so, exits 1, makes no store and runs no command beyond ls", async () => {
		const f = fixture();
		const space = f.world.space("sp1", f.plain, f.plain, "m1");
		f.world.shown = { space: "sp1", tab: space.tabs[0].id };
		const s = ioOf(f);
		expect(await main(["open", "tower"], s.io)).toBe(1);
		expect(s.err).toEqual(["a workspace on another machine gets no tower"]);
		expect(s.out).toEqual([]);
		expect(f.world.calls).toEqual([["herdr-app", "ls"]]);
		expect(load(paths(f.state, "sp1"))).toBeUndefined();
		expect(fs.existsSync(path.join(f.state, "spaces", "sp1"))).toBe(false);
	});

	test("a shown workspace whose folder git cannot read says git's line, exits 1 and makes no tab and no store", async () => {
		const f = fixture();
		const space = f.world.space("sp1", f.plain);
		f.world.shown = { space: "sp1", tab: space.tabs[0].id };
		const dubious = `fatal: detected dubious ownership in repository at '${f.plain}'`;
		const refusing: Run = async (cmd, options) => (cmd[0] === "git" && options?.cwd === f.plain ? { code: 128, stdout: "", stderr: `${dubious}\nTo add an exception for this directory, call:` } : f.world.run(cmd, options));
		const s = ioOf(f, refusing);
		expect(await main(["open", "tower"], s.io)).toBe(1);
		expect(s.err).toEqual([`git cannot read ${f.plain}: ${dubious}`]);
		expect(s.out).toEqual([]);
		expect(f.world.did("tab.new")).toEqual([]);
		expect([f.world.did("tab.select"), f.world.did("pane.focus")]).toEqual([[], []]);
		expect(load(paths(f.state, "sp1"))).toBeUndefined();
		expect(fs.existsSync(path.join(f.state, "spaces", "sp1"))).toBe(false);
	});

	test("open tower in a shown workspace in a folder with neither git nor an entry starts plain omp there and says how to make it an airport; run again it makes no second tab, and no store is made", async () => {
		const f = fixture();
		const space = f.world.space("sp1", f.plain);
		f.world.shown = { space: "sp1", tab: space.tabs[0].id };
		const s = ioOf(f);
		expect(await main(["open", "tower"], s.io)).toBe(0);
		expect(s.err).toEqual([]);
		expect(s.out).toEqual([`${f.plain} is plain omp, not an airport: it is not in a git repository with a main checkout and has no entry in ${path.join(f.userHome, ".airport", "places.yml")}. Put it in a git repository, or add an entry for it to that file, to make it one. A plain omp session is open there.`]);
		expect(f.world.did("tab.new")).toEqual([{ space: "sp1", name: "omp", folder: f.plain, argv: ["omp"], focus: true }]);
		expect([f.world.did("tab.select"), f.world.did("pane.focus")]).toEqual([[], []]);

		expect(await main(["open", "tower"], s.io)).toBe(0);
		expect(f.world.did("tab.new")).toHaveLength(1);
		expect(load(paths(f.state, "sp1"))).toBeUndefined();
	});
});
