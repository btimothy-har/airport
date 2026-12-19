import { afterAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { makeCopy, removeCopy } from "../../flights/copies.ts";
import { type Context, repoFor, spawnRun } from "../../../core/host/run.ts";
import { gitSandbox } from "../../../testing/world.ts";

gitSandbox();

const temps: string[] = [];
afterAll(() => {
	for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Stdout of a git command run in `cwd`, which must succeed. */
function git(cwd: string, ...args: string[]): string {
	const proc = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd });
	if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
	return proc.stdout.toString().trim();
}

function commit(dir: string, file: string, text: string): string {
	fs.writeFileSync(path.join(dir, file), text);
	git(dir, "add", file);
	git(dir, "commit", "-q", "-m", `change ${file}`);
	return git(dir, "rev-parse", "HEAD");
}

/** A bare `origin` holding one commit on `main`, the place `alpha` cloned from it, a second clone `peer` to push from, and an empty home. */
async function world() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-copies-")));
	temps.push(root);
	const [home, origin, place, peer] = ["home", "origin.git", "alpha", "peer"].map(name => path.join(root, name));
	fs.mkdirSync(home);
	git(root, "init", "-q", "--bare", "-b", "main", origin);
	git(root, "clone", "-q", origin, peer);
	commit(peer, "a.txt", "one");
	git(peer, "push", "-q", "origin", "main");
	git(root, "clone", "-q", origin, place);
	const ctx: Context = { run: spawnRun, home: path.join(root, "state"), install: "", userHome: home, shell: "/bin/sh", env: {}, now: () => new Date(2026, 11, 8, 14, 42, 23).getTime(), sleep: async () => {}, random: () => 0 };
	const repo = (await repoFor(place, spawnRun, home))!;
	return { root, home, place, peer, ctx, repo, copy: () => makeCopy(ctx, repo, "a") };
}

test("a copy is cut from the origin tip as just fetched", async () => {
	const w = await world();
	const pushed = commit(w.peer, "b.txt", "two");
	git(w.peer, "push", "-q", "origin", "main");

	const copy = await w.copy();

	expect(copy.base).toBe("refs/remotes/origin/main");
	expect(git(copy.path, "rev-parse", "HEAD")).toBe(pushed);
});

