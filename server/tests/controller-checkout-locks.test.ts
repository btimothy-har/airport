import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import {
	cleanupStandIns,
	initGitRepo,
	makeHerdrAppShim,
	makeInstallDir,
	postJson,
	readJson,
	startStandIn,
} from "../../testing/open-tower-standin.ts";
import { cleanupTestServers, mkHome, startServer } from "../../testing/server.ts";

type OpenTowerResponse = components["schemas"]["OpenTowerResponse"];
type TowerView = components["schemas"]["TowerView"];

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
});

function runGit(cwd: string, args: string[]): { code: number; stdout: string; stderr: string } {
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
	return { code: res.exitCode, stdout: res.stdout.toString().trim(), stderr: res.stderr.toString().trim() };
}

function gitOrThrow(cwd: string, args: string[]): string {
	const res = runGit(cwd, args);
	if (res.code !== 0) throw new Error(`git ${args.join(" ")} failed (${res.code}): ${res.stderr}`);
	return res.stdout;
}

function makeOriginRepo(baseDir: string, name: string): { main: string } {
	const originDir = path.join(baseDir, `${name}-origin.git`);
	const seedDir = path.join(baseDir, `${name}-seed`);
	const mainDir = path.join(baseDir, name);
	fs.mkdirSync(originDir, { recursive: true });
	fs.mkdirSync(seedDir, { recursive: true });
	gitOrThrow(originDir, ["init", "-q", "--bare", "-b", "main"]);
	gitOrThrow(seedDir, ["init", "-q", "-b", "main"]);
	fs.writeFileSync(path.join(seedDir, "README.md"), "hello\n");
	gitOrThrow(seedDir, ["add", "."]);
	gitOrThrow(seedDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "initial"]);
	gitOrThrow(seedDir, ["remote", "add", "origin", originDir]);
	gitOrThrow(seedDir, ["push", "-q", "-u", "origin", "main"]);
	gitOrThrow(baseDir, ["clone", "-q", originDir, mainDir]);
	return { main: fs.realpathSync(mainDir) };
}

