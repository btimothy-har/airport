import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { folderPlaceKey, real, repoPath, spawnRun, worktreeRoot } from "../../host/run.ts";
import { FLIGHT_ID, folderKey, placeOf, reposOf, type Tower } from "../../store/store.ts";

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const temp = (): string => {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-store-")));
	tempDirs.push(dir);
	return dir;
};

const tower = (space: string, label = "alpha"): Tower => ({ version: 2, space, label, folder: `/work/${label}`, spaceFolder: `/work/${label}`, flights: [] });

describe("store", () => {
	test("a flight id is a lowercase letter then up to 23 lowercase letters, digits or hyphens", () => {
		for (const id of ["a", "a1", "checkout-flow", "a-", "a".repeat(24)]) expect(FLIGHT_ID.test(id)).toBe(true);
		for (const id of ["", "A", "1a", "-a", "a_b", "a b", "a.b", "a\n", "é", "a".repeat(25)]) expect(FLIGHT_ID.test(id)).toBe(false);
	});
});

describe("helpers", () => {
	test("spawnRun returns the exit code and both streams", async () => {
		expect(await spawnRun(["sh", "-c", "printf out; printf err >&2; exit 3"])).toEqual({ code: 3, stdout: "out", stderr: "err" });
	});

	test("spawnRun runs in the given folder with the given variables and no git prompt", async () => {
		const dir = temp();
		const result = await spawnRun(["sh", "-c", 'printf "%s %s %s" "$PWD" "$AIRPORT_T" "$GIT_TERMINAL_PROMPT"'], { cwd: dir, env: { AIRPORT_T: "x" } });
		expect(result).toEqual({ code: 0, stdout: `${dir} x 0`, stderr: "" });
	});

	test("spawnRun reports a program that cannot be started as exit 127", async () => {
		const result = await spawnRun(["/nonexistent/airport-test-program"]);
		expect(result.code).toBe(127);
		expect(result.stderr).not.toBe("");
	});

	test("spawnRun kills a program that outlives its time limit", async () => {
		const started = Date.now();
		const result = await spawnRun(["sleep", "30"], { timeoutMs: 200 });
		expect(result.code).toBe(124);
		expect(result.stderr).toContain("timed out after 200 ms");
		expect(Date.now() - started).toBeLessThan(10_000);
	}, 15_000);

	/** Waits up to `ms` for `done` to hold. These tests watch a real child process and its real kill timer, so no fake clock can stand in. */
	const within = async (ms: number, done: () => boolean): Promise<boolean> => {
		for (const end = Date.now() + ms; Date.now() < end && !done(); ) await Bun.sleep(20);
		return done();
	};

	test("spawnRun lets a program that handles SIGTERM run its handler at the limit", async () => {
		const marker = path.join(temp(), "terminated");
		const script = 'trap \'echo handled > "$MARKER"; exit 0\' TERM; while :; do sleep 0.05; done';
		const result = await spawnRun(["sh", "-c", script], { env: { MARKER: marker }, timeoutMs: 300 });
		expect(result.code).toBe(124);
		expect(result.stderr).toContain("timed out after 300 ms");
		expect(await within(1_500, () => fs.existsSync(marker))).toBe(true);
	}, 5_000);

	test("spawnRun answers at the limit and ends a program that ignores SIGTERM two seconds later", async () => {
		const pidFile = path.join(temp(), "pid");
		const script = 'trap \'\' TERM; echo $$ > "$PIDFILE"; while :; do sleep 0.05; done';
		const alive = (pid: number): boolean => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		const started = Date.now();
		const result = await spawnRun(["sh", "-c", script], { env: { PIDFILE: pidFile }, timeoutMs: 300 });
		const answered = Date.now() - started;
		const pid = Number(fs.readFileSync(pidFile, "utf8"));
		try {
			expect(result.code).toBe(124);
			expect(answered).toBeLessThan(1_500);
			expect(alive(pid)).toBe(true);
			expect(await within(3_000, () => !alive(pid))).toBe(true);
			expect(Date.now() - started).toBeGreaterThanOrEqual(2_000);
		} finally {
			if (alive(pid)) process.kill(pid, "SIGKILL");
		}
	}, 8_000);

	test("real follows a symlink and leaves a nonexistent path unchanged", () => {
		const dir = temp();
		const target = path.join(dir, "target");
		const link = path.join(dir, "link");
		fs.mkdirSync(target);
		fs.symlinkSync(target, link);
		expect(real(link)).toBe(target);
		expect(real(path.join(dir, "missing"))).toBe(path.join(dir, "missing"));
	});

	test("folderPlaceKey uses the real folder for existing paths and resolves absent paths", () => {
		const dir = temp();
		const link = path.join(dir, "link");
		fs.symlinkSync(dir, link);
		expect(folderPlaceKey(link)).toBe(dir);
		expect(folderPlaceKey(`${dir}/missing/../also-missing`)).toBe(path.join(dir, "also-missing"));
	});

	test("worktreeRoot uses the nearest .git entry, including a linked worktree's file", () => {
		const outer = temp();
		const inner = path.join(outer, "inner");
		const nested = path.join(inner, "nested");
		fs.mkdirSync(path.join(outer, ".git"));
		fs.mkdirSync(nested, { recursive: true });
		fs.writeFileSync(path.join(inner, ".git"), "gitdir: ../.git/worktrees/inner\n");
		expect(worktreeRoot(nested)).toBe(inner);
	});

	test("repoPath expands home-relative paths and resolves other paths from the given folder", () => {
		expect(repoPath("~", "/work/docs", "/home/agent")).toBe("/home/agent");
		expect(repoPath("~/source", "/work/docs", "/home/agent")).toBe("/home/agent/source");
		expect(repoPath("../source", "/work/docs", "/home/agent")).toBe("/work/source");
		expect(repoPath("/source", "/work/docs", "/home/agent")).toBe("/source");
	});

	test("a folder key prefixes the folder's real path", () => {
		expect(folderKey("/a/b")).toBe("folder:/a/b");
	});

	test("placeOf is the tower's repository, or else a folder place of its folder labelled as the tower", () => {
		const repo = { key: "/work/alpha/.git", label: "alpha", main: "/work/alpha" };
		expect(placeOf({ ...tower("sp1"), repo })).toBe(repo);
		expect(placeOf(tower("sp1", "docs"))).toEqual({ key: "folder:/work/docs", label: "docs", main: "/work/docs", folder: true });
	});

	test("reposOf lists the tower's place, each flight's repository, then the filed places, once each by key and as key and label only", () => {
		const alpha = { key: "/work/alpha/.git", label: "alpha", main: "/work/alpha" };
		const beta = { key: "/work/beta/.git", label: "beta", main: "/work/beta" };
		const flight = (id: string, repo: typeof alpha) => ({ id, title: id, charter: id, repo, terminal: "t1", launched: 0, copy: { path: "/s/wt", branch: "wt/20260101-000000", base: "refs/remotes/origin/main" } });
		const base: Tower = { ...tower("sp1"), repo: alpha, flights: [flight("a", beta), flight("b", alpha), flight("c", beta)] };
		expect(reposOf(base)).toEqual([
			{ key: alpha.key, label: "alpha" },
			{ key: beta.key, label: "beta" },
		]);
		expect(reposOf(base, [{ key: "folder:/home", label: "~" }, { key: beta.key, label: "other" }, { key: "folder:/home", label: "again" }])).toEqual([
			{ key: alpha.key, label: "alpha" },
			{ key: beta.key, label: "beta" },
			{ key: "folder:/home", label: "~" },
		]);
		expect(reposOf(tower("sp1", "docs"), [{ key: "folder:/work/docs", label: "docs" }, { key: "folder:/x", label: "x" }])).toEqual([
			{ key: "folder:/work/docs", label: "docs" },
			{ key: "folder:/x", label: "x" },
		]);
	});
});