test("seven concurrent copies at the same second all succeed with distinct local-time UUIDv4 directories and checked-out branches", async () => {
	const w = await world();

	const settled = await Promise.allSettled(Array.from({ length: 7 }, (_, i) => makeCopy(w.ctx, w.repo, `f${i}`)));

	expect(settled.flatMap(result => result.status === "rejected" ? [String(result.reason)] : [])).toEqual([]);
	const copies = settled.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
	expect(new Set(copies.map(copy => copy.path)).size).toBe(7);
	expect(new Set(copies.map(copy => copy.branch)).size).toBe(7);
	for (const copy of copies) {
		const name = path.basename(copy.path);
		expect(name).toMatch(/^20261208-144223-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(copy.path).toBe(path.join(w.home, ".airport", "wt", "alpha", name));
		expect(copy.branch).toBe(`wt/${name}`);
		expect(git(copy.path, "symbolic-ref", "--short", "HEAD")).toBe(copy.branch);
	}
});

test.each<[string, (dir: string, place: string, name: string) => void]>([
	["a folder", (dir, _, name) => fs.mkdirSync(path.join(dir, name))],
	["a sibling patch", (dir, _, name) => fs.writeFileSync(path.join(dir, `${name}.patch`), "x")],
	["a branch", (_, place, name) => { git(place, "branch", `wt/${name}`); }],
])("an occupied candidate name (%s) is skipped by resampling the suffix at the same timestamp", async (_kind, occupy) => {
	const w = await world();
	const takenUuid = "11111111-1111-4111-8111-111111111111";
	const freeUuid = "22222222-2222-4222-8222-222222222222";
	const taken = `20261208-144223-${takenUuid}`;
	const free = `20261208-144223-${freeUuid}`;
	const dir = path.join(w.home, ".airport", "wt", "alpha");
	fs.mkdirSync(dir, { recursive: true });
	occupy(dir, w.place, taken);
	const before = fs.readdirSync(dir);
	const spy = spyOn(globalThis.crypto, "randomUUID").mockReturnValueOnce(takenUuid).mockReturnValueOnce(freeUuid);
	try {
		const copy = await w.copy();

		expect(copy.path).toBe(path.join(dir, free));
		expect(fs.readdirSync(dir).sort()).toEqual([...before, free].sort());
	} finally {
		spy.mockRestore();
	}
});

test("a folder claim error other than an occupied name is returned without a retry", async () => {
	const w = await world();
	const error = Object.assign(new Error("permission denied"), { code: "EACCES" });
	const mkdirSync = fs.mkdirSync;
	const mkdir = spyOn(fs, "mkdirSync").mockImplementationOnce(mkdirSync).mockImplementationOnce(() => { throw error; });
	try {
		await expect(w.copy()).rejects.toBe(error);
	} finally {
		mkdir.mockRestore();
	}
});

test("closing a copy with nothing uncommitted removes it and leaves no patch, and its branch stays", async () => {
	const w = await world();
	const copy = await w.copy();
	const head = commit(copy.path, "c.txt", "committed");

	const { line: said } = await removeCopy(w.ctx, w.repo, copy);

	expect(fs.existsSync(copy.path)).toBe(false);
	expect(fs.existsSync(`${copy.path}.patch`)).toBe(false);
	expect(git(w.place, "rev-parse", copy.branch)).toBe(head);
	expect(said).toBe(`Its working copy ${copy.path} was removed; its branch ${copy.branch} stays in the repository`);
});

test("closing a copy counts the ignored files that go with it and saves none of them", async () => {
	const w = await world();
	fs.writeFileSync(path.join(w.place, ".gitignore"), "*.log\n");
	git(w.place, "add", ".gitignore");
	git(w.place, "commit", "-q", "-m", "ignore");
	git(w.place, "push", "-q", "origin", "main");
	const copy = await w.copy();
	fs.writeFileSync(path.join(copy.path, "x.log"), "noise");

	const { line: said } = await removeCopy(w.ctx, w.repo, copy);

	expect(said).toBe(`Its working copy ${copy.path} was removed; its branch ${copy.branch} stays in the repository; 1 ignored file(s) or folder(s) went with it`);
	expect(fs.existsSync(`${copy.path}.patch`)).toBe(false);
});

test("closing a copy deletes the patches in its place's folder older than 30 days, and nothing else there", async () => {
	const w = await world();
	const copy = await w.copy();
	const dir = path.dirname(copy.path);
	const old = new Date(w.ctx.now() - 31 * 86_400_000);
	for (const name of ["old.patch", "old.txt", "young.patch"]) fs.writeFileSync(path.join(dir, name), "x");
	for (const name of ["old.patch", "old.txt"]) fs.utimesSync(path.join(dir, name), old, old);

	const { line: said } = await removeCopy(w.ctx, w.repo, copy);

	expect(fs.readdirSync(dir).sort()).toEqual(["old.txt", "young.patch"]);
	expect(said).toEndWith("; 1 patch file(s) older than 30 days were deleted");
});


test("closing a copy with an edit and a new file saves both in a patch that applies to the commit it was cut from", async () => {
	const w = await world();
	const copy = await w.copy();
	fs.writeFileSync(path.join(copy.path, "a.txt"), "edited");
	fs.writeFileSync(path.join(copy.path, "new.txt"), "fresh");

	const { line: said } = await removeCopy(w.ctx, w.repo, copy);

	expect(fs.existsSync(copy.path)).toBe(false);
	expect(said).toContain(`${copy.path}.patch`);
	const fresh = path.join(w.root, "fresh");
	git(w.root, "clone", "-q", path.join(w.root, "origin.git"), fresh);
	git(fresh, "apply", `${copy.path}.patch`);
	expect([fs.readFileSync(path.join(fresh, "a.txt"), "utf8"), fs.readFileSync(path.join(fresh, "new.txt"), "utf8")]).toEqual(["edited", "fresh"]);
});

test("closing a copy whose head is on no branch makes a branch at that commit first", async () => {
	const w = await world();
	const copy = await w.copy();
	git(copy.path, "checkout", "-q", "--detach");
	const head = commit(copy.path, "c.txt", "loose");

	const { line: said } = await removeCopy(w.ctx, w.repo, copy);

	const [made] = git(w.place, "branch", "--list", `${copy.branch}-head-*`).replace("*", "").trim().split("\n");
	expect(git(w.place, "rev-parse", made)).toBe(head);
	expect(said).toContain(made);
	expect(fs.existsSync(copy.path)).toBe(false);
});

test.each<[string, (patchPath: string, root: string) => string | undefined]>([
	["a folder", patchPath => { fs.mkdirSync(patchPath); return undefined; }],
	["a regular file", patchPath => { fs.writeFileSync(patchPath, "existing"); return undefined; }],
	["a symlink", (patchPath, root) => { const target = path.join(root, "target.txt"); fs.writeFileSync(target, "keep"); fs.symlinkSync(target, patchPath); return target; }],
])("a copy stays without overwriting when %s already exists at its patch path", async (_kind, plant) => {
	const w = await world();
	const copy = await w.copy();
	fs.writeFileSync(path.join(copy.path, "new.txt"), "fresh");
	const target = plant(`${copy.path}.patch`, w.root);

	const { line: said, kept } = await removeCopy(w.ctx, w.repo, copy);

	expect(kept).toBe(true);
	expect(fs.existsSync(path.join(copy.path, "new.txt"))).toBe(true);
	expect(said).toBe(`Its working copy stays at ${copy.path}: patch file ${copy.path}.patch already exists`);
	if (target) expect(fs.readFileSync(target, "utf8")).toBe("keep");
});

test("a copy that is gone already still has the old patches of its place's folder deleted", async () => {
	const w = await world();
	const copy = await w.copy();
	fs.rmSync(copy.path, { recursive: true });
	const old = new Date(w.ctx.now() - 31 * 86_400_000);
	const stale = path.join(path.dirname(copy.path), "old.patch");
	fs.writeFileSync(stale, "x");
	fs.utimesSync(stale, old, old);

	const { line, kept } = await removeCopy(w.ctx, w.repo, copy);

	expect([fs.existsSync(stale), kept, line]).toEqual([false, false, `Its working copy ${copy.path} was gone already; its branches stay in the repository; 1 patch file(s) older than 30 days were deleted`]);
});

test("a patch restores bytes that are not UTF-8, in a text file and a binary one, exactly", async () => {
	const w = await world();
	const copy = await w.copy();
	const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
	const binary = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x00, 0x01]);
	fs.writeFileSync(path.join(copy.path, "latin.txt"), latin);
	fs.writeFileSync(path.join(copy.path, "blob.bin"), binary);

	await removeCopy(w.ctx, w.repo, copy);

	const fresh = path.join(w.root, "fresh");
	git(w.root, "clone", "-q", path.join(w.root, "origin.git"), fresh);
	git(fresh, "apply", `${copy.path}.patch`);
	expect([fs.readFileSync(path.join(fresh, "latin.txt")).equals(latin), fs.readFileSync(path.join(fresh, "blob.bin")).equals(binary)]).toEqual([true, true]);
});

