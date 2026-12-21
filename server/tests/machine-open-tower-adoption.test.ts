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

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
});

describe("POST /api/v1/machine/towers/open — split retry, adoption negatives/rollback, and misc guards", () => {
	test("retry after failed pane.split makes only companion split with no second tab (row a)", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], { newTabTerminal: "t10" });
		shim.setFailPaneSplit(true);
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(home, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const first = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(first.status).toBe(502);
		expect(shim.readLog().filter(l => l.startsWith("do tab.new"))).toHaveLength(1);

		standIn.setTerminal({ address: "t10", state: "live", status: { app: "omp", state: "idle" } });
		shim.setFailPaneSplit(false);
		shim.clearLog();

		const retry = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(retry.status).toBe(200);
		const body = await readJson<OpenTowerResponse>(retry);
		expect(body.created).toBe(false);
		expect(body.terminal).toBe("t10");
		const log = shim.readLog();
		expect(log.some(l => l.startsWith("do tab.new"))).toBe(false);
		expect(log.some(l => l.startsWith("do pane.split"))).toBe(true);
		expect(log.some(l => l.startsWith("do pane.focus"))).toBe(true);
	});

	test("adoption rejects wrong-marker/wrong-tab-name, stops on unreadable terminal, and rolls back on write_role failure (rows b, c)", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const airportHome = path.join(home, "ap");
		const standIn = await startStandIn(home, [
			{ address: "t-plain", state: "live", argv: ["zsh"], cwd: repo },
			{ address: "t-unreadable", state: "live", argv: ["omp"], cwd: repo },
		]);
		const shim = makeHerdrAppShim(home, [], { newTabTerminal: "t-fresh" });
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: airportHome,
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();
		const auth = { authorization: `Bearer ${srv.humanToken}` };

		const negTower = await readJson<{ id: string }>(
			await postJson(`${srv.url}/api/v1/towers`, srv.humanToken, { place_key: repo, place_path: repo }),
		);
		const rolePath = path.join(airportHome, "spaces", negTower.id, "controller.md");
		standIn.setTerminal({ address: "t-other-tab", state: "live", argv: ["omp", `--system-prompt-template=${rolePath}`], cwd: repo });

		// Unreadable terminal in a `tower` tab stops the open without making a second tab.
		shim.setSpaces([
			{ id: "sp1", folder: repo, machine: null, active: true, tabs: [{ id: "tb-tower", name: "tower", terminals: [{ terminal: "t-unreadable", pane: "p-u" }] }] },
		]);
		standIn.setFailGet("t-unreadable");
		const unreadable = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		const unreadableBody = await readJson<{ error: string; message: string }>(unreadable);
		expect(unreadable.status).toBe(502);
		expect(unreadableBody.message).toContain("cannot read t-unreadable");
		expect(shim.readLog().some(l => l.startsWith("do tab.new"))).toBe(false);
		standIn.setFailGet(null);

		// Tab named `tower` without marker + marker in non-`tower` tab -> neither adopted; opens fresh tab.
		shim.setSpaces([
			{
				id: "sp1",
				folder: repo,
				machine: null,
				active: true,
				tabs: [
					{ id: "tb-tower", name: "tower", terminals: [{ terminal: "t-plain", pane: "p-plain" }] },
					{ id: "tb-other", name: "work", terminals: [{ terminal: "t-other-tab", pane: "p-other" }] },
				],
			},
		]);
		shim.clearLog();
		const opened = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(opened.status).toBe(200);
		const body = await readJson<OpenTowerResponse>(opened);
		expect(body.created).toBe(true);
		expect(body.terminal).toBe("t-fresh");

		// Failed write_role on adopt path rolls back newly minted token, symlink, and claim (row c).
		const repoAdopt = initGitRepo(path.join(home, "repo-adopt"));
		const adoptTower = await readJson<{ id: string }>(
			await postJson(`${srv.url}/api/v1/towers`, srv.humanToken, { place_key: repoAdopt, place_path: repoAdopt }),
		);
		const adoptRole = path.join(airportHome, "spaces", adoptTower.id, "controller.md");
		standIn.setTerminal({ address: "t-adopt", state: "live", argv: ["omp", `--system-prompt-template=${adoptRole}`], cwd: repoAdopt });
		shim.setSpaces([
			{ id: "sp-adopt", folder: repoAdopt, machine: null, active: true, tabs: [{ id: "tb-a", name: "tower", terminals: [{ terminal: "t-adopt", pane: "p-a" }] }] },
		]);
		fs.unlinkSync(path.join(home, "install", "prompts/templates/CONTROLLER_TEMPLATE.md"));
		const failAdopt = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(failAdopt.status).toBe(500);
		const claims = (await readJson<{ claims: Array<{ tower_id: string }> }>(await fetch(`${srv.url}/api/v1/folder-claims`, { headers: auth }))).claims;
		expect(claims.some(c => c.tower_id === adoptTower.id)).toBe(false);
		expect(fs.existsSync(path.join(airportHome, "spaces", adoptTower.id, "controller.token"))).toBe(false);
		const tokens = (await readJson<{ tokens: Array<{ tower_id?: string | null }> }>(await fetch(`${srv.url}/api/v1/tokens`, { headers: auth }))).tokens;
		expect(tokens.some(t => t.tower_id === adoptTower.id)).toBe(false);
	});

	test("replaces dangling token link, refuses and rolls back on label failure, resyncs tab id, remakes closed tab only with restore, and surfaces pane.focus error (row i)", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const airportHome = path.join(home, "ap");
		const standIn = await startStandIn(home, []);
		standIn.setFailLabel(true);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], { newTabTerminal: "t10" });
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: airportHome,
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();
		const auth = { authorization: `Bearer ${srv.humanToken}` };

		// Pre-create tower with dangling controller.token symlink; failed label write refuses open, closes tab, and rolls back claim/token.
		const dangTower = await readJson<{ id: string }>(
			await postJson(`${srv.url}/api/v1/towers`, srv.humanToken, { place_key: repo, place_path: repo }),
		);
		const link = path.join(airportHome, "spaces", dangTower.id, "controller.token");
		fs.mkdirSync(path.dirname(link), { recursive: true });
		fs.symlinkSync(path.join(home, "nonexistent.tok"), link);

		const failedOpen = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(failedOpen.status).toBe(502);
		expect((await readJson<{ message: string }>(failedOpen)).message).toContain("could not label controller terminal t10");
		const closeLine = shim.readLog().find(l => l.startsWith("do tab.close"));
		expect(closeLine).toBeDefined();
		expect(JSON.parse(closeLine!.slice("do tab.close ".length))).toEqual({ id: "tb-tower", confirmed: true });
		const twAfterLabelFail = await readJson<{ controller?: unknown | null }>(await fetch(`${srv.url}/api/v1/towers/${dangTower.id}`, { headers: auth }));
		expect(twAfterLabelFail.controller ?? null).toBeNull();
		const tokensAfterFail = (await readJson<{ tokens: Array<{ tower_id?: string | null }> }>(await fetch(`${srv.url}/api/v1/tokens`, { headers: auth }))).tokens;
		expect(tokensAfterFail.some(t => t.tower_id === dangTower.id)).toBe(false);

		// Once label writes succeed, a later open succeeds and replaces the dangling token link.
		standIn.setFailLabel(false);
		const opened = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(opened.status).toBe(200);
		expect(fs.existsSync(fs.readlinkSync(link))).toBe(true);

		// Stale tab id is resynced on restore without hand-injecting labels (uses labels stamped by open).
		await standIn.syncSnapshot([{ address: "t10", state: "live", status: { app: "omp", state: "idle" } }], 2);
		shim.setSpaces([
			{ id: "sp1", folder: repo, machine: null, active: true, tabs: [{ id: "tb-renamed", name: "tower", terminals: [{ terminal: "t10", pane: "p-t10" }, { terminal: "t-comp", pane: "p-comp" }] }] },
		]);
		expect((await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true })).status).toBe(200);
		const twAfterSync = await readJson<{ controller?: { tab: string } | null }>(await fetch(`${srv.url}/api/v1/towers/${dangTower.id}`, { headers: auth }));
		expect(twAfterSync.controller?.tab).toBe("tb-renamed");

		// pane.focus failure is surfaced as 502 with its error text.
		shim.setFailPaneFocus(true);
		const focusFail = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		const focusFailBody = await readJson<{ error: string; message: string }>(focusFail);
		expect(focusFail.status).toBe(502);
		expect(focusFailBody.message).toContain("pane.focus refused");
		shim.setFailPaneFocus(false);

		// Closed tower tab: restore=false keeps it closed (no tab.new) and fails with the missing-tab message; restore=true remakes it once in recorded folder.
		shim.setSpaces([{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }]);
		shim.clearLog();
		const keptClosed = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: false });
		const keptClosedBody = await readJson<{ error: string; message: string }>(keptClosed);
		expect(keptClosed.status).toBe(502);
		expect(keptClosedBody.message).toBe("tower tab tb-renamed does not list controller terminal t10");
		expect(shim.readLog().some(l => l.startsWith("do tab.new"))).toBe(false);

		shim.setNextTerm("t11");
		shim.clearLog();
		const remade = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(remade.status).toBe(200);
		const remadeBody = await readJson<OpenTowerResponse>(remade);
		expect(remadeBody.created).toBe(true);
		expect(remadeBody.terminal).toBe("t11");
		const tabNewLine = shim.readLog().find(l => l.startsWith("do tab.new"))!;
		expect(JSON.parse(tabNewLine.slice("do tab.new ".length)).folder).toBe(repo);
	});

	test("adopts and re-stamps an unlabelled live stored controller running the tower role without opening a second tab", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const airportHome = path.join(home, "ap");
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], { newTabTerminal: "t10" });
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: airportHome,
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();
		const opened = await readJson<OpenTowerResponse>(await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const twId = opened.tower_id!;
		const rolePath = path.join(airportHome, "spaces", twId, "controller.md");

		// Strip labels from t10 while it is still live and running the controller role, and keep t-companion readable.
		await standIn.syncSnapshot(
			[
				{ address: "t10", state: "live", labels: {}, argv: ["omp", `--system-prompt-template=${rolePath}`], cwd: repo },
				{ address: "t-companion", state: "live", labels: {}, argv: ["zsh"], cwd: repo },
			],
			2,
		);
		shim.clearLog();
		const labelsBefore = standIn.rpcLog.filter(c => c.method === "terminal.label").length;

		const res = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(res.status).toBe(200);
		const body = await readJson<OpenTowerResponse>(res);
		expect(body.created).toBe(false);
		expect(body.terminal).toBe("t10");
		expect(shim.readLog().some(l => l.startsWith("do tab.new"))).toBe(false);
		const labelCalls = standIn.rpcLog.filter(c => c.method === "terminal.label");
		expect(labelCalls.length).toBe(labelsBefore + 1);
		expect(labelCalls.at(-1)?.params).toEqual({ terminal: "t10", labels: { "airport.tower": twId, "airport.role": "controller" } });
	});
});
