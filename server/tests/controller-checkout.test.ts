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
	return {
		code: res.exitCode,
		stdout: res.stdout.toString().trim(),
		stderr: res.stderr.toString().trim(),
	};
}

function gitOrThrow(cwd: string, args: string[]): string {
	const res = runGit(cwd, args);
	if (res.code !== 0) {
		throw new Error(`git ${args.join(" ")} failed (${res.code}): ${res.stderr}`);
	}
	return res.stdout;
}

function makeOriginRepo(baseDir: string, name: string, files: Record<string, string> = { "README.md": "hello\n" }): {
	origin: string;
	main: string;
	headSha: string;
} {
	const originDir = path.join(baseDir, `${name}-origin.git`);
	const seedDir = path.join(baseDir, `${name}-seed`);
	const mainDir = path.join(baseDir, name);
	fs.mkdirSync(originDir, { recursive: true });
	fs.mkdirSync(seedDir, { recursive: true });
	gitOrThrow(originDir, ["init", "-q", "--bare", "-b", "main"]);
	gitOrThrow(seedDir, ["init", "-q", "-b", "main"]);
	for (const [rel, content] of Object.entries(files)) {
		const full = path.join(seedDir, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content);
	}
	gitOrThrow(seedDir, ["add", "."]);
	gitOrThrow(seedDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "initial"]);
	gitOrThrow(seedDir, ["remote", "add", "origin", originDir]);
	gitOrThrow(seedDir, ["push", "-q", "-u", "origin", "main"]);
	gitOrThrow(baseDir, ["clone", "-q", originDir, mainDir]);
	const realOrigin = fs.realpathSync(originDir);
	const realMain = fs.realpathSync(mainDir);
	const headSha = gitOrThrow(realMain, ["rev-parse", "HEAD"]);
	return { origin: realOrigin, main: realMain, headSha };
}

