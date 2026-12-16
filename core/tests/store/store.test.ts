import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import nodeFs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Context, type Run, appJson, hcJson, liveTerminals, repoFor, spaceOf, spawnRun } from "../../host/run.ts";
import {
	type Repo,
	type Tower,
	AirportError,
	BIRDS,
	FLIGHT_ID,
	PRODUCT_WORDS,
	pickCallsign,
	airportHome,
	folderKey,
	load,
	paths,
	placeOf,
	reposOf,
	stores,
	tryLock,
	update,
} from "../../store/store.ts";

const ENV_KEYS = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
const tempDirs: string[] = [];

beforeAll(() => {
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	process.env.GIT_CONFIG_GLOBAL = "/dev/null";
	process.env.GIT_CONFIG_NOSYSTEM = "1";
});

afterAll(() => {
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const temp = (): string => {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-store-")));
	tempDirs.push(dir);
	return dir;
};

const git = (cwd: string, ...args: string[]): void => {
	const proc = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd });
	if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
};

const tower = (space: string, label = "alpha"): Tower => ({ version: 2, space, label, folder: `/work/${label}`, spaceFolder: `/work/${label}`, flights: [] });

/** Sets a path's mtime to `ms` milliseconds ago. */
const age = (target: string, ms: number): void => {
	const then = new Date(Date.now() - ms);
	fs.utimesSync(target, then, then);
};

