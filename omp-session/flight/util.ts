/** The package's one record guard: a parsed boundary value is a plain map; its fields stay unknown. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Collapses whitespace to single spaces and caps at `max` code points, so untrusted text (validator findings, agent results and records in status) stays on one line. */
export const oneLine = (text: string, max: number): string => [...text.replace(/\s+/g, " ").trim()].slice(0, max).join("");

export type ToolOut = { content: { type: "text"; text: string }[]; isError?: boolean };

export function textOut(text: string, isError = false): ToolOut {
	return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

export function fail(message: string): ToolOut {
	return textOut(message, true);
}

const git = (cwd: string, args: string[]): { ok: boolean; out: string } => {
	const proc = Bun.spawnSync(["git", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	return { ok: proc.exitCode === 0, out: proc.stdout.toString() };
};

/** The repository check and the base branch a plan is filed with: the one named, else origin's HEAD branch, else `main`. */
export function planBase(cwd: string, named?: string): { base: string } | { why: string } {
	if (!git(cwd, ["rev-parse", "--git-dir"]).ok) return { why: `base: ${cwd} is not a git repository: a flight plan needs one` };
	const head = git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
	const base = named ?? (head.ok ? head.out.trim().replace(/^origin\//, "") : "main");
	const hasRef = [`refs/remotes/origin/${base}`, `refs/heads/${base}`].some(
		ref => git(cwd, ["show-ref", "--verify", "--quiet", ref]).ok && !git(cwd, ["symbolic-ref", "--quiet", ref]).ok,
	);
	return hasRef ? { base } : { why: `base: ${base} is not a branch of this repository here (origin's copy or a local branch)` };
}
