import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { statusText } from "../../../core/format/text.ts";
import { type Context, repoFor, spawnRun } from "../../../core/host/run.ts";
import { gitSandbox } from "../../../testing/world.ts";
import { makeCopy, removeCopy } from "../../flights/copies.ts";
import type { PlaceSettings } from "../../store.ts";

gitSandbox();

const temps: string[] = [];
afterAll(() => {
	for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	const proc = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd });
	if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
	return proc.stdout.toString().trim();
}

function gitExit(cwd: string, ...args: string[]): number {
	return Bun.spawnSync(["git", ...args], { cwd }).exitCode;
}

async function scratchRepo(sparse: boolean) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-partial-")));
	temps.push(root);
	const [home, origin, seed, mainDir, wtRoot] = ["home", "origin.git", "seed", "repo", "wt-root"].map(n => path.join(root, n));
	fs.mkdirSync(home);
	fs.mkdirSync(wtRoot);
	git(root, "init", "-q", "--bare", "-b", "main", origin);
	git(root, "clone", "-q", origin, seed);
	for (const rel of ["areas/team-a", "areas/team-b", "tools/meta"]) fs.mkdirSync(path.join(seed, rel), { recursive: true });
	fs.writeFileSync(path.join(seed, "README.md"), "root\n");
	fs.writeFileSync(path.join(seed, "areas/team-a/a.txt"), "a\n");
	fs.writeFileSync(path.join(seed, "areas/team-b/b.txt"), "b\n");
	fs.writeFileSync(path.join(seed, "tools/meta/cfg.yml"), "ok: true\n");
	git(seed, "add", "-A");
	git(seed, "commit", "-q", "-m", "initial");
	git(seed, "push", "-q", "origin", "main");
	const tip = git(seed, "rev-parse", "HEAD");

	if (sparse) {
		git(root, "clone", "-q", "--no-checkout", origin, mainDir);
		git(mainDir, "sparse-checkout", "init", "--cone");
		git(mainDir, "sparse-checkout", "set", "areas/team-a", "areas/team-b", "tools/meta");
		git(mainDir, "checkout", "-q", "main");
	} else {
		git(root, "clone", "-q", origin, mainDir);
	}
	const ctx: Context = {
		run: spawnRun,
		home: path.join(root, "state"),
		install: "",
		userHome: home,
		shell: "/bin/sh",
		env: {},
		now: () => new Date(2026, 11, 19, 12, 0, 0).getTime(),
		sleep: async () => {},
		random: () => 0,
	};
	const repo = (await repoFor(mainDir, spawnRun, home, { ignorePlacesFile: true }))!;
	return { root, home, mainDir, wtRoot, tip, ctx, repo };
}

