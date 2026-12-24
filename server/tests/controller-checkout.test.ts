import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import {
	type AppSpaceFixture, type StandInTerm, cleanupStandIns, initGitRepo,
	makeHerdrAppShim, makeInstallDir, postJson, readJson, startStandIn,
} from "../../testing/open-tower-standin.ts";
import { cleanupTestServers, mkHome, startServer } from "../../testing/server.ts";

type OpenTowerResponse = components["schemas"]["OpenTowerResponse"];
type TowerView = components["schemas"]["TowerView"];

const GIT_ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
const space = (id: string, folder: string): AppSpaceFixture => ({ id, folder, machine: null, active: true, tabs: [] });
const mkDir = () => { const home = mkHome(); return { home, realHome: fs.realpathSync(home) }; };

const runGit = (cwd: string, args: string[]) => {
	const r = Bun.spawnSync(["git", ...args], { cwd, env: GIT_ENV, stdin: "ignore" });
	return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
};
const git = (cwd: string, args: string[]) => {
	const r = runGit(cwd, args);
	if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed (${r.code}): ${r.err}`);
	return r.out;
};
const tabNews = (log: string[]) => log.filter(l => l.startsWith("do tab.new ")).map(l => {
	const r = JSON.parse(l.slice("do tab.new ".length)) as Record<string, unknown>;
	return { space: String(r.space ?? ""), folder: String(r.folder ?? ""), argv: Array.isArray(r.argv) ? r.argv.map(String) : [] };
});
function waitForFs(dir: string, pred: () => boolean): Promise<void> {
	if (pred()) return Promise.resolve();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	let done = false;
	const stop = (err?: unknown) => { if (!done) { done = true; w.close(); err !== undefined ? reject(err) : resolve(); } };
	const check = () => { try { if (pred()) stop(); } catch (e) { stop(e); } };
	const w = fs.watch(dir, check);
	w.on("error", stop);
	check();
	return promise;
}
async function startRig(spaces: AppSpaceFixture[], opts?: { home?: string; terms?: StandInTerm[]; newTabTerminal?: string; newSpaceId?: string }) {
	const home = opts?.home ?? mkHome();
	const realHome = fs.realpathSync(home);
	const standIn = await startStandIn(home, opts?.terms ?? []);
	const shim = makeHerdrAppShim(home, spaces, { newTabTerminal: opts?.newTabTerminal ?? "t10", newSpaceId: opts?.newSpaceId });
	const srv = await startServer(home, {
		AIRPORT_HERDR_SOCKET: standIn.sockPath, AIRPORT_HOME: path.join(realHome, "ap"),
		AIRPORT_INSTALL_DIR: makeInstallDir(home), HOME: realHome, PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
	});
	await standIn.waitConnected();
	const req = (method: string, p: string, body?: unknown) => fetch(`${srv.url}/api/v1${p}`, {
		method, body: body === undefined ? undefined : JSON.stringify(body),
		headers: { authorization: `Bearer ${srv.humanToken}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
	});
	const open = (body: Record<string, unknown> = {}) => postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, body);
	const putPlace = async (body: { folder: string; worktree_folder?: string; setup_command?: string }) => {
		const res = await req("PUT", "/places", body);
		expect(res.status, await res.clone().text()).toBe(200);
	};
	const getTower = async (id: string) => {
		const res = await req("GET", `/towers/${id}`);
		expect(res.status).toBe(200);
		return readJson<TowerView>(res);
	};
	return { standIn, shim, srv, req, open, putPlace, getTower };
}

afterEach(async () => { await cleanupTestServers(); await cleanupStandIns(); });