test("a saved patch ignores external diff, textconv, forced colour, and diff.noprefix", async () => {
	const w = await world();
	const copy = await w.copy();
	const extDiff = path.join(w.root, "ext-diff.sh");
	fs.writeFileSync(extDiff, "#!/bin/sh\necho 'EXTERNAL-DIFF-OUTPUT'\n", { mode: 0o755 });
	const textconv = path.join(w.root, "textconv.sh");
	fs.writeFileSync(textconv, "#!/bin/sh\necho 'TEXTCONV-OUTPUT'\n", { mode: 0o755 });
	git(w.place, "config", "diff.external", extDiff);
	git(w.place, "config", "color.diff", "always");
	git(w.place, "config", "color.ui", "always");
	git(w.place, "config", "diff.noprefix", "true");
	git(w.place, "config", "diff.fake.textconv", textconv);
	fs.writeFileSync(path.join(copy.path, ".gitattributes"), "*.bin diff=fake\n");
	const binary = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x00, 0x01]);
	fs.writeFileSync(path.join(copy.path, "untracked.txt"), "hello world\n");
	fs.writeFileSync(path.join(copy.path, "data.bin"), binary);

	const { kept } = await removeCopy(w.ctx, w.repo, copy);

	expect(kept).toBe(false);
	const fresh = path.join(w.root, "fresh");
	git(w.root, "clone", "-q", path.join(w.root, "origin.git"), fresh);
	git(fresh, "apply", `${copy.path}.patch`);
	expect(fs.readFileSync(path.join(fresh, "untracked.txt"), "utf8")).toBe("hello world\n");
	expect(fs.readFileSync(path.join(fresh, "data.bin")).equals(binary)).toBe(true);
});

/** A place whose folder `alpha` has the user's own commands: create makes a git worktree beside it, clean removes it. */
async function custom(entryFolder: (w: Awaited<ReturnType<typeof world>>) => string, clean = 'git -C "$1" worktree remove --force "$1"', create = 'git worktree add -q "../cp-$AIRPORT_FLIGHT" -b "cp-$AIRPORT_STAMP" >&2 && echo "../cp-$AIRPORT_FLIGHT"') {
	const w = await world();
	fs.mkdirSync(path.join(w.home, ".airport"));
	fs.writeFileSync(path.join(w.home, ".airport", "places.yml"), Bun.YAML.stringify({ [entryFolder(w)]: { create, clean } }));
	const repo = (await repoFor(w.place, spawnRun, w.home))!;
	return { ...w, repo, copy: () => makeCopy(w.ctx, repo, "f1") };
}

