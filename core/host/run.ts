import * as fs from "node:fs";
import * as path from "node:path";
import { commandsFor } from "./places.ts";
import { AirportError, type Repo, folderKey } from "../store/store.ts";

export type Run = (cmd: string[], options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }) => Promise<{ code: number; stdout: string; stderr: string }>;

/** `signal` aborts at the first SIGTERM or SIGINT of an `assign` or `send`, the only commands that listen for one. Only a delivery looks at it: `assign` before it changes anything, `deliver` before it posts and while it waits for a flight's session to take a message. A send to `controller` or a refusal before the delivery runs to its end. */
export interface Context { run: Run; home: string; install: string; userHome: string; shell: string; env: NodeJS.ProcessEnv; now: () => number; sleep: (ms: number) => Promise<void>; random: () => number; signal?: AbortSignal }

export type Live = Map<string, { state: string; status: string | null }>;

export const DEFAULT_TIMEOUT_MS = 20_000;
const KILL_GRACE_MS = 2_000;

/** A path as the file system names it; one that does not exist is returned as given. */
export function real(target: string): string {
	return fs.existsSync(target) ? fs.realpathSync(target) : target;
}

/** The canonical folder `place_key` for `dir`: its native realpath when it exists (one spelling on case-insensitive volumes), else `path.resolve(dir)`. */
export function folderPlaceKey(dir: string): string {
	return fs.existsSync(dir) ? fs.realpathSync.native(dir) : path.resolve(dir);
}

/** The Git worktree root holding `dir`: walks up from `real(dir)` to the nearest folder containing a `.git` entry (file or directory), else `real(dir)`. A path that does not exist is returned as given. */
export function worktreeRoot(dir: string): string {
	if (!fs.existsSync(dir)) return dir;
	const start = fs.realpathSync(dir);
	let cur = start;
	for (;;) {
		if (fs.existsSync(path.join(cur, ".git"))) return cur;
		const parent = path.dirname(cur);
		if (parent === cur) return start;
		cur = parent;
	}
}

/**
 * Runs a program to the end; one that cannot be started answers like a shell's "command not found", and one that outlives
 * its limit is ended (code 124): SIGTERM, then SIGKILL two seconds later.
 */
