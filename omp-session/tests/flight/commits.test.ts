import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cleanHostEnv } from "../../../testing/server.ts";
import { baseRef, changedLines, missingCommits, planBase, resolveCommits } from "../../flight/commits.ts";

const dirs: string[] = [];
const saved = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };

beforeAll(() => {
	process.env.GIT_CONFIG_GLOBAL = "/dev/null";
	process.env.GIT_CONFIG_NOSYSTEM = "1";
});

afterAll(() => {
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** A repository on `main` with one commit, and helpers that run git there and commit a file with a given date and content. */
function repo() {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fp-commits-"));
	dirs.push(cwd);
	const run = (args: string[], env: Record<string, string> = {}): string => {
		const proc = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, env: cleanHostEnv({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...env }) });
		if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
		return proc.stdout.toString().trim();
	};
	const git = (...args: string[]): string => run(args);
	const commit = (name: string, { date = "2020-01-01T00:00:00Z", content = name }: { date?: string; content?: string | Buffer } = {}): string => {
		fs.writeFileSync(path.join(cwd, name), content);
		git("add", name);
		run(["commit", "-qm", name], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
		return git("rev-parse", "HEAD");
	};
	git("init", "-q", "-b", "main");
	commit("base");
	return { cwd, git, commit };
}

// One scratch repository shared by the table rows: work has `absorbed`, `kept` and a merge beyond main, then main moves up to `absorbed`; `other` is on another branch; `shallow` is a clone one commit deep.
const at = { cwd: "", absorbed: "", kept: "", merge: "", other: "", shallow: "" };
beforeAll(() => {
	const { cwd, git, commit } = repo();
	git("switch", "-qc", "side");
	commit("s");
	git("switch", "-qc", "work", "main");
	at.absorbed = commit("absorbed");
	at.kept = commit("kept");
	git("switch", "-qc", "other");
	at.other = commit("other");
	git("switch", "-q", "work");
	git("merge", "-q", "--no-ff", "-m", "merge side", "side");
	at.merge = git("rev-parse", "HEAD");
	git("branch", "-f", "main", at.absorbed);
	at.cwd = cwd;
	at.shallow = `${cwd}-shallow`;
	dirs.push(at.shallow);
	git("clone", "-q", "--depth", "1", "--no-single-branch", `file://${cwd}`, at.shallow);
});

describe("resolveCommits", () => {
	test("stores each name as a full hash in branch order, parents before children, whatever their dates and the order named", () => {
		const { cwd, git, commit } = repo();
		git("switch", "-qc", "work");
		const parent = commit("p", { date: "2030-01-01T00:00:00Z" });
		git("switch", "-qc", "side");
		commit("y", { date: "2025-01-01T00:00:00Z" });
		git("switch", "-q", "work");
		const child = commit("c", { date: "2000-01-01T00:00:00Z" });
		git("merge", "-q", "--no-ff", "-m", "merge side", "side");
		expect(resolveCommits(cwd, "main", [child.slice(0, 8), parent])).toEqual({ hashes: [parent, child] });
	});

	test("refuses a commit of a branch that shares no history with the base", () => {
		const { cwd, git, commit } = repo();
		git("switch", "-q", "--orphan", "stranger");
		const stray = commit("stray");
		expect(resolveCommits(cwd, "main", [stray])).toEqual({ why: `commit ${stray} has no history in common with main: it is not a commit of this branch beyond it` });
	});

	test("no names is no commits, and needs no repository", () => {
		expect(resolveCommits(os.tmpdir(), "main", [])).toEqual({ hashes: [] });
	});

	test.each([
		["a shallow history is not called unrelated", () => at.shallow, "main", "commits cannot be checked: the history here is shallow, so git cannot see where the branch leaves main: deepen it (git fetch --unshallow)"],
		["a git that fails gives its own error", () => os.tmpdir(), "main", "commits cannot be checked: git cannot say: fatal: not a git repository (or any of the parent directories): .git"],
		["a base with no branch is not readable", () => at.cwd, "gone", "commits cannot be checked: the branch's base gone is not readable here"],
	])("%s", (_case, cwd, base, why) => {
		expect(resolveCommits(cwd(), base, [at.kept])).toEqual({ why });
	});

	test.each([
		["a commit of another branch", () => at.other],
		["a merge commit", () => at.merge],
		["a base commit", () => at.absorbed],
	])("refuses %s", (_case, name) => {
		const why = `commit ${name()} is not a commit of this branch beyond main (a merge, a base commit or a commit of another branch does not count)`;
		expect(resolveCommits(at.cwd, "main", [name()])).toEqual({ why });
	});
});

describe("missingCommits", () => {
	test.each([
		["a commit of another branch, as a rewritten branch leaves it", "main", () => [at.kept, at.other], () => [at.other]],
		["a commit the base branch has since taken in", "main", () => [at.absorbed], () => [at.absorbed]],
		["every commit when the base's branch is gone, since none is provable", "gone", () => [at.kept], () => [at.kept]],
	])("names a stored hash that is no longer on the branch beyond its base: %s", (_case, base, stored, gone) => {
		expect(missingCommits(at.cwd, base, stored())).toEqual(gone());
	});
});

test.each([
	["origin's copy first", () => at.shallow, "main", "refs/remotes/origin/main"],
	["else the local branch", () => at.cwd, "main", "refs/heads/main"],
	["never a symbolic ref, which may later name another branch", () => at.shallow, "HEAD", undefined],
	["never an expression such as an older revision", () => at.cwd, "main~1", undefined],
	["nothing for a name with no branch", () => at.cwd, "gone", undefined],
])("baseRef: %s", (_case, cwd, base, expected) => {
	expect(baseRef(cwd(), base)).toBe(expected);
});

test.each<[string, (string | Buffer)[], number]>([
	["sums the lines added (3, then 2) and deleted (1) over the commits", ["1\n2\n3\n", "1\nx\n3\ny\n"], 6],
	["counts a binary file as 0", [Buffer.from([0, 1, 2, 0, 255])], 0],
])("changedLines %s", (_case, contents, expected) => {
	const { cwd, commit } = repo();
	expect(changedLines(cwd, contents.map((content) => commit("f", { content })))).toBe(expected);
});

test("planBase refuses a directory that is no git repository", () => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fp-commits-"));
	dirs.push(cwd);
	expect(planBase(cwd)).toEqual({ why: `base: ${cwd} is not a git repository: a flight plan needs one` });
});

const trunkIsOriginsHead = (git: (...args: string[]) => string): void => {
	git("update-ref", "refs/remotes/origin/trunk", "HEAD");
	git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
};

test.each<[string, (git: (...args: string[]) => string) => void, string | undefined, { base: string } | { why: string }]>([
	["main when origin names no branch", () => {}, undefined, { base: "main" }],
	["the branch origin's HEAD names", trunkIsOriginsHead, undefined, { base: "trunk" }],
	[
		"a named branch before the one origin's HEAD names",
		git => {
			trunkIsOriginsHead(git);
			git("branch", "release");
		},
		"release",
		{ base: "release" },
	],
	["a named base that is no branch here", () => {}, "gone", { why: "base: gone is not a branch of this repository here (origin's copy or a local branch)" }],
])("planBase gives %s", (_case, prepare, named, expected) => {
	const { cwd, git } = repo();
	prepare(git);
	expect(planBase(cwd, named)).toEqual(expected);
});