type Reply = { code?: number; stdout?: string; stderr?: string };
const scripted = (reply: (cmd: string[]) => Reply): { run: Run; calls: string[][] } => {
	const calls: string[][] = [];
	const run: Run = async cmd => {
		calls.push(cmd);
		const answer = reply(cmd);
		return { code: answer.code ?? 0, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
	};
	return { run, calls };
};

const context = (run: Run, env: NodeJS.ProcessEnv): Context => ({ run, home: "/unused", install: "/unused", userHome: "/unused", shell: "/bin/zsh", env, now: () => 0, sleep: async () => {}, random: () => 0 });

const caught = async (work: () => Promise<unknown>): Promise<AirportError> => {
	try {
		await work();
	} catch (error) {
		if (error instanceof AirportError) return error;
		throw error;
	}
	throw new Error("expected an AirportError");
};

describe("callsigns", () => {
	const none = new Set<string>();

	test("the birds are about forty distinct short lower-case words, none of them a word of the product or a name taken by a tool or a machine, and every callsign fits the flight id's rule", () => {
		expect(BIRDS.length).toBeGreaterThanOrEqual(40);
		expect(BIRDS.length).toBeLessThanOrEqual(50);
		expect(new Set(BIRDS).size).toBe(BIRDS.length);
		expect(new Set(BIRDS.map(bird => bird.slice(0, 3))).size).toBe(BIRDS.length);
		for (const bird of BIRDS) {
			expect(bird).toMatch(/^[a-z]{3,9}$/);
			for (const number of [10, 99]) expect(`${bird}-${number}`).toMatch(FLIGHT_ID);
		}
		expect(PRODUCT_WORDS).toEqual(["tower", "airport", "flight", "controller", "ticket"]);
		for (const word of ["swift", "crane", "kite", "robin", ...PRODUCT_WORDS]) expect(BIRDS).not.toContain(word);
	});

	test("a callsign is a bird and a two-digit number from 10 to 99, picked by the random source over every free pair", () => {
		expect(pickCallsign(none, none, () => 0)).toBe(`${BIRDS[0]}-10`);
		expect(pickCallsign(none, none, () => 0.999_999)).toBe(`${BIRDS.at(-1)}-99`);
		// The pairs run bird by bird, numbers 10 to 99 within each.
		expect(pickCallsign(none, none, () => 90.5 / (BIRDS.length * 90))).toBe(`${BIRDS[1]}-10`);
		expect(pickCallsign(none, none, () => 89.5 / (BIRDS.length * 90))).toBe(`${BIRDS[0]}-99`);
	});

	test("a taken callsign is never picked, whatever the random source says", () => {
		expect(pickCallsign(new Set([`${BIRDS[0]}-10`]), none, () => 0)).toBe(`${BIRDS[0]}-11`);
		const allButOne = new Set(BIRDS.flatMap(bird => Array.from({ length: 90 }, (_, index) => `${bird}-${index + 10}`)));
		allButOne.delete(`${BIRDS[7]}-42`);
		for (const random of [0, 0.5, 0.999_999]) expect(pickCallsign(allButOne, none, () => random)).toBe(`${BIRDS[7]}-42`);
	});

	test("a bird that no flight of the tower carries is preferred while one is left with a free number, and any bird otherwise", () => {
		expect(pickCallsign(none, new Set([BIRDS[0]]), () => 0)).toBe(`${BIRDS[1]}-10`);
		expect(pickCallsign(none, new Set(BIRDS.slice(0, -1)), () => 0)).toBe(`${BIRDS.at(-1)}-10`);
		expect(pickCallsign(none, new Set(BIRDS), () => 0)).toBe(`${BIRDS[0]}-10`);
		// The one bird left new to the tower has no free number: any bird is taken then.
		const lastBird = new Set(Array.from({ length: 90 }, (_, index) => `${BIRDS.at(-1)}-${index + 10}`));
		expect(pickCallsign(lastBird, new Set(BIRDS.slice(0, -1)), () => 0)).toBe(`${BIRDS[0]}-10`);
	});

	test("no callsign is picked when every pair is taken", () => {
		const all = new Set(BIRDS.flatMap(bird => Array.from({ length: 90 }, (_, index) => `${bird}-${index + 10}`)));
		expect(pickCallsign(all, none, () => 0)).toBeUndefined();
	});
});

describe("store", () => {
	test("airportHome prefers AIRPORT_HOME, then XDG_STATE_HOME, then HOME", () => {
		expect(airportHome({ AIRPORT_HOME: "/c", XDG_STATE_HOME: "/x", HOME: "/h" })).toBe("/c");
		expect(airportHome({ XDG_STATE_HOME: "/x", HOME: "/h" })).toBe("/x/airport");
		expect(airportHome({ HOME: "/h" })).toBe("/h/.local/state/airport");
	});

	test("paths lays out one folder per workspace and refuses an id that is not local", () => {
		expect(paths("/c", "sp1")).toEqual({
			dir: "/c/spaces/sp1",
			store: "/c/spaces/sp1/store.json",
			ompSessions: "/c/spaces/sp1/sessions",
			role: "/c/spaces/sp1/controller.md",
			flightRole: expect.any(Function),
		});
		expect(paths("/c", "sp1").flightRole("a")).toBe("/c/spaces/sp1/flight-a.md");
		expect(() => paths("/c", "remote/sp1")).toThrow(new AirportError("not a local workspace id: remote/sp1"));
		expect(() => paths("/c", "")).toThrow("not a local workspace id: ");
		expect(() => paths("/c", "..")).toThrow("not a local workspace id: ..");
	});

	test("load returns undefined without a store and throws for an unreadable one", () => {
		const p = paths(temp(), "sp1");
		expect(load(p)).toBeUndefined();
		fs.mkdirSync(p.dir, { recursive: true });
		fs.writeFileSync(p.store, "{");
		expect(() => load(p)).toThrow(new AirportError(`tower store is unreadable: ${p.store}`));
		fs.writeFileSync(p.store, JSON.stringify({ ...tower("sp1"), version: 3 }));
		expect(() => load(p)).toThrow(`tower store is unreadable: ${p.store}`);
	});

	test("load returns a version 2 store as read, a key the airport does not know included", () => {
		const p = paths(temp(), "sp1");
		const repo = { key: "/r/.git", label: "r", main: "/r" };
		const stored: Tower = {
			...tower("sp1"),
			repo,
			controller: { terminal: "t1", tab: "tb1", since: 5, launched: 6 },
			flights: [{ id: "a", title: "Checkout flow", charter: "build it", repo, terminal: "t7", launched: 9, copy: { path: "/s/wt", branch: "wt/20260101-000000", base: "refs/remotes/origin/main" } }],
		};
		fs.mkdirSync(p.dir, { recursive: true });
		const read = { ...stored, notices: [], later: { kept: true } };
		fs.writeFileSync(p.store, JSON.stringify(read));
		expect(load(p)).toEqual(read);
	});

	test("load returns a version 2 store as read whatever else it lacks or holds: only its version and its list of flights make it one", () => {
		const p = paths(temp(), "sp1");
		const read = { version: 2, flights: [7, "x", null] };
		fs.mkdirSync(p.dir, { recursive: true });
		fs.writeFileSync(p.store, JSON.stringify(read));
		expect<unknown>(load(p)).toEqual(read);
	});

	test("an update that changes a version 2 store keeps a key the airport does not know", () => {
		const p = paths(temp(), "sp1");
		const read = { ...tower("sp1"), notices: [], later: { kept: true } };
		fs.mkdirSync(p.dir, { recursive: true });
		fs.writeFileSync(p.store, JSON.stringify(read));
		update(p, current => ({ ...current!, label: "beta" }));
		expect(JSON.parse(fs.readFileSync(p.store, "utf8"))).toEqual({ ...read, label: "beta" });
	});

	test("load takes only the number 2 as a version", () => {
		const p = paths(temp(), "sp1");
		fs.mkdirSync(p.dir, { recursive: true });
		for (const version of ["2", "1", true, [2], [1]]) {
			fs.writeFileSync(p.store, JSON.stringify({ ...tower("sp1"), version }));
			expect(() => load(p)).toThrow(new AirportError(`tower store is unreadable: ${p.store}`));
		}
	});

	test("load calls any other content that is not a version 2 store unreadable", () => {
		const p = paths(temp(), "sp1");
		fs.mkdirSync(p.dir, { recursive: true });
		const unreadable = [
			JSON.stringify({ ...tower("sp1"), version: 3 }),
			JSON.stringify({ ...tower("sp1"), version: 0 }),
			JSON.stringify({ space: "sp1", label: "alpha", folder: "/work/alpha", flights: [] }),
			JSON.stringify({ ...tower("sp1"), version: 1, flights: undefined }),
			JSON.stringify({ ...tower("sp1"), flights: undefined }),
			"null",
			"[]",
			"not json",
			"",
		];
		for (const text of unreadable) {
			fs.writeFileSync(p.store, text);
			expect(() => load(p)).toThrow(new AirportError(`tower store is unreadable: ${p.store}`));
		}
	});

	test("a flight id is a lowercase letter then up to 23 lowercase letters, digits or hyphens", () => {
		for (const id of ["a", "a1", "checkout-flow", "a-", "a".repeat(24)]) expect(FLIGHT_ID.test(id)).toBe(true);
		for (const id of ["", "A", "1a", "-a", "a_b", "a b", "a.b", "a\n", "é", "a".repeat(25)]) expect(FLIGHT_ID.test(id)).toBe(false);
	});

	test("update creates the store, private to the user, and leaves no lock or temp file", () => {
		const p = paths(temp(), "sp1");
		const seen: (Tower | undefined)[] = [];
		const result = update(p, current => {
			seen.push(current);
			return tower("sp1");
		});
		expect(seen).toEqual([undefined]);
		expect(result).toEqual(tower("sp1"));
		expect(load(p)).toEqual(tower("sp1"));
		expect(fs.statSync(p.store).mode & 0o777).toBe(0o600);
		expect(fs.statSync(p.dir).mode & 0o777).toBe(0o700);
		expect(fs.readdirSync(p.dir)).toEqual(["store.json"]);
	});

	test("update passes the stored value to change and writes a changed result", () => {
		const p = paths(temp(), "sp1");
		update(p, () => tower("sp1"));
		const result = update(p, current => ({ ...current!, label: "beta" }));
		expect(result.label).toBe("beta");
		expect(load(p)?.label).toBe("beta");
	});

	test("update with an unchanged result leaves the store file's mtime as it was", () => {
		const p = paths(temp(), "sp1");
		update(p, () => tower("sp1"));
		age(p.store, 60_000);
		const before = fs.statSync(p.store).mtimeMs;
		update(p, current => structuredClone(current!));
		expect(fs.statSync(p.store).mtimeMs).toBe(before);
	});

	test("update gives up on a fresh lock and takes over one that is ten seconds old", () => {
		const p = paths(temp(), "sp1");
		update(p, () => tower("sp1"));
		const lock = path.join(p.dir, "lock");
		fs.mkdirSync(lock);
		const started = Date.now();
		expect(() => update(p, current => ({ ...current!, label: "beta" }))).toThrow(new AirportError(`tower store is busy: ${p.store}`));
		expect(Date.now() - started).toBeGreaterThanOrEqual(4_000);
		expect(load(p)?.label).toBe("alpha");
		age(lock, 11_000);
		expect(update(p, current => ({ ...current!, label: "beta" })).label).toBe("beta");
		expect(fs.existsSync(lock)).toBe(false);
	}, 20_000);

	test("a change that throws leaves the store and the lock as they were", () => {
		const p = paths(temp(), "sp1");
		update(p, () => tower("sp1"));
		const before = fs.readFileSync(p.store, "utf8");
		expect(() =>
			update(p, () => {
				throw new Error("no");
			}),
		).toThrow("no");
		expect(fs.readFileSync(p.store, "utf8")).toBe(before);
		expect(update(p, current => ({ ...current!, label: "beta" })).label).toBe("beta");
	});

	test("update never overwrites an unreadable store", () => {
		const p = paths(temp(), "sp1");
		fs.mkdirSync(p.dir, { recursive: true });
		fs.writeFileSync(p.store, "{");
		expect(() => update(p, () => tower("sp1"))).toThrow(`tower store is unreadable: ${p.store}`);
		expect(fs.readFileSync(p.store, "utf8")).toBe("{");
		expect(fs.existsSync(path.join(p.dir, "lock"))).toBe(false);
	});

	test("load refuses a store whose flights are missing or not an array or whose version is 1, and update leaves it as it was", () => {
		const home = temp();
		const broken = [
			{ ...tower("sp1"), flights: undefined },
			{ ...tower("sp1"), flights: {} },
			{ ...tower("sp1"), flights: "none" },
			{ ...tower("sp1"), version: 1, flights: [{ id: "a", state: "planned" }], notices: [] },
		];
		for (const value of broken) {
			const p = paths(home, "sp1");
			fs.mkdirSync(p.dir, { recursive: true });
			fs.writeFileSync(p.store, JSON.stringify(value));
			const before = fs.readFileSync(p.store, "utf8");
			const message = `tower store is unreadable: ${p.store}`;
			expect(() => load(p)).toThrow(new AirportError(message));
			expect(stores(home)).toEqual([{ paths: { ...p, flightRole: expect.any(Function) }, error: message }]);
			expect(() => update(p, () => tower("sp1"))).toThrow(message);
			expect(fs.readFileSync(p.store, "utf8")).toBe(before);
			expect(fs.existsSync(path.join(p.dir, "lock"))).toBe(false);
		}
	});

	test("tryLock takes a free or stale lock and refuses a fresh one", () => {
		const dir = path.join(temp(), "x.lock");
		const release = tryLock(dir, 10_000);
		expect(release).toBeFunction();
		expect(fs.statSync(dir).isDirectory()).toBe(true);
		expect(tryLock(dir, 10_000)).toBeUndefined();
		age(dir, 11_000);
		const second = tryLock(dir, 10_000);
		expect(second).toBeFunction();
		second?.();
		expect(fs.existsSync(dir)).toBe(false);
		const third = tryLock(dir, 10_000);
		expect(third).toBeFunction();
		third?.();
	});

	/** Makes `method` of node:fs fail as `fail` says for the call it is given, for both the namespace and the default import (Bun patches them separately). */
	const failing = (method: "renameSync" | "mkdirSync", fail: (target: fs.PathLike) => void): (() => void) => {
		const real = fs[method] as (...args: unknown[]) => unknown;
		const wrapped = (target: fs.PathLike, ...rest: unknown[]): unknown => {
			fail(target);
			return real(target, ...rest);
		};
		const spies = [spyOn(fs, method), spyOn(nodeFs, method)].map(spy => spy.mockImplementation(wrapped as never));
		return () => {
			for (const spy of spies.reverse()) spy.mockRestore();
		};
	};

	const errno = (code: string): Error => Object.assign(new Error(code), { code });

	test("tryLock answers undefined when another taker moved the stale lock first", () => {
		const dir = path.join(temp(), "x.lock");
		fs.mkdirSync(dir);
		age(dir, 11_000);
		const restore = failing("renameSync", target => {
			if (String(target) === dir) throw errno("ENOENT");
		});
		try {
			expect(tryLock(dir, 10_000)).toBeUndefined();
		} finally {
			restore();
		}
	});

	test("tryLock answers undefined when another taker made the lock again after the takeover", () => {
		const dir = path.join(temp(), "x.lock");
		fs.mkdirSync(dir);
		age(dir, 11_000);
		let made = 0;
		const restore = failing("mkdirSync", target => {
			if (String(target) === dir && ++made === 2) throw errno("EEXIST");
		});
		try {
			expect(tryLock(dir, 10_000)).toBeUndefined();
		} finally {
			restore();
		}
		expect(made).toBe(2);
		expect(fs.readdirSync(path.dirname(dir))).toEqual([]);
	});

	test("stores lists every workspace's store in id order, with the error for an unreadable one", () => {
		const home = temp();
		expect(stores(home)).toEqual([]);
		update(paths(home, "sp-b"), () => tower("sp-b"));
		const bad = paths(home, "sp-a");
		fs.mkdirSync(bad.dir, { recursive: true });
		fs.writeFileSync(bad.store, "{");
		fs.mkdirSync(path.join(home, "spaces", "sp-empty"));
		fs.mkdirSync(path.join(home, "spaces", "not.an.id"));
		fs.writeFileSync(path.join(home, "spaces", "not.an.id", "store.json"), JSON.stringify(tower("x")));
		expect(stores(home)).toEqual([
			{ paths: { ...bad, flightRole: expect.any(Function) }, error: `tower store is unreadable: ${bad.store}` },
			{ paths: { ...paths(home, "sp-b"), flightRole: expect.any(Function) }, tower: tower("sp-b") },
		]);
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

	test("repoFor names the main checkout from it, from a subfolder and from a linked worktree, with no folder field", async () => {
		const root = temp();
		const repo = path.join(root, "alpha");
		const linked = path.join(root, "alpha-wt");
		const sub = path.join(repo, "src");
		fs.mkdirSync(sub, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		git(repo, "commit", "-q", "--allow-empty", "-m", "init");
		git(repo, "worktree", "add", "-q", "-b", "side", linked);
		const expected = { key: path.join(repo, ".git"), label: "alpha", main: repo };
		expect(await repoFor(repo, spawnRun, root)).toEqual(expected);
		expect(await repoFor(sub, spawnRun, root)).toEqual(expected);
		expect(await repoFor(linked, spawnRun, root)).toEqual(expected);
	});

	test("repoFor makes a folder place of an existing folder in no repository, from its real path and its basename", async () => {
		const root = temp();
		const plain = path.join(root, "plain");
		const link = path.join(root, "link");
		fs.mkdirSync(plain);
		fs.symlinkSync(plain, link);
		const expected: Repo = { key: `folder:${plain}`, label: "plain", main: plain, folder: true };
		expect(await repoFor(plain, spawnRun, root)).toEqual(expected);
		expect(await repoFor(link, spawnRun, root)).toEqual(expected);
	});

	test("repoFor labels the user's home folder ~, whether it or home is given as a link, and any other folder by its basename", async () => {
		const root = temp();
		const home = path.join(root, "home");
		const homeLink = path.join(root, "home-link");
		fs.mkdirSync(path.join(home, "docs"), { recursive: true });
		fs.symlinkSync(home, homeLink);
		expect(await repoFor(home, spawnRun, home)).toEqual({ key: `folder:${home}`, label: "~", main: home, folder: true });
		expect(await repoFor(homeLink, spawnRun, home)).toEqual({ key: `folder:${home}`, label: "~", main: home, folder: true });
		expect(await repoFor(home, spawnRun, homeLink)).toEqual({ key: `folder:${home}`, label: "~", main: home, folder: true });
		expect(await repoFor(path.join(home, "docs"), spawnRun, home)).toEqual({ key: `folder:${path.join(home, "docs")}`, label: "docs", main: path.join(home, "docs"), folder: true });
	});

	test("repoFor labels the root folder by its whole path, as it has no basename", async () => {
		expect(await repoFor("/", spawnRun, temp())).toEqual({ key: "folder:/", label: "/", main: "/", folder: true });
	});

	test("repoFor returns undefined for a missing folder, for a file and in a bare repository, also one git refuses under safe.bareRepository=explicit", async () => {
		const root = temp();
		const bare = path.join(root, "bare.git");
		const file = path.join(root, "notes.txt");
		fs.mkdirSync(bare);
		git(bare, "init", "-q", "--bare");
		fs.writeFileSync(file, "x");
		expect(await repoFor(path.join(root, "missing"), spawnRun, root)).toBeUndefined();
		expect(await repoFor(file, spawnRun, root)).toBeUndefined();
		expect(await repoFor(bare, spawnRun, root)).toBeUndefined();
		const explicit: Run = (cmd, options) => spawnRun(cmd, { ...options, env: { ...options?.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.bareRepository", GIT_CONFIG_VALUE_0: "explicit" } });
		expect((await explicit(["git", "rev-parse", "--git-common-dir"], { cwd: bare })).stderr).toContain("cannot use bare repository");
		expect(await repoFor(bare, explicit, root)).toBeUndefined();
	});

	test("repoFor makes a folder place only from git's own answer that it searched every parent, asked in the C locale, and throws git's first line for any other git failure", async () => {
		const root = temp();
		const asked: (Record<string, string> | undefined)[] = [];
		const answering = (code: number, stderr: string): Run => async (_cmd, options) => {
			asked.push(options?.env);
			return { code, stdout: "", stderr };
		};
		const place: Repo = { key: `folder:${root}`, label: "~", main: root, folder: true };
		expect(await repoFor(root, answering(128, "fatal: not a git repository (or any of the parent directories): .git"), root)).toEqual(place);
		expect(await repoFor(root, answering(128, "fatal: not a git repository (or any parent up to mount point /)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set)."), root)).toEqual(place);
		// Git before 2.13 starts the sentence with a capital.
		expect(await repoFor(root, answering(128, "fatal: Not a git repository (or any of the parent directories): .git"), root)).toEqual(place);
		const refusals: [number, string, string][] = [
			[128, `fatal: detected dubious ownership in repository at '${root}'\nTo add an exception for this directory, call:`, `fatal: detected dubious ownership in repository at '${root}'`],
			[128, `fatal: not a git repository: ${root}/.git/worktrees/side`, `fatal: not a git repository: ${root}/.git/worktrees/side`],
			[127, "Executable not found", "Executable not found"],
			[124, "timed out after 20000 ms", "timed out after 20000 ms"],
			[1, "", "it ended with 1"],
		];
		for (const [code, stderr, line] of refusals) {
			await expect(repoFor(root, answering(code, stderr), root)).rejects.toThrow(new AirportError(`git cannot read ${root}: ${line}`));
		}
		expect(asked).toEqual(Array.from({ length: 3 + refusals.length }, () => ({ LC_ALL: "C" })));
	});

	test("repoFor throws git's first line when git lists no worktrees, and for a linked worktree whose link is broken", async () => {
		const root = temp();
		const failingList: Run = async cmd => (cmd[1] === "worktree" ? { code: 128, stdout: "", stderr: "fatal: unable to read worktrees" } : { code: 0, stdout: ".git\n", stderr: "" });
		await expect(repoFor(root, failingList, root)).rejects.toThrow(new AirportError(`git cannot read ${root}: fatal: unable to read worktrees`));
		const repo = path.join(root, "alpha");
		const linked = path.join(root, "alpha-wt");
		fs.mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		git(repo, "commit", "-q", "--allow-empty", "-m", "init");
		git(repo, "worktree", "add", "-q", "-b", "side", linked);
		fs.rmSync(path.join(repo, ".git", "worktrees"), { recursive: true });
		await expect(repoFor(linked, spawnRun, root)).rejects.toThrow(`git cannot read ${linked}: fatal: not a git repository: `);
	});

	test("no folder key equals a repository key: a folder's starts with folder:, a repository's with /", async () => {
		const root = temp();
		const repo = path.join(root, "alpha");
		fs.mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		git(repo, "commit", "-q", "--allow-empty", "-m", "init");
		expect((await repoFor(root, spawnRun, root))?.key.startsWith("folder:")).toBe(true);
		expect((await repoFor(repo, spawnRun, root))?.key.startsWith("/")).toBe(true);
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

	test("spaceOf returns the workspace label of the calling terminal", async () => {
		const { run, calls } = scripted(() => ({ stdout: JSON.stringify({ address: "t7", labels: { "herdr.space": "sp1", "herdr.tab": "tb1" } }) }));
		expect(await spaceOf(context(run, { HC_TERMINAL_ID: "t7" }))).toBe("sp1");
		expect(calls).toEqual([["hc", "get", "t7", "--json"]]);
	});

	test("spaceOf refuses outside a Herdr terminal and for a terminal without the label", async () => {
		const message = "no tower here: run this in a terminal of a Herdr workspace";
		const { run, calls } = scripted(() => ({ stdout: JSON.stringify({ address: "t7", labels: { where: "x" } }) }));
		expect((await caught(() => spaceOf(context(run, {})))).message).toBe(message);
		expect((await caught(() => spaceOf(context(run, { HC_TERMINAL_ID: "" })))).message).toBe(message);
		expect(calls).toEqual([]);
		expect((await caught(() => spaceOf(context(run, { HC_TERMINAL_ID: "t7" })))).message).toBe(message);
	});

	test("spaceOf in a flight's session (AIRPORT_FLIGHT set) answers AIRPORT_SPACE without asking hc, refuses when it is empty, and anywhere else still reads only the terminal's label", async () => {
		const message = "no tower here: run this in a terminal of a Herdr workspace";
		const labelled = scripted(() => ({ stdout: JSON.stringify({ address: "t7", labels: { "herdr.space": "sp1" } }) }));
		expect(await spaceOf(context(labelled.run, { HC_TERMINAL_ID: "t7", AIRPORT_FLIGHT: "a", AIRPORT_SPACE: "sp9" }))).toBe("sp9");
		expect(await spaceOf(context(labelled.run, { AIRPORT_FLIGHT: "a", AIRPORT_SPACE: "sp9" }))).toBe("sp9");
		expect(labelled.calls).toEqual([]);
		expect((await caught(() => spaceOf(context(labelled.run, { HC_TERMINAL_ID: "t7", AIRPORT_FLIGHT: "a", AIRPORT_SPACE: "" })))).message).toBe(message);
		expect((await caught(() => spaceOf(context(labelled.run, { HC_TERMINAL_ID: "t7", AIRPORT_FLIGHT: "a" })))).message).toBe(message);
		expect(labelled.calls).toEqual([]);
		expect(await spaceOf(context(labelled.run, { HC_TERMINAL_ID: "t7", AIRPORT_SPACE: "sp9" }))).toBe("sp1");
		const bare = scripted(() => ({ stdout: JSON.stringify({ address: "t7", labels: { where: "x" } }) }));
		expect((await caught(() => spaceOf(context(bare.run, { HC_TERMINAL_ID: "t7", AIRPORT_SPACE: "sp9" })))).message).toBe(message);
	});

	test("hcJson parses stdout, or stderr when stdout is empty", async () => {
		const out = scripted(() => ({ stdout: '{"a":1}\n' }));
		expect(await hcJson<{ a: number }>(out.run, ["get", "t1", "--json"])).toEqual({ a: 1 });
		expect(out.calls).toEqual([["hc", "get", "t1", "--json"]]);
		const err = scripted(() => ({ stderr: '{"a":2}' }));
		expect(await hcJson<{ a: number }>(err.run, ["ls", "--all", "--json"])).toEqual({ a: 2 });
	});

	test("hcJson turns an hc error into an AirportError that keeps its kind", async () => {
		const missing = scripted(() => ({ code: 1, stdout: '{"error":{"kind":"not_found","message":"no terminal t9"}}' }));
		const error = await caught(() => hcJson(missing.run, ["get", "t9", "--json"]));
		expect(error.message).toBe("hc get failed: no terminal t9");
		expect(error.kind).toBe("not_found");
		const body = scripted(() => ({ code: 0, stdout: '{"error":{"kind":"status_mismatch","message":"t2 is error, not idle"}}' }));
		expect((await caught(() => hcJson(body.run, ["send", "--json", "t2", "x"]))).kind).toBe("status_mismatch");
		const raw = scripted(() => ({ code: 2, stderr: "boom\n" }));
		const plain = await caught(() => hcJson(raw.run, ["ls", "--all", "--json"]));
		expect(plain.message).toBe("hc ls failed: boom");
		expect(plain.kind).toBeUndefined();
	});

	test("appJson parses the reply and names the failed command", async () => {
		const ok = scripted(() => ({ stdout: '{"space":"sp1","tab":"tb1","terminal":"t1"}' }));
		expect(await appJson<{ tab: string }>(ok.run, ["do", "tab.new", '{"space":"sp1"}'])).toEqual({ space: "sp1", tab: "tb1", terminal: "t1" } as { tab: string });
		expect(ok.calls).toEqual([["herdr-app", "do", "tab.new", '{"space":"sp1"}']]);
		const exists = scripted(() => ({ code: 0, stdout: '{"error":"cannot clone layout: File exists (os error 17)"}' }));
		expect((await caught(() => appJson(exists.run, ["do", "layout.clone", "{}"]))).message).toBe("herdr-app layout.clone failed: cannot clone layout: File exists (os error 17)");
		const closed = scripted(() => ({ code: 1, stderr: "herdr-app: no Herdr window at /x/herdr-app.sock: Connection refused (os error 61)\n" }));
		expect((await caught(() => appJson(closed.run, ["ls"]))).message).toBe("herdr-app ls failed: herdr-app: no Herdr window at /x/herdr-app.sock: Connection refused (os error 61)");
	});

	test("liveTerminals maps each address to its state and status", async () => {
		const { run, calls } = scripted(() => ({
			stdout: JSON.stringify({ hidden_finished: 0, terminals: [{ address: "t1", state: "live", status: "idle" }, { address: "t2", state: "finished" }, { address: "t3", state: "live" }] }),
		}));
		const live = await liveTerminals(run);
		expect(calls).toEqual([["hc", "ls", "--all", "--json"]]);
		expect([...live]).toEqual([
			["t1", { state: "live", status: "idle" }],
			["t2", { state: "finished", status: null }],
			["t3", { state: "live", status: null }],
		]);
	});
});