describe("server-mode full and partial working copies", () => {
	test("ordinary full copy with no place settings uses the existing worktree-add path unchanged (R3) and local close runs no fsmonitor stop (R4)", async () => {
		const s = await scratchRepo(false);
		const gitCalls: string[][] = [];
		const tracedCtx: Context = {
			...s.ctx,
			run: (cmd, opts) => {
				if (cmd[0] === "git") gitCalls.push(cmd);
				return spawnRun(cmd, opts);
			},
		};
		const copy = await makeCopy(tracedCtx, s.repo, "heron-9", { towerDir: s.mainDir, place: null });
		expect(copy.kind).toBe("full");
		expect(gitCalls.some(c => c.includes("worktree") && c.includes("add") && c.includes("-b") && !c.includes("--detach"))).toBe(true);

		// Local-mode close (no copy.kind) must not run fsmonitor--daemon stop.
		gitCalls.length = 0;
		const removed = await removeCopy(tracedCtx, s.repo, { path: copy.path, branch: copy.branch, base: copy.base });
		expect(removed.kept).toBe(false);
		expect(gitCalls.some(c => c.includes("fsmonitor--daemon"))).toBe(false);
	});

	test("full copy with place settings creates branch last without running hooks (R1) and resolves symlinked worktree_folder (R6)", async () => {
		const s = await scratchRepo(false);
		const linkDir = path.join(s.root, "wt-link");
		fs.symlinkSync(s.wtRoot, linkDir);
		// Install a failing post-checkout hook during setup_command; hook-free branch creation must still succeed, and branch must not exist during setup.
		const setupCmd = [
			'git show-ref --verify --quiet "refs/heads/$AIRPORT_BRANCH" && touch .branch-early',
			'mkdir -p .hooks && printf "#!/bin/sh\\nexit 1\\n" > .hooks/post-checkout && chmod +x .hooks/post-checkout',
			'git config --worktree core.hooksPath "$PWD/.hooks" || git config core.hooksPath "$PWD/.hooks"',
			'echo "$AIRPORT_FLIGHT:$AIRPORT_COPY" > .setup-ran',
		].join("; ");
		const place: PlaceSettings = {
			folder: s.mainDir,
			worktree_folder: linkDir,
			extra_paths: [],
			setup_command: setupCmd,
			updated_at: 1,
		};
		const copy = await makeCopy(s.ctx, s.repo, "heron-10", { towerDir: s.mainDir, place });
		expect(copy.kind).toBe("full");
		expect(copy.subfolder).toBeUndefined();
		expect(path.dirname(copy.path)).toBe(fs.realpathSync(s.wtRoot));
		expect(fs.existsSync(path.join(copy.path, ".branch-early"))).toBe(false);
		expect(git(copy.path, "symbolic-ref", "--short", "HEAD")).toBe(copy.branch);
		expect(git(copy.path, "rev-parse", "HEAD")).toBe(s.tip);
		expect(gitExit(copy.path, "config", "--get", `branch.${copy.branch}.remote`)).not.toBe(0);
		expect(gitExit(copy.path, "config", "--get", `branch.${copy.branch}.merge`)).not.toBe(0);
		expect(fs.readFileSync(path.join(copy.path, ".setup-ran"), "utf8").trim()).toBe(`heron-10:${copy.path}`);
		expect(fs.existsSync(path.join(copy.path, "areas/team-b/b.txt"))).toBe(true);
	});

	test("partial copy limits cone checkout, passes all six env vars, and closes cleanly with untracked files outside sparse paths (R2)", async () => {
		const s = await scratchRepo(true);
		const teamA = path.join(s.mainDir, "areas/team-a");
		const place: PlaceSettings = {
			folder: s.mainDir,
			worktree_folder: s.wtRoot,
			extra_paths: ["tools/meta"],
			setup_command: 'printf "%s|%s|%s|%s|%s" "$PWD" "$AIRPORT_WORK_DIR" "$AIRPORT_SUBFOLDER" "$AIRPORT_BRANCH" "$AIRPORT_PLACE" > .setup-env',
			updated_at: 1,
		};
		const copy = await makeCopy(s.ctx, s.repo, "heron-11", { towerDir: teamA, place });

		expect(copy.kind).toBe("partial");
		expect(copy.subfolder).toBe("areas/team-a");
		expect(path.dirname(copy.path)).toBe(fs.realpathSync(s.wtRoot));
		expect(git(copy.path, "symbolic-ref", "--short", "HEAD")).toBe(copy.branch);
		expect(git(copy.path, "rev-parse", "HEAD")).toBe(s.tip);
		expect(gitExit(copy.path, "config", "--get", `branch.${copy.branch}.remote`)).not.toBe(0);
		expect(fs.existsSync(path.join(copy.path, "areas/team-a/a.txt"))).toBe(true);
		expect(fs.existsSync(path.join(copy.path, "tools/meta/cfg.yml"))).toBe(true);
		expect(fs.existsSync(path.join(copy.path, "areas/team-b"))).toBe(false);
		expect(git(s.mainDir, "sparse-checkout", "list").split("\n").sort()).toEqual(["areas/team-a", "areas/team-b", "tools/meta"]);
		expect(fs.readFileSync(path.join(copy.path, ".setup-env"), "utf8")).toBe(
			`${copy.path}|${path.join(copy.path, "areas/team-a")}|areas/team-a|${copy.branch}|${teamA}`,
		);

		// Untracked file outside the sparse cone must still stage via `git add --sparse -A` and save into ~/.airport/wt/<place>/.
		fs.mkdirSync(path.join(copy.path, "areas/team-b"), { recursive: true });
		fs.writeFileSync(path.join(copy.path, "areas/team-b/outside.txt"), "outside-cone\n");
		const removed = await removeCopy(s.ctx, s.repo, copy);
		expect(removed.kept).toBe(false);
		const expectedPatch = path.join(s.home, ".airport", "wt", "repo", `${path.basename(copy.path)}.patch`);
		expect(fs.existsSync(expectedPatch)).toBe(true);
		expect(fs.readFileSync(expectedPatch, "utf8")).toContain("areas/team-b/outside.txt");
		expect(fs.readdirSync(s.wtRoot)).toEqual([]);
		expect(git(s.mainDir, "branch", "--list", copy.branch)).toContain(copy.branch);
	});

	test("refuses older sparse checkout without extensions.worktreeConfig without modifying shared git config (R9) and rejects unusable worktree_folder (R6)", async () => {
		const s = await scratchRepo(false);
		git(s.mainDir, "config", "core.sparseCheckout", "true");
		fs.writeFileSync(path.join(s.mainDir, ".git/info/sparse-checkout"), "/*\n!/*/\n/areas/team-a/\n");
		const before = fs.readFileSync(path.join(s.mainDir, ".git/config"), "utf8");
		await expect(makeCopy(s.ctx, s.repo, "f-legacy", { towerDir: path.join(s.mainDir, "areas/team-a"), place: null })).rejects.toThrow("extensions.worktreeConfig");
		expect(fs.readFileSync(path.join(s.mainDir, ".git/config"), "utf8")).toBe(before);

		const sFull = await scratchRepo(false);
		const notADir = path.join(sFull.root, "file-not-dir");
		fs.writeFileSync(notADir, "nope");
		const badPlace: PlaceSettings = { folder: sFull.mainDir, worktree_folder: notADir, extra_paths: [], setup_command: null, updated_at: 1 };
		await expect(makeCopy(sFull.ctx, sFull.repo, "f-bad-wt", { towerDir: sFull.mainDir, place: badPlace })).rejects.toThrow("cannot use worktree_folder");
	});

	test.each([
		[
			"worktree add failure (user hint when unset, does not run fsmonitor stop)",
			async (s: Awaited<ReturnType<typeof scratchRepo>>, gitCalls: string[][]) => {
				const teamA = path.join(s.mainDir, "areas/team-a");
				const failingCtx: Context = {
					...s.ctx,
					run: (cmd, opts) => {
						if (cmd[0] === "git") gitCalls.push(cmd);
						return cmd[0] === "git" && cmd.includes("worktree") && cmd.includes("add")
							? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: worktree path refused\n" })
							: spawnRun(cmd, opts);
					},
				};
				await expect(makeCopy(failingCtx, s.repo, "f1", { towerDir: teamA, place: null })).rejects.toThrow(`ask the user to run \`airport place set "${teamA}" --worktree-folder <dir>\``);
				expect(gitCalls.some(c => c.includes("fsmonitor--daemon"))).toBe(false);
			},
		],
		[
			"sparse-checkout set failure",
			async (s: Awaited<ReturnType<typeof scratchRepo>>, gitCalls: string[][]) => {
				const failingCtx: Context = {
					...s.ctx,
					run: (cmd, opts) => {
						if (cmd[0] === "git") gitCalls.push(cmd);
						return cmd[0] === "git" && cmd.includes("sparse-checkout")
							? Promise.resolve({ code: 1, stdout: "", stderr: "fatal: sparse failed\n" })
							: spawnRun(cmd, opts);
					},
				};
				const place: PlaceSettings = { folder: s.mainDir, worktree_folder: s.wtRoot, extra_paths: [], setup_command: null, updated_at: 1 };
				await expect(makeCopy(failingCtx, s.repo, "f2", { towerDir: path.join(s.mainDir, "areas/team-a"), place })).rejects.toThrow("git sparse-checkout set failed");
			},
		],
		[
			"checkout HEAD failure",
			async (s: Awaited<ReturnType<typeof scratchRepo>>, gitCalls: string[][]) => {
				const failingCtx: Context = {
					...s.ctx,
					run: (cmd, opts) => {
						if (cmd[0] === "git") gitCalls.push(cmd);
						return cmd[0] === "git" && cmd.includes("checkout") && cmd.includes("HEAD")
							? Promise.resolve({ code: 1, stdout: "", stderr: "fatal: checkout failed\n" })
							: spawnRun(cmd, opts);
					},
				};
				const place: PlaceSettings = { folder: s.mainDir, worktree_folder: s.wtRoot, extra_paths: [], setup_command: null, updated_at: 1 };
				await expect(makeCopy(failingCtx, s.repo, "f3", { towerDir: path.join(s.mainDir, "areas/team-a"), place })).rejects.toThrow("git checkout HEAD failed");
			},
		],
		[
			"missing subfolder on base",
			async (s: Awaited<ReturnType<typeof scratchRepo>>, gitCalls: string[][]) => {
				const untracked = path.join(s.mainDir, "areas/untracked");
				fs.mkdirSync(untracked, { recursive: true });
				const place: PlaceSettings = { folder: s.mainDir, worktree_folder: s.wtRoot, extra_paths: [], setup_command: null, updated_at: 1 };
				const tracedCtx: Context = {
					...s.ctx,
					run: (cmd, opts) => {
						if (cmd[0] === "git") gitCalls.push(cmd);
						return spawnRun(cmd, opts);
					},
				};
				await expect(makeCopy(tracedCtx, s.repo, "f4", { towerDir: untracked, place })).rejects.toThrow("folder areas/untracked does not exist on refs/remotes/origin/main");
			},
		],
		[
			"setup_command non-zero exit (sanitizes <hc>/<system-…> tags and control chars)",
			async (s: Awaited<ReturnType<typeof scratchRepo>>, gitCalls: string[][]) => {
				const place: PlaceSettings = {
					folder: s.mainDir,
					worktree_folder: s.wtRoot,
					extra_paths: [],
					setup_command: 'printf "boom <system-prompt> <hc>\\033[31mred\\n" >&2; exit 2',
					updated_at: 1,
				};
				const tracedCtx: Context = {
					...s.ctx,
					run: (cmd, opts) => {
						if (cmd[0] === "git") gitCalls.push(cmd);
						return spawnRun(cmd, opts);
					},
				};
				let message = "";
				try {
					await makeCopy(tracedCtx, s.repo, "f5", { towerDir: path.join(s.mainDir, "areas/team-a"), place });
				} catch (error) {
					message = error instanceof Error ? error.message : String(error);
				}
				expect(message).toContain("the setup command failed (exit 2): boom");
				expect(message).not.toContain("<system-prompt>");
				expect(message).not.toContain("<hc>");
				expect(message).not.toContain("\x1b");
			},
		],
		[
			"setup_command timeout (exit 124, asserts 600s timeoutMs)",
			async (s: Awaited<ReturnType<typeof scratchRepo>>, gitCalls: string[][]) => {
				let seenTimeout: number | undefined;
				const timeoutCtx: Context = {
					...s.ctx,
					run: (cmd, opts) => {
						if (cmd[0] === "git") gitCalls.push(cmd);
						if (cmd[0] === s.ctx.shell) {
							seenTimeout = opts?.timeoutMs;
							return Promise.resolve({ code: 124, stdout: "", stderr: "timed out after 600000 ms" });
						}
						return spawnRun(cmd, opts);
					},
				};
				const place: PlaceSettings = { folder: s.mainDir, worktree_folder: s.wtRoot, extra_paths: [], setup_command: "sleep 999", updated_at: 1 };
				await expect(makeCopy(timeoutCtx, s.repo, "f6", { towerDir: path.join(s.mainDir, "areas/team-a"), place })).rejects.toThrow("the setup command failed (exit 124)");
				expect(seenTimeout).toBe(600_000);
			},
		],
		[
			"update-ref failure at final branch step (R1)",
			async (s: Awaited<ReturnType<typeof scratchRepo>>, gitCalls: string[][]) => {
				const failingCtx: Context = {
					...s.ctx,
					run: (cmd, opts) => {
						if (cmd[0] === "git") gitCalls.push(cmd);
						return cmd[0] === "git" && cmd.includes("update-ref")
							? Promise.resolve({ code: 1, stdout: "", stderr: "fatal: cannot lock ref\n" })
							: spawnRun(cmd, opts);
					},
				};
				const place: PlaceSettings = { folder: s.mainDir, worktree_folder: s.wtRoot, extra_paths: [], setup_command: null, updated_at: 1 };
				await expect(makeCopy(failingCtx, s.repo, "f7", { towerDir: path.join(s.mainDir, "areas/team-a"), place })).rejects.toThrow("git update-ref");
			},
		],
	])("failure at %s leaves no folder, no worktree registration, and no branch (without ever deleting a branch)", async (_label, runCase) => {
		const s = await scratchRepo(true);
		const gitCalls: string[][] = [];
		await runCase(s, gitCalls);
		expect(gitCalls.some(c => c.includes("branch") && (c.includes("-D") || c.includes("-d") || c.includes("--delete")))).toBe(false);
		expect(fs.readdirSync(s.wtRoot)).toEqual([]);
		const defaultWtDir = path.join(s.home, ".airport", "wt", "repo");
		expect(fs.existsSync(defaultWtDir) ? fs.readdirSync(defaultWtDir) : []).toEqual([]);
		expect(git(s.mainDir, "worktree", "list", "--porcelain").split("\n").filter(l => l.startsWith("worktree "))).toHaveLength(1);
		expect(git(s.mainDir, "branch", "--list", "wt/*")).toBe("");
	});

	test("rollback keeps original error and appends what clean-up left behind when clean-up fails (R5)", async () => {
		const s = await scratchRepo(true);
		const failingCtx: Context = {
			...s.ctx,
			run: (cmd, opts) => {
				if (cmd[0] === "git" && cmd.includes("sparse-checkout")) return Promise.resolve({ code: 1, stdout: "", stderr: "fatal: sparse boom\n" });
				if (cmd[0] === "git" && cmd.includes("worktree") && cmd.includes("remove")) return Promise.resolve({ code: 1, stdout: "", stderr: "fatal: locked\n" });
				return spawnRun(cmd, opts);
			},
		};
		const place: PlaceSettings = { folder: s.mainDir, worktree_folder: s.wtRoot, extra_paths: [], setup_command: null, updated_at: 1 };
		await expect(makeCopy(failingCtx, s.repo, "f-r5", { towerDir: path.join(s.mainDir, "areas/team-a"), place })).rejects.toThrow(
			"git sparse-checkout set failed: fatal: sparse boom (clean-up left worktree registration)",
		);
	});
	test("server mode refuses sparse root without extra_paths, fails closed on unreadable sparseCheckout, and formats statusText", async () => {
		const s = await scratchRepo(true);
		// Sparse checkout at repo root with no extra_paths is refused before creating any copy.
		await expect(makeCopy(s.ctx, s.repo, "f7", { towerDir: s.mainDir, place: null })).rejects.toThrow("open the tower in a subfolder, or set --extra-path");

		// Git error reading core.sparseCheckout fails closed.
		const brokenCtx: Context = {
			...s.ctx,
			run: (cmd, opts) =>
				cmd[0] === "git" && cmd.includes("core.sparseCheckout")
					? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: bad config\n" })
					: spawnRun(cmd, opts),
		};
		await expect(makeCopy(brokenCtx, s.repo, "f8", { towerDir: path.join(s.mainDir, "areas/team-a"), place: null })).rejects.toThrow("git cannot read core.sparseCheckout");

		// statusText shows (partial), subfolder, and place summary without leaking setup_command text.
		const rendered = statusText({
			label: "team-a",
			version: "dev",
			place: { folder: s.mainDir, worktree_folder: s.wtRoot, extra_paths: ["tools/meta"], setup_command: "secret-cmd" },
			flights: [
				{
					flight: {
						id: "heron-10",
						title: "Work",
						charter: "c",
						repo: s.repo,
						terminal: "t1",
						launched: 1,
						copy: { kind: "partial", path: path.join(s.wtRoot, "s1"), branch: "wt/s1", base: "refs/remotes/origin/main", subfolder: "areas/team-a" },
					},
					session: "live",
					activity: "idle",
					holds: [],
					given: [],
				},
			],
			queues: [],
			unreadable: false,
		});
		expect(rendered).toContain(`Place settings from ${s.mainDir}: worktree folder ${s.wtRoot}, extra paths tools/meta, setup command set`);
		expect(rendered).not.toContain("secret-cmd");
		expect(rendered).toContain(`working copy ${path.join(s.wtRoot, "s1")} (partial), branch wt/s1, subfolder areas/team-a`);
	});
});
