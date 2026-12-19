import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { boardJson, pageJson } from "../board/board.ts";
import { choose, open } from "../tower/open.ts";
import { sessionsOnOldFiles } from "../tower/old-files.ts";
import { releaseFolderByHand } from "../tower/folder-claim.ts";
import { tick } from "../tower/tick.ts";
import type { Interactive } from "../tower/types.ts";
import { type Build, buildText, readBuild } from "../../core/host/build.ts";
import { SERVER_URL_ENV, SERVER_URL_FILE_ENV } from "../../core/host/server-env.ts";
import { install } from "../install/install.ts";
import { serverAgent } from "../install/server-agent.ts";
import { flightplanPerson, type PersonPlanAsk, type PlanAsk } from "../flights/flightplan.ts";
import { refuseAsAgent, refuseChangeInAgentShell, refuseFromFlight, refuseInAgentShell, refuseInSession, refuseOutsideSession } from "../flights/guards.ts";
import { type Args, runOp } from "../flights/ops.ts";
import { listTickets, showScratchpad, showTicket } from "../flights/ticket-views.ts";
import { park } from "../tower/park.ts";
import { runPlace } from "../places.ts";
import { type Run, spaceOf, spawnRun } from "../../core/host/run.ts";
import { PlanError } from "../../core/store/plan-store.ts";
import { AirportError, airportHome, type NewFlight } from "../../core/store/store.ts";
import { openProgramStore } from "../store.ts";
import { upgrade } from "../install/upgrade.ts";

const FLIGHT_COMMANDS = ["new", "start", "assign", "send", "close", "status", "sessions", "flightplan"];
const NEW_USAGE = "new needs JSON on stdin: {id?, title, charter, repo?, effort?}";
const PLAN_USAGE = "flightplan needs show <flight> | continue <flight> <holds> <words...> | approve <flight> <holds> [words...] | refuse <flight> <holds> <reason...>";

function isNewFlight(value: unknown): value is NewFlight {
	if (typeof value !== "object" || value === null) return false;
	const flight = value as Record<string, unknown>;
	const optional = (key: string): boolean => flight[key] === undefined || typeof flight[key] === "string";
	return optional("id") && typeof flight.title === "string" && typeof flight.charter === "string" && optional("repo") && optional("effort");
}

function parseNewFlight(text: string): NewFlight {
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		// Parsing a string fails only when it is not JSON, which is the same refusal as JSON of the wrong shape.
		throw new AirportError(NEW_USAGE);
	}
	if (!isNewFlight(body)) throw new AirportError(NEW_USAGE);
	return body;
}

/** `flightplan`'s arguments after the command: the op, the flight, then an answer's hold count (a whole number from 1) and its words; continue and refuse need words. */
function parsePlan(rest: string[]): { flight: string; plan: PlanAsk } {
	const [op, flight, count, ...words] = rest;
	const holds = /^[1-9]\d*$/.test(count ?? "") ? Number(count) : 0;
	if (flight && op === "show" && count === undefined) return { flight, plan: { op } };
	if (flight && holds > 0 && (op === "approve" || ((op === "continue" || op === "refuse") && words.length > 0))) return { flight, plan: { op, holds, words: words.join(" ") } };
	throw new AirportError(PLAN_USAGE);
}

