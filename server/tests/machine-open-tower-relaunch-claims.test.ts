import { Database } from "bun:sqlite";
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

describe("POST /api/v1/machine/towers/open — relaunch errors/claims, argv/env, reattach refill, and cwd preference", () => {
	test("failed terminal.send leaves launched unchanged, and relaunch is refused when another live workspace holds the folder (rows d, e)", async () => {
		const home = mkHome();
		const repo = fs.realpathSync(initGitRepo(path.join(home, "repo")));
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], { newTabTerminal: "t10" });
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(home, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();
		const auth = { authorization: `Bearer ${srv.humanToken}` };

		const opened = await readJson<OpenTowerResponse>(await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const twId = opened.tower_id!;
		const backdated = Date.now() - 20_000;
		expect((await fetch(`${srv.url}/api/v1/towers/${twId}`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ controller: { terminal: "t10", tab: "tb-tower", since: backdated, launched: backdated } }),
		})).status).toBe(200);

		standIn.setTerminal({ address: "t10", state: "live", pid: 42, status: null, foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo } });

		// Row d: failed terminal.send surfaces 502 and leaves launched unchanged.
		standIn.setFailSend(true);
		const sendFail = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		const sendFailBody = await readJson<{ error: string; message: string }>(sendFail);
		expect(sendFail.status).toBe(502);
		expect(sendFailBody.message).toContain("send refused");
		const twAfterFail = await readJson<{ controller?: { launched: number } | null }>(await fetch(`${srv.url}/api/v1/towers/${twId}`, { headers: auth }));
		expect(twAfterFail.controller?.launched).toBe(backdated);
		standIn.setFailSend(false);

		// Row e: another live workspace holds the folder -> relaunch refused with 409 folder_claimed and zero new terminal.send.
		const rival = await readJson<{ id: string }>(
			await postJson(`${srv.url}/api/v1/towers`, srv.humanToken, { place_key: "/other", workspace_id: "sp-rival" }),
		);
		const rivalTok = await mintTokenFile(srv, { role: "controller", tower_id: rival.id, flight_id: null });
		expect((await fetch(`${srv.url}/api/v1/towers/${rival.id}`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ controller: { terminal: "t-rival", tab: "tb-r", since: backdated, launched: backdated } }),
		})).status).toBe(200);
		standIn.setTerminal({ address: "t-rival", state: "live", labels: { "airport.tower": rival.id, "airport.role": "controller" } });
		const db = new Database(path.join(home, "airport.db"));
		db.run("DELETE FROM folder_claims WHERE tower_id = ?", [twId]);
		db.run("INSERT INTO folder_claims (place_key, tower_id, token_id, claimed_at) VALUES (?, ?, ?, ?)", [repo, rival.id, rivalTok.tokenId, Date.now()]);
		db.close();
		await Bun.sleep(100);
		const sendsBefore = standIn.rpcLog.filter(c => c.method === "terminal.send").length;
		const refused = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		const refBody = await readJson<{ error: string; message: string }>(refused);
		expect(refused.status, JSON.stringify(refBody)).toBe(409);
		expect(refBody.error).toBe("folder_claimed");
		expect(refBody.message).toContain("workspace sp-rival");
		expect(standIn.rpcLog.filter(c => c.method === "terminal.send").length).toBe(sendsBefore);
		// Once the rival terminal finishes and its claim ages past the in-flight window, relaunch releases the stale claim and sends the command.
		standIn.setTerminal({ address: "t-rival", state: "finished" });
		const db2 = new Database(path.join(home, "airport.db"));
		db2.run("UPDATE folder_claims SET claimed_at = ? WHERE tower_id = ?", [Date.now() - 120_000, rival.id]);
		db2.close();
		await Bun.sleep(100);
		const relaunched = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(relaunched.status).toBe(200);
		expect(standIn.rpcLog.filter(c => c.method === "terminal.send").length).toBe(sendsBefore + 1);
	});
	test("verifies tab.new controller argv/env, --allow-home on symlinked home, reattach folder/repo refill, and terminal cwd preference (rows g, j, k)", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const repo = initGitRepo(path.join(realHome, "repo"));
		const airportHome = path.join(realHome, "ap");
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], { newTabTerminal: "t10" });
		const installDir = makeInstallDir(home);
		fs.writeFileSync(path.join(installDir, "prompts/templates/FLIGHT_TEMPLATE.md"), "Role {{flight}} in {{tower}}");
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: airportHome,
			AIRPORT_INSTALL_DIR: installDir,
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();
		const auth = { authorization: `Bearer ${srv.humanToken}` };

		// Row g: inspect exact argv/env passed to do tab.new (with server.url file present).
		const res = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(res.status).toBe(200);
		const body = await readJson<OpenTowerResponse>(res);
		const twId = body.tower_id!;
		const tabNewPayload = JSON.parse(shim.readLog().find(l => l.startsWith("do tab.new"))!.slice("do tab.new ".length)) as { argv: string[]; folder: string };
		const expectedLink = path.join(airportHome, "spaces", twId, "controller.token");
		expect(tabNewPayload.argv[0]).toBe("env");
		expect(tabNewPayload.argv[1]).toBe("-u");
		expect(tabNewPayload.argv[2]).toBe("AIRPORT_ADMIN_TOKEN_FILE");
		expect(tabNewPayload.argv.some(a => a.startsWith("AIRPORT_SERVER_URL_FILE=") || a.startsWith("AIRPORT_SERVER_URL="))).toBe(true);
		expect(tabNewPayload.argv).toContain(`AIRPORT_TOKEN_FILE=${expectedLink}`);
		expect(tabNewPayload.argv).toContain("AIRPORT_ROLE=controller");
		expect(tabNewPayload.argv).toContain(`AIRPORT_SPACE=${twId}`);
		expect(tabNewPayload.argv).toContain("--continue");
		expect(tabNewPayload.argv).not.toContain("--allow-home");

		// Row g: symlinked home folder passes --allow-home in controller argv for a non-repo tower at home.
		const homePlain = path.join(realHome, "user-home-plain");
		fs.mkdirSync(homePlain, { recursive: true });
		const homeLink = path.join(realHome, "home-symlink");
		fs.symlinkSync(homePlain, homeLink);
		const home2 = mkHome();
		const standIn2 = await startStandIn(home2, []);
		const shim2 = makeHerdrAppShim(home2, [{ id: "sp-h", folder: homeLink, machine: null, active: true, tabs: [] }], { newTabTerminal: "t-h" });
		const srv2 = await startServer(home2, {
			AIRPORT_HERDR_SOCKET: standIn2.sockPath,
			AIRPORT_HOME: path.join(home2, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home2),
			HOME: homeLink,
			PATH: `${shim2.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn2.waitConnected();
		expect((await postJson(`${srv2.url}/api/v1/towers`, srv2.humanToken, { place_key: fs.realpathSync(homeLink) })).status).toBe(201);
		fs.unlinkSync(path.join(home2, "server.url"));
		expect((await postJson(`${srv2.url}/api/v1/machine/towers/open`, srv2.humanToken, {})).status).toBe(200);
		const homePayload: { argv: string[] } = JSON.parse(shim2.readLog().find(l => l.startsWith("do tab.new"))!.slice("do tab.new ".length));
		expect(homePayload.argv).toContain("--allow-home");
		// Without server.url file in home2, argv uses AIRPORT_SERVER_URL= instead of AIRPORT_SERVER_URL_FILE=.
		expect(homePayload.argv.some(a => a.startsWith("AIRPORT_SERVER_URL="))).toBe(true);
		// Row j: reattach keeps folder and repo fixed as created (no repo re-resolution on reopen).
		const repoRefill = initGitRepo(path.join(realHome, "repo-refill"));
		const refillTower = await readJson<{ id: string }>(
			await postJson(`${srv.url}/api/v1/towers`, srv.humanToken, { place_key: repoRefill }),
		);
		shim.setSpaces([{ id: "sp-refill", folder: repoRefill, machine: null, active: true, tabs: [] }]);
		shim.setNextTerm("t-refill");
		expect((await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {})).status).toBe(200);
		const refilled = await readJson<{ place_key?: string | null; repo?: { main: string; key: string } | null }>(
			await fetch(`${srv.url}/api/v1/towers/${refillTower.id}`, { headers: auth }),
		);
		expect(refilled.place_key).toBe(repoRefill);
		expect(refilled.repo).toBeNull();
		const repoFg = initGitRepo(path.join(realHome, "repo-fg"));
		const repoCwd = initGitRepo(path.join(realHome, "repo-cwd"));
		const repoSpace1 = initGitRepo(path.join(realHome, "repo-space-1"));
		const repoSpace2 = initGitRepo(path.join(realHome, "repo-space-2"));
		const repoSpace3 = initGitRepo(path.join(realHome, "repo-space-3"));
		standIn.setTerminal({ address: "t-fg", state: "live", cwd: repoCwd, foreground: { pid: 1, name: "zsh", argv: ["zsh"], cwd: repoFg } });
		shim.setSpaces([{ id: "sp-fg", folder: repoSpace1, machine: null, active: true, tabs: [{ id: "tb1", name: "1", terminals: [{ terminal: "t-fg", pane: "p1" }] }] }]);
		shim.setNextTerm("t-fg-c");
		shim.clearLog();
		const fgOpen = await readJson<{ tower_id: string }>(await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const fgTower = await readJson<{ place_key: string; repo?: { main: string } | null; controller_checkout_path?: string | null }>(
			await fetch(`${srv.url}/api/v1/towers/${fgOpen.tower_id}`, { headers: auth }),
		);
		expect(fgTower.place_key).toBe(repoSpace1);
		expect(fgTower.repo?.main).toBe(repoFg);
		expect(JSON.parse(shim.readLog().find(l => l.startsWith("do tab.new"))!.slice("do tab.new ".length)).folder).toBe(fgTower.controller_checkout_path);
		standIn.setTerminal({ address: "t-fg-c", state: "live", labels: { "airport.tower": fgOpen.tower_id, "airport.role": "controller" }, status: { app: "omp", state: "idle" } });
		const fgReopen = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(fgReopen.status).toBe(200);
		expect((await readJson<{ tower_id: string }>(fgReopen)).tower_id).toBe(fgOpen.tower_id);
		standIn.setTerminal({ address: "t-cwd", state: "live", cwd: repoCwd, foreground: null });
		shim.setSpaces([{ id: "sp-cwd", folder: repoSpace2, machine: null, active: true, tabs: [{ id: "tb1", name: "1", terminals: [{ terminal: "t-cwd", pane: "p1" }] }] }]);
		shim.setNextTerm("t-cwd-c");
		shim.clearLog();
		const cwdRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(cwdRes.status).toBe(200);
		const cwdOpen = await readJson<{ tower_id: string }>(cwdRes);
		const cwdTower = await readJson<{ repo?: { main: string } | null; controller_checkout_path?: string | null }>(
			await fetch(`${srv.url}/api/v1/towers/${cwdOpen.tower_id}`, { headers: auth }),
		);
		expect(cwdTower.repo?.main).toBe(repoCwd);
		expect(JSON.parse(shim.readLog().find(l => l.startsWith("do tab.new"))!.slice("do tab.new ".length)).folder).toBe(cwdTower.controller_checkout_path);

		standIn.setFailGet("t-bad");
		shim.setSpaces([{ id: "sp-fb", folder: repoSpace3, machine: null, active: true, tabs: [{ id: "tb1", name: "1", terminals: [{ terminal: "t-bad", pane: "p1" }] }] }]);
		shim.setNextTerm("t-fb-c");
		shim.clearLog();
		const fbRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(fbRes.status).toBe(200);
		const fbOpen = await readJson<{ tower_id: string }>(fbRes);
		const fbTower = await readJson<{ repo?: { main: string } | null; controller_checkout_path?: string | null }>(
			await fetch(`${srv.url}/api/v1/towers/${fbOpen.tower_id}`, { headers: auth }),
		);
		expect(fbTower.repo?.main).toBe(repoSpace3);
		expect(JSON.parse(shim.readLog().find(l => l.startsWith("do tab.new"))!.slice("do tab.new ".length)).folder).toBe(fbTower.controller_checkout_path);
		standIn.setFailGet(null);

		const monoRoot = initGitRepo(path.join(realHome, "mono-root"));
		const monoSub = path.join(monoRoot, "packages", "app");
		fs.mkdirSync(monoSub, { recursive: true });
		fs.writeFileSync(path.join(monoSub, "index.txt"), "hello\n");
		Bun.spawnSync(["git", "-C", monoRoot, "add", "."]);
		Bun.spawnSync(["git", "-C", monoRoot, "-c", "user.name=Test", "-c", "user.email=t@t", "commit", "-m", "init"]);
		shim.setSpaces([{ id: "sp-sub", folder: monoSub, machine: null, active: true, tabs: [] }]);
		shim.setNextTerm("t-sub-c");
		shim.clearLog();
		const subOpenRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(subOpenRes.status).toBe(200);
		const subOpen = await readJson<{ tower_id: string }>(subOpenRes);
		const subTower = await readJson<{ id: string; place_key: string; label: string; repo?: { main: string } | null; controller_checkout_path?: string | null }>(
			await fetch(`${srv.url}/api/v1/towers/${subOpen.tower_id}`, { headers: auth }),
		);
		expect(subTower.place_key).toBe(monoSub);
		expect(subTower.repo?.main).toBe(monoRoot);
		expect(JSON.parse(shim.readLog().find(l => l.startsWith("do tab.new"))!.slice("do tab.new ".length)).folder).toBe(
			path.join(subTower.controller_checkout_path!, "packages", "app"),
		);
		const subStatus = await readJson<{ place_key: string; place_path: string }>(
			await fetch(`${srv.url}/api/v1/towers/${subOpen.tower_id}/status`, { headers: auth }),
		);
		expect(subStatus.place_key).toBe(monoSub);
		expect(subStatus.place_path).toBe(monoRoot);
		standIn.setTerminal({ address: "t-sub-c", state: "live", labels: { "airport.tower": subOpen.tower_id, "airport.role": "controller" }, status: { app: "omp", state: "idle" } });
		const subReopenRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(subReopenRes.status).toBe(200);
		expect((await readJson<{ tower_id: string }>(subReopenRes)).tower_id).toBe(subOpen.tower_id);
		const bySub = await readJson<{ towers: Array<{ id: string }> }>(
			await fetch(`${srv.url}/api/v1/towers?place_key=${encodeURIComponent(monoSub)}`, { headers: auth }),
		);
		expect(bySub.towers.map(t => t.id)).toEqual([subOpen.tower_id]);
		const endRes = await postJson(`${srv.url}/api/v1/towers/${subOpen.tower_id}/end`, srv.humanToken, {});
		expect(endRes.status).toBe(200);
		expect((await readJson<{ ended: boolean }>(endRes)).ended).toBe(true);
	}, 20_000);
});