test("a place with an entry makes its copy with the create command, in the folder the command prints last", async () => {
	const w = await custom(x => x.place);

	const copy = await w.copy();

	expect(w.repo.key).toBe(`place:${w.place}`);
	expect(copy).toEqual({ path: path.join(w.root, "cp-f1"), branch: "", base: "", custom: "20261208-144223" });
	expect(git(copy.path, "rev-parse", "--is-inside-work-tree")).toBe("true");
});

test.each([
	["exits non-zero", "echo no >&2; exit 3", /failed \(exit 3\): no$/],
	["prints no folder", "true", /printed no folder$/],
	["prints a path that is no folder", "echo /nowhere/at/all", /printed \/nowhere\/at\/all, which is not a folder$/],
])("a create command that %s fails the make", async (_case, create, message) => {
	const w = await custom(x => x.place, undefined, create);

	await expect(w.copy()).rejects.toThrow(message);
});

test("closing a custom copy saves the patch first and then runs the clean command with the folder as its argument and in AIRPORT_COPY", async () => {
	const seen = path.join(os.tmpdir(), `airport-seen-${process.pid}`);
	const w = await custom(x => x.place, `echo "$1 $AIRPORT_COPY" > ${seen}; git -C "$1" worktree remove --force "$1"`);
	const copy = await w.copy();
	fs.writeFileSync(path.join(copy.path, "new.txt"), "fresh");

	const { line, kept } = await removeCopy(w.ctx, w.repo, copy);

	const [patch] = fs.readdirSync(path.join(w.home, ".airport", "wt", "alpha")).filter(name => name.endsWith(".patch"));
	expect(kept).toBe(false);
	expect(fs.readFileSync(patch ? path.join(w.home, ".airport", "wt", "alpha", patch) : "", "utf8")).toContain("+fresh");
	expect(fs.readFileSync(seen, "utf8").trim()).toBe(`${copy.path} ${copy.path}`);
	expect(line).toStartWith(`Its working copy ${copy.path} was removed by its clean command; what was not committed is in `);
	fs.rmSync(seen);
});

test("a custom copy that is in no git work tree stays and its clean command is not run", async () => {
	const ran = path.join(os.tmpdir(), `airport-ran-${process.pid}`);
	const w = await custom(x => x.place, `touch ${ran}`);
	const plain = path.join(w.root, "plain");
	fs.mkdirSync(plain);

	const { line, kept } = await removeCopy(w.ctx, w.repo, { path: plain, branch: "", base: "", custom: "x" });

	expect([kept, fs.existsSync(ran), fs.existsSync(plain)]).toEqual([true, false, true]);
	expect(line).toBe(`Its working copy stays at ${plain}: it is not in a git work tree, so no patch can be saved and its clean command was not run`);
});

test("a custom copy whose clean command fails stays, and the line gives the command's first line of output", async () => {
	const w = await custom(x => x.place, "echo refused >&2; echo second >&2; exit 1");
	const copy = await w.copy();

	const { line, kept } = await removeCopy(w.ctx, w.repo, copy);

	expect([kept, fs.existsSync(copy.path)]).toEqual([true, true]);
	expect(line).toBe(`Its working copy stays at ${copy.path}: its clean command failed (exit 1): refused`);
});

test("an entry on a folder above a place applies to it", async () => {
	const w = await custom(x => x.root);

	expect((await w.copy()).path).toBe(path.join(w.root, "cp-f1"));
});

test("a places file that cannot be parsed fails with its name", async () => {
	const w = await world();
	fs.mkdirSync(path.join(w.home, ".airport"));
	fs.writeFileSync(path.join(w.home, ".airport", "places.yml"), "a: [unclosed");

	await expect(repoFor(w.place, spawnRun, w.home)).rejects.toThrow(`${w.home}/.airport/places.yml cannot be read`);
});

test("a copy a command made is left with its patch saved when its entry is gone, and git does not remove it", async () => {
	const w = await custom(x => x.place);
	const copy = await w.copy();
	fs.writeFileSync(path.join(copy.path, "new.txt"), "fresh");
	fs.rmSync(path.join(w.home, ".airport", "places.yml"));

	const { line, kept } = await removeCopy(w.ctx, w.repo, copy);

	expect([kept, fs.existsSync(copy.path)]).toEqual([true, true]);
	expect(line).toStartWith(`Its working copy stays at ${copy.path}: its place has no clean command any more; what was not committed is in `);
	expect(fs.readdirSync(path.join(w.home, ".airport", "wt", "alpha")).some(name => name.endsWith("-cp-f1.patch"))).toBe(true);
});