function parseTicket(text: string | undefined): number | undefined {
	const ticket = Number(text?.match(/^#?(\d+)$/)?.[1]);
	return Number.isSafeInteger(ticket) && ticket > 0 ? ticket : undefined;
}

// The options that take a value; `--json` takes none.
const VALUED_OPTIONS = ["--scope", "--assignee", "--label", "--find", "--space", "--option", "--text", "--head", "--server"];

/** The value after option `name` in `argv`, absent when `name` is. The options start at `from`, by default after the command and its first argument; a value is passed over whole, so text that looks like an option (`--find --assignee`) is never read as one. */
function optionOf(argv: string[], name: string, from = 2): string | undefined {
	for (let at = from; at < argv.length; at += VALUED_OPTIONS.includes(argv[at]) ? 2 : 1) {
		if (argv[at] !== name) continue;
		if (at + 1 >= argv.length) throw new AirportError(`${name} needs a value`);
		return argv[at + 1];
	}
	return undefined;
}

export async function main(
	argv: string[],
	io: { run: Run; interactive: Interactive; anyKey: () => Promise<void>; env: NodeJS.ProcessEnv; cwd: string; install: string; userHome: string; stdin: () => Promise<string>; out: (text: string) => void; err: (text: string) => void; now: () => number; random: () => number; sleep: (ms: number) => Promise<void>; columns?: number; binary?: string; build?: Build },
): Promise<number> {
	const [command, herdrHome] = argv;
	const stop = new AbortController();
	const ctx = { run: io.run, home: airportHome(io.env), install: io.install, userHome: io.userHome, shell: io.env.SHELL || "/bin/zsh", env: io.env, now: io.now, sleep: io.sleep, random: io.random, signal: stop.signal };
	// The first SIGTERM or SIGINT is caught for the whole `assign`, `send` or `flightplan` command, so a stop never ends it with a row posted. It has an effect only once a delivery sees it: `assign` before it changes anything, `deliver` before it posts and in its wait for the session, where it ends the command with the row withdrawn; a `flightplan` answer already applied stands.
	// A send to `controller` and a command refused before it delivers run to their end whatever came. The other commands keep what a signal does by default, and a second signal does that here too.
	const waits = command === "assign" || command === "send" || command === "flightplan";
	const abort = (): void => stop.abort();
	if (waits) for (const name of ["SIGTERM", "SIGINT"] as const) process.once(name, abort);
	try {
		if (command === "tick") {
			io.out(JSON.stringify(await tick(ctx, argv.includes("--boot"))));
		} else if (command === "open") {
			const said = await open(ctx, argv[1]);
			if (said) io.out(said);
		} else if (command === "choose") {
			const said = await choose(ctx, argv[1], io.cwd, io.interactive);
			if (said) io.out(said);
		} else if (command === "install") {
			if (!herdrHome || herdrHome.startsWith("--")) throw new AirportError("install needs <herdr home>");
			const home = path.resolve(io.cwd, herdrHome);
			const serverArg = optionOf(argv, "--server", 2);
			const server = serverArg !== undefined ? path.resolve(io.cwd, serverArg) : undefined;
			const local = argv.includes("--local");
			const runner = io.binary ? { binary: io.binary } : { bun: process.execPath };
			let build = io.build;
			if (!build) {
				const head = await io.run(["git", "-C", io.install, "rev-parse", "HEAD"]);
				build = { version: "dev", commit: (head.code === 0 && head.stdout.trim()) || "unknown" };
			}
			const bin = io.env.XDG_BIN_HOME || path.join(io.env.HOME || io.userHome, ".local", "bin");
			// The board's script of an earlier install: an open tab keeps running its script after the install replaces it.
			const earlier = fs.existsSync(path.join(home, "mods", "airport-tickets", "main.js"));
			const { written, notes, keys, previousMode, serverUrlFile, previousServerUrlFile, keptServer, replacedServer, stateFolder, previousStateFolder, stateFolderChanged } = await install(
				home,
				io.install,
				{ ...runner, server, local, userHome: io.userHome, which: name => Bun.which(name), build, bin },
				io.run,
				io.env,
			);
			io.out(`Installed the airport ${buildText(build)} into ${path.join(home, "airport")} (${written.length} files).`);
			io.out(keptServer ? "Mode: server (kept; the server binary was not rebuilt)." : serverUrlFile ? `Mode: server (${serverUrlFile}).` : "Mode: local.");
			if (stateFolderChanged) {
				io.out(`State folder changed: was ${previousStateFolder}, now ${stateFolder}: running sessions and the tickets of local mode stay in the old folder; install again with AIRPORT_HOME=${previousStateFolder} to keep it.`);
			}
			io.out(`State folder: ${stateFolder}.`);
			if (replacedServer && serverUrlFile) {
				io.out(`Replaced bin/airport-server: a running server keeps the old build until restarted (run \`airport server-agent on\` on macOS, or stop and start \`AIRPORT_SERVER_HOME=${path.dirname(serverUrlFile)} ${path.join(home, "airport", "bin", "airport-server")} serve\`).`);
			}
			for (const note of notes) io.out(note);
			for (const line of keys) io.out(line);
			const app: Run = (cmd, options) => io.run(cmd, { ...options, env: { ...options?.env, HERDR_APP_HOME: home } });
			// An open board cannot be listed: its line goes with the restart lines, or alone when the install replaced an earlier one's files and names no session.
			const reopen = "Close and reopen an open ticket board: it keeps the earlier version's script.";
			const modeChanged = previousMode !== undefined && previousServerUrlFile !== serverUrlFile;
			const modeAdvice = "Mode changed: running sessions' `airport` commands follow the new mode at once while their own extension keeps the old mode — end and start each session afresh before using it again (end each controller's omp so the airport starts it again; end each flight's omp and start the flight again with `airport start <id>`)";
			const listingUrlFile = previousMode !== undefined ? previousServerUrlFile : serverUrlFile;
			const listingEnv: NodeJS.ProcessEnv = listingUrlFile
				? { ...io.env, [SERVER_URL_ENV]: undefined, [SERVER_URL_FILE_ENV]: listingUrlFile }
				: { ...io.env, [SERVER_URL_ENV]: undefined, [SERVER_URL_FILE_ENV]: undefined };
			try {
				const old = await sessionsOnOldFiles({ ...ctx, env: listingEnv, run: app, install: path.join(home, "airport") });
				if (modeChanged) {
					io.out(old.length > 0 ? [`${modeAdvice}:`, ...old.map(name => `- ${name}`), reopen].join("\n") : [`${modeAdvice}.`, reopen].join("\n"));
				} else if (old.length > 0) {
					io.out(["Running the files they started with (type /restart in each controller when its input box is empty; end each flight's omp and start the flight again with `airport start <id>`):", ...old.map(name => `- ${name}`), reopen].join("\n"));
				} else if (earlier) {
					io.out(reopen);
				}
			} catch (error) {
				if (!(error instanceof AirportError)) throw error;
				if (modeChanged) {
					io.out(`Could not list the live sessions (${error.message}). ${modeAdvice}.`);
				} else {
					io.out(`Could not list the live sessions (${error.message}): type /restart in each controller when its input box is empty; end each flight's omp and start the flight again with \`airport start <id>\``);
				}
				io.out(reopen);
			}
		} else if (command === "upgrade") {
			// A guard against running it there by accident, not a protection: AIRPORT_ROLE can be unset by a session.
			if (io.env.AIRPORT_ROLE) throw new AirportError("airport upgrade runs in a terminal of yours, not in a controller's or flight's session");
			const wanted = argv.slice(1).find(arg => !arg.startsWith("--"));
			return await upgrade(io.install, wanted, { force: argv.includes("--force") }, { interactive: io.interactive, env: io.env, out: io.out });
		} else if (command === "server-agent") {
			const action = argv[1];
			if ((action !== "on" && action !== "off" && action !== "restart" && action !== "status") || argv.length !== 2) {
				throw new AirportError("server-agent needs on | off | restart | status");
			}
			if ((action === "on" || action === "off" || action === "restart") && io.env.AIRPORT_ROLE) {
				throw new AirportError("airport server-agent on|off|restart runs in a terminal of yours, not in a controller's or flight's session");
			}
			io.out(await serverAgent(action, { install: io.install, userHome: io.userHome, env: io.env, run: io.run, sleep: io.sleep }));
		} else if (command === "park") {
			io.out(await park(ctx));
		} else if (command === "tower") {
			if (argv[1] !== "release" || argv.length > 3) {
				throw new AirportError("tower needs release [<folder>]");
			}
			io.out(await releaseFolderByHand(ctx, io.cwd, argv[2]));
		} else if (command === "place") {
			io.out(await runPlace(ctx, io.cwd, argv.slice(1)));
		} else if (command === "version") {
			io.out(buildText(readBuild(io.install)));
		} else if (command === "tickets") {
			refuseInSession(ctx);
			io.out(await listTickets(ctx, argv.includes("--closed"), io.columns));
		} else if (command === "ticket") {
			refuseInSession(ctx);
			const json = argv.includes("--json");
			if (json) refuseInAgentShell(ctx);
			const ticket = parseTicket(argv[1]);
			if (ticket === undefined) throw new AirportError("ticket needs a ticket number");
			io.out(json ? await pageJson(ctx, ticket, optionOf(argv, "--space")) : await showTicket(ctx, ticket, io.columns));
		} else if (command === "board") {
			refuseInSession(ctx);
			refuseInAgentShell(ctx);
			if (!argv[1]) throw new AirportError("board needs <space id>");
			io.out(await boardJson(ctx, argv[1], { scope: optionOf(argv, "--scope"), assignee: optionOf(argv, "--assignee"), label: optionOf(argv, "--label"), find: optionOf(argv, "--find") }));
		} else if (command === "scratchpad") {
			refuseAsAgent(ctx, "the scratchpad is the controller's tool: a person reads it with airport scratchpad in a terminal of their own");
			io.out(await showScratchpad(ctx, optionOf(argv, "--space", 1), argv.includes("--struck"), io.columns));
		} else if (command === "flightplan" && (argv[1] === "resume" || argv[1] === "stop")) {
			refuseChangeInAgentShell("flightplan", ctx);
			let ask: PersonPlanAsk;
			if (argv[1] === "resume") {
				const [, session, count, ...words] = argv.slice(1);
				if (!session || !/^[1-9]\d*$/.test(count ?? "")) throw new AirportError("flightplan resume needs <session> <holds> [words...]");
				ask = { op: "resume", session, holds: Number(count), words: words.join(" ") };
			} else {
				const [, session, ...words] = argv.slice(1);
				const reason = words.join(" ");
				if (!session || reason.trim() === "") throw new AirportError("flightplan stop needs <session> <reason...>");
				ask = { op: "stop", session, reason };
			}
			const space = await spaceOf(ctx);
			const store = openProgramStore(ctx);
			try {
				io.out(await flightplanPerson(ctx, store, space, ask));
			} catch (error) {
				throw error instanceof PlanError ? new AirportError(error.message) : error;
			} finally {
				store.dispose();
			}
		} else if (FLIGHT_COMMANDS.includes(command)) {
			refuseFromFlight(command, ctx);
			// A guard against mistakes and against a subagent's shell, not a barrier: it rests on OMPCODE, which a session can unset.
			refuseChangeInAgentShell(command, ctx);
			// Also a guard against mistakes, not a barrier: `send` and `assign` rest on AIRPORT_ROLE and AIRPORT_FLIGHT, which a session can set. Asked before stdin is read.
			refuseOutsideSession(command, ctx);
			const rest = argv.slice(1);
			let args: Args;
			if (command === "new") {
				args = { input: parseNewFlight(await io.stdin()) };
			} else if (command === "assign") {
				const ticket = parseTicket(rest[1]);
				if (!rest[0] || ticket === undefined) throw new AirportError("assign needs flight, ticket");
				args = { flight: rest[0], ticket, text: rest.slice(2).join(" ") };
			} else if (command === "send") {
				args = { flight: rest[0], text: rest.length > 1 ? rest.slice(1).join(" ") : (await io.stdin()).trim() };
			} else if (command === "status") {
				args = { json: rest.includes("--json"), withText: rest.includes("--with-text") };
			} else if (command === "sessions") {
				// A `--limit` with no value or no whole number goes on as NaN, which `runOp` refuses in the words of every bad limit.
				const at = argv.indexOf("--limit", 1);
				const digits = at < 0 ? undefined : (argv[at + 1] ?? "");
				args = { flight: rest.find((arg, index) => !arg.startsWith("--") && rest[index - 1] !== "--limit"), limit: digits === undefined ? undefined : /^\d+$/.test(digits) ? Number(digits) : Number.NaN };
			} else if (command === "flightplan") {
				args = parsePlan(rest);
			} else {
				args = { flight: rest.find(arg => !arg.startsWith("--")) };
			}
			io.out(await runOp(command, args, ctx));
		} else {
			io.err("usage: airport new | start <flight> | assign <flight> <ticket> [text...] | send <flight> [text...] | close <flight> | status [--json [--with-text]] | sessions [<flight>] [--limit <n>] | flightplan show <flight> | flightplan continue <flight> <holds> <words...> | flightplan approve <flight> <holds> [words...] | flightplan refuse <flight> <holds> <reason...> | tickets [--closed] | ticket <n> [--json [--space <id>]] | scratchpad [--space <id>] [--struck] | board <space id> [--scope tower|all|<place key>] [--assignee <name>|-] [--label <name>] [--find <text>] | open <yazi|lazygit|tickets|tickets-tab|tower> | tower release [<folder>] | place set|list|show|remove ... | tick [--boot] | install <herdr home> [--server <path> | --local] | server-agent <on|off|restart|status> | upgrade [<version>] [--force] | park | version");
			return 1;
		}
		return 0;
	} catch (error) {
		const known = error instanceof AirportError;
		io.err(known ? error.message : error instanceof Error && error.stack ? error.stack : String(error));
		// The chooser's panel closes when this program ends: its error stays until a key is pressed.
		if (command === "choose") {
			io.err("Press any key to close.");
			await io.anyKey();
		}
		return known ? 1 : 2;
	} finally {
		if (waits) for (const name of ["SIGTERM", "SIGINT"] as const) process.off(name, abort);
	}
}

/** This process's own input, output and clock; `install` is the folder the program's files are in. */
export function processIo(install: string): Parameters<typeof main>[1] {
	return {
		run: spawnRun,
		interactive: async (cmd, options) => {
			try {
				return await Bun.spawn(cmd, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ["inherit", "inherit", "inherit"] }).exited;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				return 127;
			}
		},
		anyKey: () =>
			new Promise<void>(resolve => {
				process.stdin.setRawMode?.(true);
				process.stdin.once("data", () => {
					// A stream left flowing keeps the program from ending.
					process.stdin.setRawMode?.(false);
					process.stdin.pause();
					resolve();
				});
				process.stdin.resume();
			}),
		env: process.env,
		cwd: process.cwd(),
		install,
		userHome: os.homedir(),
		stdin: () => Bun.stdin.text(),
		out: text => process.stdout.write(`${text}\n`),
		err: text => process.stderr.write(`${text}\n`),
		now: Date.now,
		random: Math.random,
		sleep: ms => Bun.sleep(ms),
		columns: process.stdout.isTTY && process.stdout.columns > 0 ? process.stdout.columns : undefined,
	};
}

if (import.meta.main) {
	// exitCode, not exit(): the output is flushed before the process ends.
	process.exitCode = await main(process.argv.slice(2), processIo(path.resolve(import.meta.dir, "..", "..")));
}
