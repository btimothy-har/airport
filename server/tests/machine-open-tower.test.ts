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
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

type OpenTowerResponse = components["schemas"]["OpenTowerResponse"];

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
});

describe("POST /api/v1/machine/towers/open — auth, validation, plain omp, and fresh tower", () => {
	test("enforces human-only auth, fails closed with 503 when disconnected, and rejects bad workspaces or missing folders", async () => {
		const home = mkHome();
		const srvOff = await startServer(home, { AIRPORT_HERDR_SOCKET: path.join(home, "missing.sock") });
		const twRes = await postJson(`${srvOff.url}/api/v1/towers`, srvOff.humanToken, { place_key: "/work/off" });
		expect(twRes.status).toBe(201);
		const twId = (await readJson<{ id: string }>(twRes)).id;
		const putFl = await fetch(`${srvOff.url}/api/v1/towers/${twId}/flights`, {
			method: "POST",
			headers: { authorization: `Bearer ${srvOff.humanToken}`, "content-type": "application/json" },
			body: JSON.stringify({
				callsign: "f1", title: "f1", charter: "c", terminal: "term-1", launched: 1000,
				repo: { key: "/work/off", label: "off", main: "/work/off" },
				copy: { kind: "full", path: "/work/off/wt", branch: "wt/f1", base: "main" },
			}),
		});
		expect(putFl.status).toBe(201);
		const fl = await readJson<{ id: string }>(putFl);
		const ctrl = await mintTokenFile(srvOff, {
			role: "controller",
			tower_id: twId,
			flight_id: null,
		});
		const pilot = await mintTokenFile(srvOff, {
			role: "pilot",
			tower_id: twId,
			flight_id: fl.id,
		});

		const unauth = await fetch(`${srvOff.url}/api/v1/machine/towers/open`, { method: "POST" });
		expect(unauth.status).toBe(401);
		expect((await postJson(`${srvOff.url}/api/v1/machine/towers/open`, ctrl.token, {})).status).toBe(403);
		expect((await postJson(`${srvOff.url}/api/v1/machine/towers/open`, pilot.token, {})).status).toBe(403);

		const disc = await postJson(`${srvOff.url}/api/v1/machine/towers/open`, srvOff.humanToken, {});
		expect(disc.status).toBe(503);
		// Bad or blank folder is rejected with 400 even when Herdr is disconnected (before feed check / lock).
		expect((await postJson(`${srvOff.url}/api/v1/machine/towers/open`, srvOff.humanToken, { folder: "" })).status).toBe(400);
		expect((await postJson(`${srvOff.url}/api/v1/machine/towers/open`, srvOff.humanToken, { folder: "   " })).status).toBe(400);
		expect((await postJson(`${srvOff.url}/api/v1/machine/towers/open`, srvOff.humanToken, { folder: "relative/dir" })).status).toBe(400);
		expect((await readJson<{ error: string }>(disc)).error).toBe("herdr_unavailable");

		const home2 = mkHome();
		const standIn = await startStandIn(home2, []);
		const shim = makeHerdrAppShim(home2, []);
		const srv = await startServer(home2, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(home2, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home2),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const noWs = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(noWs.status).toBe(400);
		expect((await readJson<{ message: string }>(noWs)).message).toBe("open tower needs a workspace");

		const relFolder = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { folder: "relative/dir" });
		expect(relFolder.status).toBe(400);

		const missingFolder = path.join(home2, "does-not-exist");
		const missingRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { folder: missingFolder });
		expect(missingRes.status).toBe(400);
		expect((await readJson<{ message: string }>(missingRes)).message).toContain("folder is not an existing directory");
		expect(shim.readLog().some(l => l.startsWith("do space.new"))).toBe(false);

		const filePath = path.join(home2, "not-a-dir");
		fs.writeFileSync(filePath, "hi");
		const fileRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { folder: filePath });
		expect(fileRes.status).toBe(400);
		expect(shim.readLog().some(l => l.startsWith("do space.new"))).toBe(false);

		shim.setSpaces([{ id: "sp-remote", folder: "/work/r", machine: "other-box", active: true, tabs: [] }]);
		const remote = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(remote.status).toBe(400);
		expect((await readJson<{ message: string }>(remote)).message).toBe("a workspace on another machine gets no tower");
	});

	test("opens a plain omp tab for a non-git folder without creating a tower or claim, and skips tab.new when already open", async () => {
		const home = mkHome();
		const plainDir = path.join(home, "plain");
		fs.mkdirSync(plainDir, { recursive: true });
		const realPlain = fs.realpathSync(plainDir);
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: realPlain, machine: null, active: true, tabs: [] }]);
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(home, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const res = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(res.status).toBe(200);
		const body = await readJson<OpenTowerResponse>(res);
		expect(body.plain_omp).toBe(true);
		expect(body.tower_id ?? null).toBeNull();
		expect(body.text).toBe(
			`${realPlain} is plain omp, not an airport: it is not in a git repository with a main checkout. Put it in a git repository to make it one. A plain omp session is open there.`,
		);
		expect(shim.readLog().some(l => l.startsWith("do tab.new"))).toBe(true);

		const towers = await readJson<{ towers: unknown[] }>(
			await fetch(`${srv.url}/api/v1/towers`, { headers: { authorization: `Bearer ${srv.humanToken}` } }),
		);
		expect(towers.towers).toEqual([]);

		shim.clearLog();
		const second = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(second.status).toBe(200);
		expect(shim.readLog().some(l => l.startsWith("do tab.new"))).toBe(false);

		const fakeHome = fs.realpathSync(home);
		shim.setSpaces([{ id: "sp-home", folder: fakeHome, machine: null, active: true, tabs: [] }]);
		shim.clearLog();
		const homeRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(homeRes.status).toBe(200);
		const homeTabNew = shim.readLog().find(l => l.startsWith("do tab.new"));
		expect(JSON.parse(homeTabNew!.slice("do tab.new ".length)).argv).toEqual(["omp", "--allow-home"]);
	});

	test("opens a fresh git repo tower with tw_<16 hex> id, matching folder claim, role, labels, single pane, and focus", async () => {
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

		const res = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(res.status).toBe(200);
		const body = await readJson<OpenTowerResponse>(res);
		expect(body.created).toBe(true);
		expect(body.plain_omp).toBe(false);
		expect(body.workspace_id).toBe("sp1");
		expect(body.terminal).toBe("t10");
		expect(body.text).toBe("");
		expect(body.tower_id).toMatch(/^tw_[0-9a-f]{16}$/);

		const twId = body.tower_id!;
		expect(fs.existsSync(path.join(airportHome, "spaces", twId, "controller.md"))).toBe(true);
		const tokenLink = path.join(airportHome, "spaces", twId, "controller.token");
		expect(fs.lstatSync(tokenLink).isSymbolicLink()).toBe(true);
		const linkTarget = fs.readlinkSync(tokenLink);
		const mintedTokenId = path.basename(linkTarget).replace(/\.tok$/, "");

		const claims = (await readJson<{ claims: Array<{ tower_id: string; token_id: string }> }>(
			await fetch(`${srv.url}/api/v1/folder-claims`, { headers: { authorization: `Bearer ${srv.humanToken}` } }),
		)).claims;
		expect(claims).toHaveLength(1);
		expect(claims[0]?.tower_id).toBe(twId);
		expect(claims[0]?.token_id).toBe(mintedTokenId);

		const log = shim.readLog();
		const tabNewIdx = log.findIndex(l => l.startsWith("do tab.new"));
		const tabMoveIdx = log.findIndex(l => l.startsWith("do tab.move"));
		const focusIdx = log.findIndex(l => l.startsWith("do pane.focus"));
		expect(tabNewIdx).toBeGreaterThanOrEqual(0);
		expect(tabMoveIdx).toBeGreaterThan(tabNewIdx);
		expect(log.some(l => l.startsWith("do pane.split"))).toBe(false);
		expect(focusIdx).toBeGreaterThan(tabMoveIdx);

		const state = JSON.parse(await Bun.file(shim.statePath).text()) as {
			spaces: Array<{ id: string; tabs: Array<{ name: string; terminals: Array<{ terminal: string; pane: string }> }> }>;
		};
		const sp1 = state.spaces.find(s => s.id === "sp1");
		expect(sp1?.tabs).toHaveLength(1);
		expect(sp1?.tabs[0]?.name).toBe("tower");
		expect(sp1?.tabs[0]?.terminals).toEqual([{ terminal: "t10", pane: "p-t10" }]);
		const labelCall = standIn.rpcLog.find(c => c.method === "terminal.label");
		expect(labelCall?.params).toEqual({ terminal: "t10", labels: { "airport.tower": twId, "airport.role": "controller" } });
	});
});
