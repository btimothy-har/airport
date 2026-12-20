import * as fs from "node:fs";
import * as path from "node:path";

export type Run = (cmd: string[], options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }) => Promise<{ code: number; stdout: string; stderr: string }>;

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

/** The folder a repository argument names: `~` and `~/…` start from `home`, anything else from `folder`. */
export function repoPath(given: string, folder: string, home: string): string {
	return given === "~" || given.startsWith("~/") ? path.join(home, given.slice(1)) : path.resolve(folder, given);
}
