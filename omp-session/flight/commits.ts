// Its own git helper: the checks here need the exit code and the error text.
const git = (cwd: string, args: string[]): { ok: boolean; code: number; out: string; err: string } => {
	const proc = Bun.spawnSync(["git", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	return { ok: proc.exitCode === 0, code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
};

/**
 * The base branch as every plan check reads it, at file too: origin's copy, else the local branch. Only a full ref
 * name that is a branch: an expression such as `main~1` is an older revision that would count base commits as a
 * step's work, and a symbolic ref such as origin's `HEAD` may later name another branch.
 */
export const baseRef = (cwd: string, base: string): string | undefined =>
	[`refs/remotes/origin/${base}`, `refs/heads/${base}`].find(ref => git(cwd, ["show-ref", "--verify", "--quiet", ref]).ok && !git(cwd, ["symbolic-ref", "--quiet", ref]).ok);

/** The repository check and the base branch a plan is filed with: the one named, else the branch origin's HEAD names, else `main`. */
export function planBase(cwd: string, named?: string): { base: string } | { why: string } {
	if (!git(cwd, ["rev-parse", "--git-dir"]).ok) return { why: `base: ${cwd} is not a git repository: a flight plan needs one` };
	const head = git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
	const base = named ?? (head.ok ? head.out.trim().replace(/^origin\//, "") : "main");
	return baseRef(cwd, base) === undefined ? { why: `base: ${base} is not a branch of this repository here (origin's copy or a local branch)` } : { base };
}

const SHALLOW = "the history here is shallow: deepen it (git fetch --unshallow) and try again";
const isShallow = (cwd: string): boolean => git(cwd, ["rev-parse", "--is-shallow-repository"]).out.trim() === "true";

/** Why git could not answer, in its own words, with the way forward when the history is shallow. */
const cannotSay = (cwd: string, result: { err: string }): string => `git cannot say: ${result.err.trim()}${isShallow(cwd) ? `; ${SHALLOW}` : ""}`;

/** The base branch's ref in a readable repository, or why there is none. */
function readBase(cwd: string, base: string): { ref: string } | { failed: string } {
	const head = git(cwd, ["rev-parse", "--verify", "HEAD"]);
	if (!head.ok) return { failed: cannotSay(cwd, head) };
	const ref = baseRef(cwd, base);
	return ref === undefined ? { failed: `the branch's base ${base} is not readable here` } : { ref };
}

/** The commits on HEAD that the base branch does not have, oldest first (parents before children), merges left out; `unrelated` when HEAD shares no history with it, or why git cannot say. */
function beyondBase(cwd: string, base: string): string[] | "unrelated" | { failed: string } {
	const read = readBase(cwd, base);
	if ("failed" in read) return read;
	const common = git(cwd, ["merge-base", "HEAD", read.ref]);
	// Exit 1 is no merge base: no common history, unless a shallow clone cut it off.
	if (common.code === 1) return isShallow(cwd) ? { failed: `the history here is shallow, so git cannot see where the branch leaves ${base}: deepen it (git fetch --unshallow)` } : "unrelated";
	if (!common.ok) return { failed: cannotSay(cwd, common) };
	const list = git(cwd, ["rev-list", "--reverse", "--topo-order", "--no-merges", "HEAD", `^${read.ref}`]);
	return list.ok ? list.out.split("\n").filter(Boolean) : { failed: cannotSay(cwd, list) };
}

/** The full hashes of the commits a pilot named, in branch order; or why one is refused. No names is no commits, with no repository needed. */
export function resolveCommits(cwd: string, base: string, names: readonly string[]): { hashes: string[] } | { why: string } {
	if (names.length === 0) return { hashes: [] };
	const branch = beyondBase(cwd, base);
	if (branch === "unrelated") return { why: `commit ${names[0]} has no history in common with ${base}: it is not a commit of this branch beyond it` };
	if (!Array.isArray(branch)) return { why: `commits cannot be checked: ${branch.failed}` };
	const named = new Set<string>();
	for (const name of names) {
		const found = git(cwd, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);
		const hash = found.out.trim();
		if (!found.ok || !branch.includes(hash)) return { why: `commit ${name} is not a commit of this branch beyond ${base} (a merge, a base commit or a commit of another branch does not count)` };
		named.add(hash);
	}
	return { hashes: branch.filter(hash => named.has(hash)) };
}

/** Which stored hashes are no longer on the branch beyond its base, as `end` judged them: rewritten away, or taken in by the base since; all of them when git cannot say, since none is then provable. No hashes needs no repository. */
export function missingCommits(cwd: string, base: string, stored: readonly string[]): string[] {
	const branch = stored.length === 0 ? [] : beyondBase(cwd, base);
	return Array.isArray(branch) ? stored.filter(hash => !branch.includes(hash)) : [...stored];
}

/** `<short hash> <subject>` for each hash, as a brief lists them. */
export const commitLines = (cwd: string, hashes: readonly string[]): string[] =>
	hashes.map(hash => {
		const line = git(cwd, ["log", "--no-walk", "--no-show-signature", "--format=%h %s", hash]);
		return line.ok ? line.out.trim() : hash;
	});

/** The lines added plus deleted by the given commits; a binary file counts 0. */
export const changedLines = (cwd: string, hashes: readonly string[]): number =>
	hashes.reduce(
		(total, hash) =>
			total +
			git(cwd, ["show", "--numstat", "--no-textconv", "--no-ext-diff", "--format=", hash])
				.out.split("\n")
				.filter(Boolean)
				.reduce((sum, line) => {
					const [added, deleted] = line.split("\t");
					return sum + (Number(added) || 0) + (Number(deleted) || 0);
				}, 0),
		0,
	);