describe("controller detached checkout through open_tower", () => {
	test("opens detached worktree at <root>/controller-<id>, persists path, and resolves nested and fallback cwds", async () => {
		const { home, realHome } = mkDir();
		const repo = initGitRepo(path.join(realHome, "alpha"));
		fs.mkdirSync(path.join(repo, "web"), { recursive: true });
		fs.writeFileSync(path.join(repo, "web", "index.ts"), "export {};\n");
		git(repo, ["add", "."]);
		git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "web"]);
		const headSha = git(repo, ["rev-parse", "HEAD"]);
		const refsBefore = git(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
		const untrackedSub = path.join(repo, "scratch");
		fs.mkdirSync(untrackedSub, { recursive: true });
		const customWt = path.join(realHome, "custom-wt");
		const { shim, open, putPlace, getTower } = await startRig([space("sp-root", repo)], { home });
		const cases = [
			{ id: "sp-root", term: "t10", folder: repo, wtRoot: path.join(realHome, ".airport", "wt", "alpha"), sub: "" },
			{ id: "sp-sub", term: "t11", folder: path.join(repo, "web"), wtRoot: customWt, sub: "web" },
			{ id: "sp-miss", term: "t12", folder: untrackedSub, wtRoot: customWt, sub: "" },
		];
		for (const c of cases) {
			if (c.id === "sp-sub") await putPlace({ folder: repo, worktree_folder: customWt });
			shim.setSpaces([space(c.id, c.folder)]);
			shim.setNextTerm(c.term);
			shim.clearLog();
			const res = await open();
			expect(res.status).toBe(200);
			const twId = (await readJson<OpenTowerResponse>(res)).tower_id!;
			const expected = path.join(c.wtRoot, `controller-${twId}`);
			expect(await getTower(twId)).toMatchObject({ controller_checkout_path: expected, place_key: c.folder, repo: { main: repo } });
			expect(fs.statSync(path.join(expected, ".git")).isFile()).toBe(true);
			expect(git(expected, ["rev-parse", "HEAD"])).toBe(headSha);
			expect(runGit(expected, ["symbolic-ref", "-q", "HEAD"]).code).not.toBe(0);
			const tabs = tabNews(shim.readLog());
			expect(tabs).toHaveLength(1);
			expect(tabs[0]!.folder).toBe(c.sub ? path.join(expected, c.sub) : expected);
			expect(tabs[0]!.argv).toContain(`AIRPORT_CONTROLLER_CHECKOUT=${expected}`);
		}
		expect(git(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])).toBe(refsBefore);
	});

	test("non-repo tower uses null checkout and bare ownShell relaunch; repo tower uses shell-quoted cd and env", async () => {
		const { home, realHome } = mkDir();
		const plainDir = path.join(realHome, "plain");
		fs.mkdirSync(plainDir, { recursive: true });
		const repo = initGitRepo(path.join(realHome, "repo"));
		const spacedWt = path.join(realHome, "wt with spaces");
		const { standIn, shim, req, open, putPlace, getTower } = await startRig([space("sp-plain", plainDir)], { home });
		const relaunchZsh = async (id: string, terminal: string, cwd: string) => {
			const t = Date.now() - 20_000;
			expect((await req("PATCH", `/towers/${id}`, { controller: { terminal, tab: "tb-tower", since: t, launched: t } })).status).toBe(200);
			standIn.setTerminal({ address: terminal, state: "live", pid: 42, status: null, foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd } });
			expect((await open({ restore: true })).status).toBe(200);
			return String(standIn.rpcLog.filter(c => c.method === "terminal.send").at(-1)?.params.text ?? "");
		};
		const created = await req("POST", "/towers", { place_key: plainDir });
		expect(created.status).toBe(201);
		const plainId = (await readJson<{ id: string }>(created)).id;
		expect((await open()).status).toBe(200);
		expect((await getTower(plainId)).controller_checkout_path ?? null).toBeNull();
		const plainTab = tabNews(shim.readLog()).at(-1)!;
		expect(plainTab.folder).toBe(plainDir);
		expect(plainTab.argv.some(a => a.startsWith("AIRPORT_CONTROLLER_CHECKOUT="))).toBe(false);
		const plainSent = await relaunchZsh(plainId, "t10", plainDir);
		expect(plainSent.startsWith("env ")).toBe(true);
		expect(plainSent.startsWith("cd --")).toBe(false);
		expect(plainSent).not.toContain("AIRPORT_CONTROLLER_CHECKOUT");

		await putPlace({ folder: repo, worktree_folder: spacedWt });
		shim.setSpaces([space("sp-repo", repo)]);
		shim.setNextTerm("t11");
		const repoId = (await readJson<OpenTowerResponse>(await open())).tower_id!;
		const checkout = path.join(spacedWt, `controller-${repoId}`);
		const repoSent = await relaunchZsh(repoId, "t11", repo);
		expect(repoSent.startsWith(`cd -- '${checkout}' && env `)).toBe(true);
		expect(repoSent).toContain(`'AIRPORT_CONTROLLER_CHECKOUT=${checkout}'`);
		expect(await getTower(repoId)).toMatchObject({ place_key: repo, repo: { main: repo } });
	});

	test("focus-only succeeds with deleted or broken checkout without waiting; broken origin fresh open returns 502 worktree_failed", async () => {
		const { home, realHome } = mkDir();
		const repo = initGitRepo(path.join(realHome, "focus"));
		const broken = initGitRepo(path.join(realHome, "broken-origin"));
		git(broken, ["remote", "add", "origin", "file:///nonexistent-remote-path"]);
		const { standIn, shim, open, putPlace, getTower } = await startRig([space("sp-focus", repo)], { home });
		const twId = (await readJson<OpenTowerResponse>(await open())).tower_id!;
		const checkout = (await getTower(twId)).controller_checkout_path!;
		standIn.setTerminal({ address: "t10", state: "live", labels: { "airport.tower": twId, "airport.role": "controller" }, status: { app: "omp", state: "idle" } });
		await putPlace({ folder: repo, setup_command: "exit 1" });
		for (const kind of ["deleted", "broken"] as const) {
			if (kind === "deleted") fs.rmSync(checkout, { recursive: true, force: true });
			else { fs.mkdirSync(checkout, { recursive: true }); fs.writeFileSync(path.join(checkout, "stray.txt"), "keep"); }
			shim.clearLog();
			const res = await open({ restore: true });
			expect(res.status).toBe(200);
			expect(await readJson<OpenTowerResponse>(res)).toMatchObject({ tower_id: twId, created: false });
			expect(shim.readLog().some(l => l.startsWith("do pane.focus "))).toBe(true);
			expect(tabNews(shim.readLog())).toHaveLength(0);
			if (kind === "deleted") expect(fs.existsSync(checkout)).toBe(false);
		}
		expect(fs.readFileSync(path.join(checkout, "stray.txt"), "utf8")).toBe("keep");
		shim.setSpaces([space("sp-broken", broken)]);
		shim.clearLog();
		const failRes = await open();
		expect(failRes.status).toBe(502);
		const err = await readJson<{ error: string; message: string }>(failRes);
		expect(err.error).toBe("worktree_failed");
		expect(err.message).toContain("could not make the controller's checkout:");
		expect(err.message).toContain("fix it and open the tower again");
		const wtParent = path.join(realHome, ".airport", "wt", "broken-origin");
		expect(fs.existsSync(wtParent) ? fs.readdirSync(wtParent) : []).toEqual([]);
		expect(tabNews(shim.readLog())).toHaveLength(0);
	});

	test("blocked setup_command for A does not block B or ending A, and A aborts and cleans up without a tab", async () => {
		const { home, realHome } = mkDir();
		const repoA = initGitRepo(path.join(realHome, "repo-a"));
		const repoB = initGitRepo(path.join(realHome, "repo-b"));
		const [enteredA, releaseA] = [path.join(realHome, "setup-a.entered"), path.join(realHome, "setup-a.release")];
		const { shim, req, open, putPlace } = await startRig([space("sp-a", repoA)], { home, newTabTerminal: "t-b", newSpaceId: "sp-b" });
		await putPlace({ folder: repoA, setup_command: `touch "${enteredA}" && while [ ! -f "${releaseA}" ]; do sleep 0.02; done` });
		const openA = open();
		let twAId = "";
		try {
			await waitForFs(realHome, () => fs.existsSync(enteredA));
			const openB = await open({ folder: repoB, restore: false });
			expect(openB.status).toBe(200);
			expect(await readJson<OpenTowerResponse>(openB)).toMatchObject({ created: true, workspace_id: "sp-b" });
			const { towers } = await readJson<{ towers: Array<{ id: string }> }>(await req("GET", `/towers?place_key=${encodeURIComponent(repoA)}`));
			expect(towers).toHaveLength(1);
			twAId = towers[0]!.id;
			const endA = await req("POST", `/towers/${twAId}/end`, {});
			expect(endA.status).toBe(200);
			expect((await readJson<{ ended: boolean }>(endA)).ended).toBe(true);
		} finally { fs.writeFileSync(releaseA, "go"); }
		expect((await openA).status).toBe(409);
		expect(fs.existsSync(path.join(realHome, ".airport", "wt", "repo-a", `controller-${twAId}`))).toBe(false);
		expect(git(repoA, ["worktree", "list", "--porcelain"])).not.toContain(`controller-${twAId}`);
		expect(tabNews(shim.readLog()).map(t => t.space)).toEqual(["sp-b"]);
	}, 20_000);

	test("concurrent active open and explicit folder choose for the same place serialize under place_lock", async () => {
		const { home, realHome } = mkDir();
		const repo = initGitRepo(path.join(realHome, "repo-same"));
		const [entered, release, countFile] = ["entered", "release", "count"].map(s => path.join(realHome, `setup-same.${s}`)) as [string, string, string];
		const { shim, req, open, putPlace } = await startRig([space("sp-1", repo)], {
			home, terms: [{ address: "t-1", state: "live", status: { app: "omp", state: "idle" } }], newTabTerminal: "t-1", newSpaceId: "sp-2",
		});
		await putPlace({ folder: repo, setup_command: `echo ran >> "${countFile}" && touch "${entered}" && while [ ! -f "${release}" ]; do sleep 0.02; done` });
		const first = open();
		let second: Promise<Response>;
		let choose: Promise<Response>;
		try {
			await waitForFs(realHome, () => fs.existsSync(entered));
			const lsBefore = shim.readLog().filter(l => l === "ls").length;
			second = open();
			await waitForFs(realHome, () => shim.readLog().filter(l => l === "ls").length > lsBefore);
			let chooseSettled = false;
			choose = open({ folder: repo, restore: false }).then(r => { chooseSettled = true; return r; });
			for (let i = 0; i < 3; i++) expect((await req("GET", "/towers")).status).toBe(200);
			expect(chooseSettled).toBe(false);
			expect(shim.readLog().filter(l => l.startsWith("do space.new "))).toHaveLength(0);
		} finally { fs.writeFileSync(release, "go"); }
		const [res1, res2, resChoose] = await Promise.all([first, second, choose]);
		expect([res1.status, res2.status, resChoose.status]).toEqual([200, 200, 409]);
		const [b1, b2] = [await readJson<OpenTowerResponse>(res1), await readJson<OpenTowerResponse>(res2)];
		expect(b1.tower_id).toBe(b2.tower_id);
		expect([b1.created, b2.created].sort()).toEqual([false, true]);
		expect((await readJson<{ error: string }>(resChoose)).error).toBe("folder_claimed");
		expect(fs.readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(1);
		expect(tabNews(shim.readLog()).map(t => t.space)).toEqual(["sp-1"]);
		expect(shim.readLog().filter(l => l.startsWith("do space.new "))).toHaveLength(0);
		expect(fs.readdirSync(path.join(realHome, ".airport", "wt", "repo-same"))).toHaveLength(1);
	}, 20_000);
});