export const spawnRun: Run = async (cmd, options) => {
	let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		proc = Bun.spawn(cmd, {
			cwd: options?.cwd,
			env: { ...process.env, ...options?.env, GIT_TERMINAL_PROMPT: "0" },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
	} catch (error) {
		return { code: 127, stdout: "", stderr: String(error) };
	}
	const limit = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const finished = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	// The limit does not wait for the pipes to close: a child of the killed program can hold them open.
	const expired = Promise.withResolvers<undefined>();
	const timer = setTimeout(() => {
		// SIGTERM first: git removes its lock files from its signal handlers.
		proc.kill("SIGTERM");
		setTimeout(() => proc.kill("SIGKILL"), KILL_GRACE_MS).unref();
		expired.resolve(undefined);
	}, limit);
	const done = await Promise.race([finished, expired.promise]);
	clearTimeout(timer);
	if (!done) return { code: 124, stdout: "", stderr: `timed out after ${limit} ms` };
	const [stdout, stderr, code] = done;
	return { code, stdout, stderr };
};

/**
 * The place `cwd` is in: the repository, named by its main checkout whichever worktree `cwd` is in, or else, for a folder git
 * finds in no repository, the folder itself, labelled `~` when it is `home`. Undefined for a path whose stat fails or is no folder,
 * or in a bare repository. When git cannot answer (an unsafe repository, a broken worktree link, git missing or too slow) it throws
 * an `AirportError` with the first line of the failure: a guess would give the folder a place of its own for good.
 */
export async function repoFor(cwd: string, run: Run, home: string, opts?: { ignorePlacesFile?: boolean }): Promise<Repo | undefined> {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(cwd);
	} catch (error) {
		// Missing, unreadable, or a path through a file: no folder. Any other failure is the caller's to see.
		if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
		throw error;
	}
	if (!stat.isDirectory()) return undefined;
	// An entry in the user's places file wins over git in local mode: in server mode the file is not read.
	const dir = fs.realpathSync(cwd);
	if (!opts?.ignorePlacesFile && commandsFor(home, dir)) return { key: `place:${dir}`, label: path.basename(dir) || dir, main: dir };
	// In the C locale, since a folder place is told by git's own words. A broken worktree link says `not a git repository: <path>`
	// with no parents searched: that folder is in a repository git cannot read.
	const common = await run(["git", "rev-parse", "--git-common-dir"], { cwd, env: { LC_ALL: "C" } });
	if (common.code !== 0) {
		// Under `safe.bareRepository=explicit` git refuses a bare repository rather than reading it: still a bare repository.
		if (/cannot use bare repository/.test(common.stderr)) return undefined;
		if (!/not a git repository \(or any (of the parent directories|parent up to mount point)/i.test(common.stderr)) throw gitCannotRead(cwd, common);
		const real = fs.realpathSync(cwd);
		const label = fs.existsSync(home) && real === fs.realpathSync(home) ? "~" : path.basename(real) || real;
		return { key: folderKey(real), label, main: real, folder: true };
	}
	const list = await run(["git", "worktree", "list", "--porcelain"], { cwd });
	if (list.code !== 0) throw gitCannotRead(cwd, list);
	const [first] = list.stdout.split("\n\n");
	const main = first.match(/^worktree (.+)$/m)?.[1];
	if (!main || /^bare$/m.test(first)) return undefined;
	return { key: fs.realpathSync(path.resolve(cwd, common.stdout.trim())), label: path.basename(main), main };
}

function gitCannotRead(cwd: string, result: { code: number; stderr: string }): AirportError {
	return new AirportError(`git cannot read ${cwd}: ${result.stderr.trim().split("\n")[0] || `it ended with ${result.code}`}`);
}

/** The folder a repository argument names: `~` and `~/…` start from `home`, anything else from `folder`. */
export function repoPath(given: string, folder: string, home: string): string {
	return given === "~" || given.startsWith("~/") ? path.join(home, given.slice(1)) : path.resolve(folder, given);
}

/** The JSON a command printed (stdout, else stderr), `undefined` when it was not JSON, and the text itself. */
function printedJson(result: { stdout: string; stderr: string }): { body: unknown; text: string } {
	const text = result.stdout.trim() || result.stderr.trim();
	try {
		return { body: JSON.parse(text), text };
	} catch {
		// Parsing a string fails only when it is not JSON, which callers report with the text.
		return { body: undefined, text };
	}
}

export async function hcJson<T>(run: Run, args: string[]): Promise<T> {
	const result = await run(["hc", ...args]);
	const { body, text } = printedJson(result);
	const error = (body as { error?: { kind?: string; message?: string } } | null | undefined)?.error;
	if (result.code !== 0 || error || body === undefined) throw new AirportError(`hc ${args[0]} failed: ${error?.message ?? text}`, error?.kind);
	return body as T;
}

export async function appJson<T>(run: Run, args: string[]): Promise<T> {
	const result = await run(["herdr-app", ...args]);
	const { body, text } = printedJson(result);
	const error = (body as { error?: unknown } | null | undefined)?.error;
	if (result.code !== 0 || typeof error === "string" || body === undefined) {
		throw new AirportError(`herdr-app ${args[0] === "do" ? args[1] : args[0]} failed: ${typeof error === "string" ? error : text}`, typeof error === "string" ? error : undefined);
	}
	return body as T;
}

export async function liveTerminals(run: Run): Promise<Live> {
	const { terminals } = await hcJson<{ terminals: { address: string; state: string; status?: string }[] }>(run, ["ls", "--all", "--json"]);
	return new Map(terminals.map(terminal => [terminal.address, { state: terminal.state, status: terminal.status ?? null }]));
}

/** The workspace of the terminal this program runs in, from the labels Herdr puts on it. A flight's session has no label of its own: it takes the `AIRPORT_SPACE` its start put there, without asking hc. */
export async function spaceOf(ctx: Context): Promise<string> {
	const terminal = ctx.env.HC_TERMINAL_ID;
	const space = ctx.env.AIRPORT_FLIGHT
		? ctx.env.AIRPORT_SPACE
		: terminal
			? (await hcJson<{ labels?: Record<string, string> }>(ctx.run, ["get", terminal, "--json"])).labels?.["herdr.space"]
			: undefined;
	if (!space) throw new AirportError("no tower here: run this in a terminal of a Herdr workspace");
	return space;
}