async function putPlace(srvUrl: string, token: string, body: { folder: string; setup_command?: string | null }) {
	const res = await fetch(`${srvUrl}/api/v1/places`, {
		method: "PUT",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(res.status, await res.clone().text()).toBe(200);
}

async function getTower(srvUrl: string, token: string, towerId: string): Promise<TowerView> {
	const res = await fetch(`${srvUrl}/api/v1/towers/${towerId}`, { headers: { authorization: `Bearer ${token}` } });
	expect(res.status).toBe(200);
	return readJson<TowerView>(res);
}

function parseTabNew(line: string): { space: string; folder: string } {
	const record = JSON.parse(line.slice("do tab.new ".length)) as Record<string, unknown>;
	return { space: String(record.space ?? ""), folder: String(record.folder ?? "") };
}

function waitForFsCondition(watchDir: string, predicate: () => boolean, label: string): Promise<void> {
	if (predicate()) return Promise.resolve();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const watcher = fs.watch(watchDir, () => {
		if (predicate()) {
			watcher.close();
			resolve();
		}
	});
	watcher.on("error", err => {
		watcher.close();
		reject(new Error(`watch failed waiting for ${label}: ${String(err)}`));
	});
	if (predicate()) {
		watcher.close();
		resolve();
	}
	return promise;
}

describe("controller checkout recovery, fetch failures, and lock ordering", () => {
	test("recreates a deleted checkout on reopen and fails closed without deleting an unrecognized path", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const { main: repo } = makeOriginRepo(realHome, "recreate");
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], {
			newTabTerminal: "t10",
		});
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(realHome, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			HOME: realHome,
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const opened = await readJson<OpenTowerResponse>(await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const twId = opened.tower_id!;
		const checkoutPath = (await getTower(srv.url, srv.humanToken, twId)).controller_checkout_path!;
		expect(fs.existsSync(checkoutPath)).toBe(true);

		fs.rmSync(checkoutPath, { recursive: true, force: true });
		shim.setSpaces([{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }]);
		shim.setNextTerm("t11");
		shim.clearLog();

		const reopened = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(reopened.status).toBe(200);
		expect(fs.statSync(path.join(checkoutPath, ".git")).isFile()).toBe(true);
		expect(runGit(checkoutPath, ["symbolic-ref", "-q", "HEAD"]).code).not.toBe(0);
		expect(parseTabNew(shim.readLog().filter(l => l.startsWith("do tab.new ")).at(-1)!).folder).toBe(checkoutPath);

		fs.rmSync(checkoutPath, { recursive: true, force: true });
		fs.mkdirSync(checkoutPath, { recursive: true });
		fs.writeFileSync(path.join(checkoutPath, "keep.txt"), "do-not-delete");
		shim.setSpaces([{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }]);
		shim.clearLog();

		const failed = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(failed.status).toBe(500);
		expect(fs.readFileSync(path.join(checkoutPath, "keep.txt"), "utf8")).toBe("do-not-delete");
		expect(shim.readLog().some(l => l.startsWith("do tab.new"))).toBe(false);
	});

	test("broken origin fetch fails closed with no worktree directory and no Herdr tab", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const { main: repo } = makeOriginRepo(realHome, "broken-origin");
		gitOrThrow(repo, ["remote", "set-url", "origin", "file:///nonexistent-remote-path"]);
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], {
			newTabTerminal: "t10",
		});
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(realHome, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			HOME: realHome,
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const res = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(res.status).toBe(500);
		const wtParent = path.join(realHome, ".airport", "wt", "broken-origin");
		expect(fs.existsSync(wtParent) ? fs.readdirSync(wtParent) : []).toEqual([]);
		expect(shim.readLog().some(l => l.startsWith("do tab.new"))).toBe(false);
	});

	test("blocked setup_command does not block unrelated opens or end_tower, cleans up on abort, and same-place opens serialize", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const repoA = initGitRepo(path.join(realHome, "repo-a"));
		const repoB = initGitRepo(path.join(realHome, "repo-b"));
		const repoC = initGitRepo(path.join(realHome, "repo-c"));
		const enteredA = path.join(realHome, "setup-a.entered");
		const releaseA = path.join(realHome, "setup-a.release");
		const enteredC = path.join(realHome, "setup-c.entered");
		const releaseC = path.join(realHome, "setup-c.release");
		const setupCountC = path.join(realHome, "setup-c.count");

		const standIn = await startStandIn(home, [
			{ address: "t-c", state: "live", status: { app: "omp", state: "idle" } },
		]);
		const shim = makeHerdrAppShim(home, [{ id: "sp-a", folder: repoA, machine: null, active: true, tabs: [] }], {
			newTabTerminal: "t-b",
			newSpaceId: "sp-b",
		});
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(realHome, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			HOME: realHome,
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		await putPlace(srv.url, srv.humanToken, {
			folder: repoA,
			setup_command: `touch "${enteredA}" && while [ ! -f "${releaseA}" ]; do sleep 0.02; done`,
		});

		const openAPromise = postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		await waitForFsCondition(realHome, () => fs.existsSync(enteredA), enteredA);

		const openBRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {
			folder: repoB,
			restore: false,
		});
		expect(openBRes.status).toBe(200);
		const openB = await readJson<OpenTowerResponse>(openBRes);
		expect(openB.created).toBe(true);
		expect(openB.workspace_id).toBe("sp-b");

		const towersA = (
			await readJson<{ towers: Array<{ id: string }> }>(
				await fetch(`${srv.url}/api/v1/towers?place_key=${encodeURIComponent(repoA)}`, {
					headers: { authorization: `Bearer ${srv.humanToken}` },
				}),
			)
		).towers;
		expect(towersA).toHaveLength(1);
		const twAId = towersA[0]!.id;
		const endARes = await postJson(`${srv.url}/api/v1/towers/${twAId}/end`, srv.humanToken, {});
		expect(endARes.status).toBe(200);
		expect((await readJson<{ ended: boolean }>(endARes)).ended).toBe(true);

		fs.writeFileSync(releaseA, "go");
		const openARes = await openAPromise;
		expect(openARes.status).toBe(409);
		const checkoutA = path.join(realHome, ".airport", "wt", "repo-a", `controller-${twAId}`);
		expect(fs.existsSync(checkoutA)).toBe(false);
		expect(gitOrThrow(repoA, ["worktree", "list", "--porcelain"])).not.toContain(`controller-${twAId}`);
		const tabNewSpaces = shim
			.readLog()
			.filter(l => l.startsWith("do tab.new "))
			.map(l => parseTabNew(l).space);
		expect(tabNewSpaces).toEqual(["sp-b"]);

		await putPlace(srv.url, srv.humanToken, {
			folder: repoC,
			setup_command: `echo ran >> "${setupCountC}" && touch "${enteredC}" && while [ ! -f "${releaseC}" ]; do sleep 0.02; done`,
		});
		shim.setSpaces([{ id: "sp-c", folder: repoC, machine: null, active: true, tabs: [] }]);
		shim.setNextTerm("t-c");
		shim.clearLog();

		const firstC = postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		await waitForFsCondition(realHome, () => fs.existsSync(enteredC), enteredC);
		const lsBeforeSecond = shim.readLog().filter(l => l === "ls").length;
		const secondC = postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		await waitForFsCondition(
			realHome,
			() => shim.readLog().filter(l => l === "ls").length > lsBeforeSecond,
			"second open_tower to reach place_lock",
		);
		fs.writeFileSync(releaseC, "go");

		const [res1, res2] = await Promise.all([firstC, secondC]);
		expect(res1.status).toBe(200);
		expect(res2.status).toBe(200);
		const body1 = await readJson<OpenTowerResponse>(res1);
		const body2 = await readJson<OpenTowerResponse>(res2);
		expect(body1.tower_id).toBe(body2.tower_id);
		expect([body1.created, body2.created].sort()).toEqual([false, true]);
		expect(fs.readFileSync(setupCountC, "utf8").trim().split("\n")).toHaveLength(1);
		expect(shim.readLog().filter(l => l.startsWith("do tab.new "))).toHaveLength(1);
	}, 20_000);
});