async function putPlace(
	srvUrl: string,
	token: string,
	body: { folder: string; worktree_folder?: string | null; extra_paths?: string[]; setup_command?: string | null },
) {
	const res = await fetch(`${srvUrl}/api/v1/places`, {
		method: "PUT",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(res.status, await res.clone().text()).toBe(200);
}

async function getTower(srvUrl: string, token: string, towerId: string): Promise<TowerView> {
	const res = await fetch(`${srvUrl}/api/v1/towers/${towerId}`, {
		headers: { authorization: `Bearer ${token}` },
	});
	expect(res.status).toBe(200);
	return readJson<TowerView>(res);
}

function parseTabNew(line: string): { space: string; folder: string; argv: string[] } {
	const parsed: unknown = JSON.parse(line.slice("do tab.new ".length));
	if (!parsed || typeof parsed !== "object") {
		throw new Error(`unexpected tab.new payload: ${line}`);
	}
	const record = parsed as Record<string, unknown>;
	return {
		space: String(record.space ?? ""),
		folder: String(record.folder ?? ""),
		argv: Array.isArray(record.argv) ? record.argv.map(String) : [],
	};
}

function lastTabNew(log: string[]): { space: string; folder: string; argv: string[] } {
	const line = log.filter(l => l.startsWith("do tab.new ")).at(-1);
	expect(line).toBeDefined();
	return parseTabNew(line!);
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

describe("controller detached checkout through open_tower", () => {
	test("fresh repo tower opens in a detached linked worktree outside the main checkout and passes AIRPORT_CONTROLLER_CHECKOUT", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const { main: repo, headSha } = makeOriginRepo(realHome, "alpha");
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

		const openRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(openRes.status).toBe(200);
		const opened = await readJson<OpenTowerResponse>(openRes);
		const twId = opened.tower_id!;
		const expectedCheckout = path.join(realHome, ".airport", "wt", "alpha", `controller-${twId}`);

		const tower = await getTower(srv.url, srv.humanToken, twId);
		expect(tower.controller_checkout_path).toBe(expectedCheckout);
		expect(tower.controller_checkout_path).not.toBe(repo);
		expect(tower.place_key).toBe(repo);
		expect(tower.repo?.main).toBe(repo);

		expect(fs.statSync(path.join(expectedCheckout, ".git")).isFile()).toBe(true);
		expect(gitOrThrow(expectedCheckout, ["rev-parse", "HEAD"])).toBe(headSha);
		expect(runGit(expectedCheckout, ["symbolic-ref", "-q", "HEAD"]).code).not.toBe(0);
		expect(gitOrThrow(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])).toBe("main");

		const tab = lastTabNew(shim.readLog());
		expect(tab.folder).toBe(expectedCheckout);
		expect(tab.argv).toContain(`AIRPORT_CONTROLLER_CHECKOUT=${expectedCheckout}`);
	});

	test("applies folder_settings for worktree_folder, sparse extra_paths, setup_command with null stdin, and nested subfolder cwd with fallback", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const { main: sparseRepo } = makeOriginRepo(realHome, "mono", {
			"sub/a.txt": "from sub\n",
			"shared/b.txt": "from shared\n",
			"other/c.txt": "from other\n",
		});
		gitOrThrow(sparseRepo, ["config", "core.sparseCheckout", "true"]);
		gitOrThrow(sparseRepo, ["config", "extensions.worktreeConfig", "true"]);
		gitOrThrow(sparseRepo, ["sparse-checkout", "set", "--cone", "sub"]);
		const sparseSub = path.join(sparseRepo, "sub");
		const customWt = path.join(realHome, "custom-wt");

		const { main: fullRepo } = makeOriginRepo(realHome, "full-repo", { "README.md": "hi\n" });
		const untrackedSub = path.join(fullRepo, "untracked-sub");
		fs.mkdirSync(untrackedSub, { recursive: true });

		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp-sparse", folder: sparseSub, machine: null, active: true, tabs: [] }], {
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

		await putPlace(srv.url, srv.humanToken, {
			folder: sparseRepo,
			worktree_folder: customWt,
			extra_paths: ["shared"],
			setup_command: 'cat >/dev/null && printf "%s|%s|%s" "$AIRPORT_FLIGHT" "$AIRPORT_BRANCH" "$GIT_TERMINAL_PROMPT" > .setup-ran',
		});

		const sparseRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(sparseRes.status).toBe(200);
		const sparseOpened = await readJson<OpenTowerResponse>(sparseRes);
		const sparseId = sparseOpened.tower_id!;
		const expectedSparseCheckout = path.join(customWt, `controller-${sparseId}`);

		const sparseTower = await getTower(srv.url, srv.humanToken, sparseId);
		expect(sparseTower.controller_checkout_path).toBe(expectedSparseCheckout);
		expect(sparseTower.place_key).toBe(sparseSub);
		expect(fs.readFileSync(path.join(expectedSparseCheckout, ".setup-ran"), "utf8")).toBe("controller||0");
		expect(fs.existsSync(path.join(expectedSparseCheckout, "sub", "a.txt"))).toBe(true);
		expect(fs.existsSync(path.join(expectedSparseCheckout, "shared", "b.txt"))).toBe(true);
		expect(fs.existsSync(path.join(expectedSparseCheckout, "other", "c.txt"))).toBe(false);

		const sparseTab = lastTabNew(shim.readLog());
		expect(sparseTab.folder).toBe(path.join(expectedSparseCheckout, "sub"));
		expect(sparseTab.argv).toContain(`AIRPORT_CONTROLLER_CHECKOUT=${expectedSparseCheckout}`);

		// Full checkout with untracked subfolder falls back to the checkout root while keeping place_key.
		shim.setSpaces([{ id: "sp-full", folder: untrackedSub, machine: null, active: true, tabs: [] }]);
		shim.setNextTerm("t11");
		shim.clearLog();
		const fullRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(fullRes.status).toBe(200);
		const fullOpened = await readJson<OpenTowerResponse>(fullRes);
		const fullTower = await getTower(srv.url, srv.humanToken, fullOpened.tower_id!);
		expect(fullTower.place_key).toBe(untrackedSub);
		expect(lastTabNew(shim.readLog()).folder).toBe(fullTower.controller_checkout_path!);
	});

	test("non-repository tower leaves controller_checkout_path null and omits AIRPORT_CONTROLLER_CHECKOUT", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const plainDir = path.join(realHome, "plain");
		fs.mkdirSync(plainDir, { recursive: true });
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: plainDir, machine: null, active: true, tabs: [] }], {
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

		const createRes = await postJson(`${srv.url}/api/v1/towers`, srv.humanToken, { place_key: plainDir });
		expect(createRes.status).toBe(201);
		const twId = (await readJson<{ id: string }>(createRes)).id;

		const openRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(openRes.status).toBe(200);

		const tower = await getTower(srv.url, srv.humanToken, twId);
		expect(tower.controller_checkout_path ?? null).toBeNull();
		const tab = lastTabNew(shim.readLog());
		expect(tab.folder).toBe(plainDir);
		expect(tab.argv.some(a => a.startsWith("AIRPORT_CONTROLLER_CHECKOUT="))).toBe(false);
	});

	test("own-shell relaunch runs cd into shell-quoted launch_dir and exports AIRPORT_CONTROLLER_CHECKOUT", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const repo = initGitRepo(path.join(realHome, "repo"));
		const spacedWt = path.join(realHome, "wt with spaces");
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

		await putPlace(srv.url, srv.humanToken, { folder: repo, worktree_folder: spacedWt });
		const opened = await readJson<OpenTowerResponse>(await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const twId = opened.tower_id!;
		const checkoutPath = path.join(spacedWt, `controller-${twId}`);

		const backdated = Date.now() - 20_000;
		const patchRes = await fetch(`${srv.url}/api/v1/towers/${twId}`, {
			method: "PATCH",
			headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
			body: JSON.stringify({ controller: { terminal: "t10", tab: "tb-tower", since: backdated, launched: backdated } }),
		});
		expect(patchRes.status).toBe(200);
		standIn.setTerminal({
			address: "t10",
			state: "live",
			pid: 42,
			status: null,
			foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo },
		});

		const relaunchRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(relaunchRes.status).toBe(200);
		const sendCall = standIn.rpcLog.find(c => c.method === "terminal.send");
		const sent = String(sendCall?.params.text ?? "");
		expect(sent.startsWith(`cd -- '${checkoutPath}' && env `)).toBe(true);
		expect(sent).toContain(`'AIRPORT_CONTROLLER_CHECKOUT=${checkoutPath}'`);

		const after = await getTower(srv.url, srv.humanToken, twId);
		expect(after.place_key).toBe(repo);
		expect(after.repo?.main).toBe(repo);
	});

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

		// Delete checkout directory from disk and close tab, then reopen: worktree is recreated.
		fs.rmSync(checkoutPath, { recursive: true, force: true });
		expect(fs.existsSync(checkoutPath)).toBe(false);
		shim.setSpaces([{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }]);
		shim.setNextTerm("t11");
		shim.clearLog();

		const reopened = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(reopened.status).toBe(200);
		expect(fs.statSync(path.join(checkoutPath, ".git")).isFile()).toBe(true);
		expect(runGit(checkoutPath, ["symbolic-ref", "-q", "HEAD"]).code).not.toBe(0);
		expect(lastTabNew(shim.readLog()).folder).toBe(checkoutPath);

		// Replace checkout with a plain non-worktree directory: reopen fails closed without deleting it.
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

		// Start repo A open and wait until it is blocked inside setup_command.
		const openAPromise = postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		await waitForFsCondition(realHome, () => fs.existsSync(enteredA), enteredA);

		// While repo A is blocked in setup_command, repo B opens and completes immediately.
		const openBRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {
			folder: repoB,
			restore: false,
		});
		expect(openBRes.status).toBe(200);
		const openB = await readJson<OpenTowerResponse>(openBRes);
		expect(openB.created).toBe(true);
		expect(openB.workspace_id).toBe("sp-b");

		// While repo A is still blocked in setup_command, end_tower for repo A's tower returns 200 immediately.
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

		// Release repo A's barrier: open_tower observes ended_at, removes fresh checkout, opens no tab, and returns 409.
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

		// Same-place concurrent opens serialize under place_lock: setup runs once and one tab is opened.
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
