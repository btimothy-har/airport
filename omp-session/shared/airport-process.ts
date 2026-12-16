/**
 * Runs the airport program from a session: the one way the extension's tools and looks call it, and how a process group is ended.
 */
import * as path from "node:path";

/** How long a stopped reporter's or look's processes get between SIGTERM and SIGKILL, as `spawnRun` gives a command. */
const KILL_GRACE_MS = 2_000;

/** Ends a process group started `detached`: SIGTERM, then SIGKILL `KILL_GRACE_MS` later. A group that is gone already is no error. */
export function endGroup(pid: number): void {
	const kill = (sig: NodeJS.Signals): void => {
		try {
			process.kill(-pid, sig);
		} catch {
			// The group is gone already.
		}
	};
	kill("SIGTERM");
	setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS).unref();
}

/**
 * Runs the airport program in the folder above this file, which checks its arguments itself. `OMPCODE` is left out whatever the session got.
 * With `limitMs` it runs as a process group of its own, and past the limit the whole group is ended, so the `hc` and `git` it started do not
 * outlive it with their own timers; the run then fails (code 124) without waiting for the pipes, which a child that has not ended yet may hold.
 */
export async function runAirport(args: string[], stdin?: string, signal?: AbortSignal, limitMs?: number): Promise<{ code: number; text: string; out: string }> {
	const env = { ...process.env };
	delete env.OMPCODE;
	let proc: Bun.Subprocess<"ignore" | Blob, "pipe", "pipe">;
	try {
		proc = Bun.spawn([path.join(import.meta.dir, "..", "..", "airport"), ...args], {
			stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
			stdout: "pipe",
			stderr: "pipe",
			env,
			signal,
			detached: limitMs !== undefined,
		});
	} catch (error) {
		// A program that cannot be started fails like any other.
		return { code: 127, text: String(error), out: "" };
	}
	const finished = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	const expired = Promise.withResolvers<undefined>();
	const timer =
		limitMs === undefined
			? undefined
			: setTimeout(() => {
					endGroup(proc.pid);
					expired.resolve(undefined);
				}, limitMs);
	const done = await Promise.race([finished, expired.promise]);
	clearTimeout(timer);
	if (!done) return { code: 124, text: `the airport program took longer than ${limitMs} ms and was ended`, out: "" };
	const [out, err, code] = done;
	return { code, text: [out.trim(), err.trim()].filter(Boolean).join("\n") || `the airport program ended with ${code}`, out: out.trim() };
}
