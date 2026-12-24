/**
 * HTTP tests for `POST /api/v1/machine/towers/{tower_id}/checkout/reset`.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import {
	cleanupStandIns,
	makeHerdrAppShim,
	makeInstallDir,
	postJson,
	readJson,
	startStandIn,
} from "../../testing/open-tower-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

type OpenTowerResponse = components["schemas"]["OpenTowerResponse"];
type ResetControllerCheckoutResponse = components["schemas"]["ResetControllerCheckoutResponse"];
type TowerView = components["schemas"]["TowerView"];
type ErrorResponse = components["schemas"]["ErrorResponse"];

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
});

function git(cwd: string, args: string[]): string {
	const res = Bun.spawnSync(["git", ...args], {
		cwd,
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
		},
		stdin: "ignore",
	});
	if (res.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed (${res.exitCode}): ${res.stderr.toString().trim()}`);
	}
	return res.stdout.toString().trim();
}

function makeOriginRepo(baseDir: string, name: string, files: Record<string, string>) {
	const originDir = path.join(baseDir, `${name}-origin.git`);
	const seedDir = path.join(baseDir, `${name}-seed`);
	const mainDir = path.join(baseDir, name);
	for (const d of [originDir, seedDir]) fs.mkdirSync(d, { recursive: true });
	git(originDir, ["init", "-q", "--bare", "-b", "main"]);
	git(seedDir, ["init", "-q", "-b", "main"]);
	for (const [rel, content] of Object.entries(files)) {
		const full = path.join(seedDir, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content);
	}
	git(seedDir, ["add", "."]);
	git(seedDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "initial"]);
	git(seedDir, ["remote", "add", "origin", originDir]);
	git(seedDir, ["push", "-q", "-u", "origin", "main"]);
	git(baseDir, ["clone", "-q", originDir, mainDir]);
	const realOrigin = fs.realpathSync(originDir);
	const realSeed = fs.realpathSync(seedDir);
	const realMain = fs.realpathSync(mainDir);
	return { origin: realOrigin, seed: realSeed, main: realMain, headSha: git(realMain, ["rev-parse", "HEAD"]) };
}

function commitToOrigin(seedDir: string, mutate: () => void, message: string): string {
	mutate();
	git(seedDir, ["add", "-A"]);
	git(seedDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", message]);
	git(seedDir, ["push", "-q", "origin", "main"]);
	return git(seedDir, ["rev-parse", "HEAD"]);
}

async function startWorldWithFolder(
	setup: (baseDir: string) => { folder: string; origin?: string; seed?: string; main?: string; headSha?: string },
) {
	const home = mkHome();
	const realHome = fs.realpathSync(home);
	const baseDir = path.join(realHome, "work");
	const userHome = path.join(realHome, "user-home");
	for (const d of [baseDir, userHome]) fs.mkdirSync(d, { recursive: true });
	const repo = setup(baseDir);
	const standIn = await startStandIn(home, []);
	const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo.folder, machine: null, active: true, tabs: [] }], {
		newTabTerminal: "t10",
	});
	const srv = await startServer(home, {
		AIRPORT_HERDR_SOCKET: standIn.sockPath,
		AIRPORT_HOME: path.join(realHome, "ap"),
		AIRPORT_INSTALL_DIR: makeInstallDir(home),
		HOME: userHome,
		PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
	});
	await standIn.waitConnected();
	const openedRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
	expect(openedRes.status).toBe(200);
	const opened = await readJson<OpenTowerResponse>(openedRes);
	const towerId = opened.tower_id!;
	const towerHttp = await fetch(`${srv.url}/api/v1/towers/${encodeURIComponent(towerId)}`, {
		headers: { authorization: `Bearer ${srv.humanToken}` },
	});
	const tower = await readJson<TowerView>(towerHttp);
	const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: towerId });
	return { srv, towerId, tower, ctrlToken: ctrl.token, baseDir, repo };
}

async function callReset<T = ErrorResponse>(srvUrl: string, towerId: string, token?: string) {
	const headers: Record<string, string> = {};
	if (token !== undefined) headers.authorization = `Bearer ${token}`;
	const res = await fetch(`${srvUrl}/api/v1/machine/towers/${encodeURIComponent(towerId)}/checkout/reset`, {
		method: "POST",
		headers,
	});
	return { status: res.status, body: (await res.json()) as T };
}

describe("POST /api/v1/machine/towers/{tower_id}/checkout/reset", () => {
	test("fetches and hard-resets the controller checkout, counts detached commits, keeps ignored caches and nested repos, and leaves main untouched", async () => {
		const world = await startWorldWithFolder(baseDir => {
			const r = makeOriginRepo(baseDir, "app", { ".gitignore": "cache/\n", "README.md": "v1\n" });
			return { folder: r.main, ...r };
		});
		const checkout = world.tower.controller_checkout_path!;
		expect(checkout).toBeString();

		// Dirty main checkout to prove reset never touches the repository's main folder.
		const mainHeadBefore = git(world.repo.main!, ["rev-parse", "HEAD"]);
		fs.writeFileSync(path.join(world.repo.main!, "README.md"), "main-local-edit\n");

		// Make a detached commit in the controller checkout that is on no ref.
		fs.writeFileSync(path.join(checkout, "detached.txt"), "local-commit\n");
		git(checkout, ["add", "detached.txt"]);
		git(checkout, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "detached"]);
		const detachedSha = git(checkout, ["rev-parse", "HEAD"]);

		// Dirty tracked file, add untracked file, add ignored cache, and add an untracked nested git repo.
		fs.writeFileSync(path.join(checkout, "README.md"), "dirty\n");
		fs.writeFileSync(path.join(checkout, "scratch.txt"), "untracked\n");
		fs.mkdirSync(path.join(checkout, "cache"), { recursive: true });
		fs.writeFileSync(path.join(checkout, "cache", "warm.bin"), "keep-me");
		const nestedRepo = path.join(checkout, "nested-repo");
		fs.mkdirSync(nestedRepo, { recursive: true });
		git(nestedRepo, ["init", "-q", "-b", "main"]);
		fs.writeFileSync(path.join(nestedRepo, "note.txt"), "keep-nested\n");
		git(nestedRepo, ["add", "note.txt"]);
		git(nestedRepo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "nested"]);

		const newSha = commitToOrigin(
			world.repo.seed!,
			() => fs.writeFileSync(path.join(world.repo.seed!, "README.md"), "v2\n"),
			"advance main",
		);

		const res = await callReset<ResetControllerCheckoutResponse & { discarded_commits?: number }>(
			world.srv.url,
			world.towerId,
			world.ctrlToken,
		);
		expect(res.status).toBe(200);
		expect(res.body.checkout_path).toBe(checkout);
		expect(res.body.launch_dir).toBe(checkout);
		expect(res.body.branch).toBe("main");
		expect(res.body.previous_head).toBe(detachedSha);
		expect(res.body.head).toBe(newSha);
		expect(res.body.discarded_tracked).toBe(1);
		expect(res.body.discarded_untracked).toBe(1);
		expect(res.body.discarded_commits).toBe(1);
		expect(res.body.text).toStartWith(`reset controller checkout to ${newSha.slice(0, 7)}; discarded 1 tracked, 1 untracked`);
		expect(res.body.text).toContain(detachedSha);
		expect(res.body.text).toContain("nested");

		expect(git(checkout, ["rev-parse", "HEAD"])).toBe(newSha);
		expect(fs.readFileSync(path.join(checkout, "README.md"), "utf8")).toBe("v2\n");
		expect(fs.existsSync(path.join(checkout, "scratch.txt"))).toBe(false);
		expect(fs.readFileSync(path.join(checkout, "cache", "warm.bin"), "utf8")).toBe("keep-me");
		expect(fs.readFileSync(path.join(nestedRepo, "note.txt"), "utf8")).toBe("keep-nested\n");
		expect(git(world.repo.main!, ["rev-parse", "HEAD"])).toBe(mainHeadBefore);
		expect(fs.readFileSync(path.join(world.repo.main!, "README.md"), "utf8")).toBe("main-local-edit\n");
	});

	test("enforces strict controller-only auth on a plain tower (401 without token, 403 for human and other-tower controller)", async () => {
		const home = mkHome();
		const baseDir = fs.realpathSync(home);
		const plainA = path.join(baseDir, "plain-a");
		const plainB = path.join(baseDir, "plain-b");
		for (const d of [plainA, plainB]) fs.mkdirSync(d, { recursive: true });
		const srv = await startServer(home);
		const towerA = await readJson<TowerView>(
			await postJson(`${srv.url}/api/v1/towers`, srv.humanToken, { place_key: plainA }),
		);
		const towerB = await readJson<TowerView>(
			await postJson(`${srv.url}/api/v1/towers`, srv.humanToken, { place_key: plainB }),
		);
		const otherCtrl = await mintTokenFile(srv, { role: "controller", tower_id: towerB.id });

		const unauth = await callReset(srv.url, towerA.id, undefined);
		expect(unauth.status).toBe(401);
		expect(unauth.body.error).toBe("unauthorized");

		for (const token of [srv.humanToken, otherCtrl.token]) {
			const res = await callReset(srv.url, towerA.id, token);
			expect(res.status).toBe(403);
			expect(res.body.error).toBe("forbidden");
		}
	});

	test("returns 409 no_checkout for a non-repository tower and 401 unauthorized once its token is revoked", async () => {
		const home = mkHome();
		const plain = path.join(fs.realpathSync(home), "plain-folder");
		fs.mkdirSync(plain, { recursive: true });
		const srv = await startServer(home);
		const created = await readJson<TowerView>(
			await postJson(`${srv.url}/api/v1/towers`, srv.humanToken, { place_key: plain }),
		);
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: created.id });

		const noCheckout = await callReset(srv.url, created.id, ctrl.token);
		expect(noCheckout.status).toBe(409);
		expect(noCheckout.body.error).toBe("no_checkout");

		const del = await fetch(`${srv.url}/api/v1/tokens/${encodeURIComponent(ctrl.tokenId)}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${srv.humanToken}` },
		});
		expect(del.status).toBe(204);

		const revoked = await callReset(srv.url, created.id, ctrl.token);
		expect(revoked.status).toBe(401);
		expect(revoked.body.error).toBe("unauthorized");
	});

	test("returns 409 tower_ended when resetting an ended tower", async () => {
		const world = await startWorldWithFolder(baseDir => {
			const r = makeOriginRepo(baseDir, "app", { "README.md": "v1\n" });
			return { folder: r.main, ...r };
		});
		const db = new Database(path.join(world.srv.home, "airport.db"));
		try {
			db.run("UPDATE tower_state SET ended_at = 1 WHERE tower_id = ?", [world.towerId]);
		} finally {
			db.close();
		}
		const res = await callReset(world.srv.url, world.towerId, world.ctrlToken);
		expect(res.status).toBe(409);
		expect(res.body.error).toBe("tower_ended");
		expect(res.body.message).toBe("the tower has ended");
	});

	test.each<{
		name: string;
		files: Record<string, string>;
		sub?: string;
		status: number;
		code: string;
		expectedMessage: string;
		breakWorld: (checkout: string, repo: { origin: string; seed: string }) => void;
		verifyUntouched: (checkout: string, headSha: string) => void;
	}>([
		{
			name: "409 checkout_missing when checkout is absent",
			files: { "README.md": "v1\n" },
			status: 409,
			code: "checkout_missing",
			expectedMessage: "the controller checkout is missing",
			breakWorld: (checkout: string) => fs.rmSync(checkout, { recursive: true, force: true }),
			verifyUntouched: (checkout: string) => expect(fs.existsSync(checkout)).toBe(false),
		},
		{
			name: "409 checkout_invalid when checkout is replaced by a non-worktree directory",
			files: { "README.md": "v1\n" },
			status: 409,
			code: "checkout_invalid",
			expectedMessage: "the checkout could not be read",
			breakWorld: (checkout: string) => {
				fs.rmSync(checkout, { recursive: true, force: true });
				fs.mkdirSync(checkout, { recursive: true });
				fs.writeFileSync(path.join(checkout, "keep.txt"), "safe");
			},
			verifyUntouched: (checkout: string) => expect(fs.readFileSync(path.join(checkout, "keep.txt"), "utf8")).toBe("safe"),
		},
		{
			name: "409 checkout_invalid when checkout ready marker is removed",
			files: { "README.md": "v1\n" },
			status: 409,
			code: "checkout_invalid",
			expectedMessage: "the checkout could not be read",
			breakWorld: (checkout: string) => {
				const gitDir = git(checkout, ["rev-parse", "--git-dir"]);
				fs.rmSync(path.join(gitDir, "airport-controller-ready"));
				fs.writeFileSync(path.join(checkout, "README.md"), "dirty\n");
			},
			verifyUntouched: (checkout: string) => expect(fs.readFileSync(path.join(checkout, "README.md"), "utf8")).toBe("dirty\n"),
		},
		{
			name: "409 checkout_invalid when checkout path is a symlink",
			files: { "README.md": "v1\n" },
			status: 409,
			code: "checkout_invalid",
			expectedMessage: "the checkout could not be read",
			breakWorld: (checkout: string) => {
				const target = `${checkout}-target`;
				fs.renameSync(checkout, target);
				fs.symlinkSync(target, checkout);
			},
			verifyUntouched: (checkout: string) => expect(fs.lstatSync(checkout).isSymbolicLink()).toBe(true),
		},
		{
			name: "409 subfolder_missing when a nested tower subfolder disappears in the target commit",
			files: { "web/index.txt": "v1\n", "README.md": "root\n" },
			sub: "web",
			status: 409,
			code: "subfolder_missing",
			expectedMessage: "the tower subfolder does not exist in the target commit",
			breakWorld: (checkout: string, repo: { seed: string }) => {
				fs.writeFileSync(path.join(checkout, "web", "index.txt"), "dirty\n");
				commitToOrigin(
					repo.seed,
					() => fs.rmSync(path.join(repo.seed, "web"), { recursive: true, force: true }),
					"remove web subfolder",
				);
			},
			verifyUntouched: (checkout: string, headSha: string) => {
				expect(git(checkout, ["rev-parse", "HEAD"])).toBe(headSha);
				expect(fs.readFileSync(path.join(checkout, "web", "index.txt"), "utf8")).toBe("dirty\n");
			},
		},
		{
			name: "502 fetch_failed when git fetch fails",
			files: { "README.md": "v1\n" },
			status: 502,
			code: "fetch_failed",
			expectedMessage: "could not fetch the default branch",
			breakWorld: (checkout: string, repo: { origin: string }) => {
				fs.writeFileSync(path.join(checkout, "README.md"), "dirty\n");
				fs.rmSync(repo.origin, { recursive: true, force: true });
			},
			verifyUntouched: (checkout: string, headSha: string) => {
				expect(git(checkout, ["rev-parse", "HEAD"])).toBe(headSha);
				expect(fs.readFileSync(path.join(checkout, "README.md"), "utf8")).toBe("dirty\n");
			},
		},
	])("fails closed with $name", async row => {
		const world = await startWorldWithFolder(baseDir => {
			const r = makeOriginRepo(baseDir, "app", row.files);
			return { folder: row.sub ? path.join(r.main, row.sub) : r.main, ...r };
		});
		const checkout = world.tower.controller_checkout_path!;
		row.breakWorld(checkout, { origin: world.repo.origin!, seed: world.repo.seed! });

		const res = await callReset(world.srv.url, world.towerId, world.ctrlToken);
		expect(res.status).toBe(row.status);
		expect(res.body.error).toBe(row.code);
		expect(res.body.message).toBe(row.expectedMessage);
		row.verifyUntouched(checkout, world.repo.headSha!);
	});
});
