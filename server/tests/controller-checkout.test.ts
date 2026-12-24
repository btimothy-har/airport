import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { cleanupStandIns, initGitRepo, postJson, readJson } from "../../testing/open-tower-standin.ts";
import { cleanupTestServers, mkHome } from "../../testing/server.ts";
import {
	type OpenTowerResponse,
	getTower,
	gitOrThrow,
	lastTabNew,
	makeOriginRepo,
	putPlace,
	runGit,
	startCheckoutRig,
} from "./controller-checkout-fixture.ts";

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
});

describe("controller detached checkout through open_tower", () => {
	test("fresh repo tower opens in a detached linked worktree outside the main checkout and passes AIRPORT_CONTROLLER_CHECKOUT", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const { main: repo, headSha } = makeOriginRepo(realHome, "alpha");
		const { shim, srv } = await startCheckoutRig([{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], {
			home,
		});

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

	test("resolves folder_settings, launches in nested subfolder with AIRPORT_CONTROLLER_CHECKOUT, and falls back when subfolder is absent", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const { main: repo } = makeOriginRepo(realHome, "app", { "web/index.ts": "export {};\n" });
		const trackedSub = path.join(repo, "web");
		const untrackedSub = path.join(repo, "scratch");
		fs.mkdirSync(untrackedSub, { recursive: true });
		const customWt = path.join(realHome, "custom-wt");

		const { shim, srv } = await startCheckoutRig(
			[{ id: "sp-sub", folder: trackedSub, machine: null, active: true, tabs: [] }],
			{ home },
		);

		await putPlace(srv.url, srv.humanToken, {
			folder: repo,
			worktree_folder: customWt,
			setup_command: "touch .setup-ok",
		});

		const subRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(subRes.status).toBe(200);
		const subId = (await readJson<OpenTowerResponse>(subRes)).tower_id!;
		const expectedCheckout = path.join(customWt, `controller-${subId}`);

		const subTower = await getTower(srv.url, srv.humanToken, subId);
		expect(subTower.controller_checkout_path).toBe(expectedCheckout);
		expect(subTower.place_key).toBe(trackedSub);
		expect(fs.existsSync(path.join(expectedCheckout, ".setup-ok"))).toBe(true);

		const subTab = lastTabNew(shim.readLog());
		expect(subTab.folder).toBe(path.join(expectedCheckout, "web"));
		expect(subTab.argv).toContain(`AIRPORT_CONTROLLER_CHECKOUT=${expectedCheckout}`);

		// Untracked subfolder absent from the checkout falls back to the checkout root while preserving place_key.
		shim.setSpaces([{ id: "sp-untracked", folder: untrackedSub, machine: null, active: true, tabs: [] }]);
		shim.setNextTerm("t11");
		shim.clearLog();
		const fallbackRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(fallbackRes.status).toBe(200);
		const fallbackId = (await readJson<OpenTowerResponse>(fallbackRes)).tower_id!;
		const fallbackTower = await getTower(srv.url, srv.humanToken, fallbackId);
		expect(fallbackTower.place_key).toBe(untrackedSub);
		expect(fallbackTower.controller_checkout_path).toBe(path.join(customWt, `controller-${fallbackId}`));
		const fallbackTab = lastTabNew(shim.readLog());
		expect(fallbackTab.folder).toBe(fallbackTower.controller_checkout_path!);
		expect(fallbackTab.argv).toContain(`AIRPORT_CONTROLLER_CHECKOUT=${fallbackTower.controller_checkout_path!}`);
	});

	test("non-repository tower leaves controller_checkout_path null and own-shell relaunch sends bare env command without cd or checkout env", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const plainDir = path.join(realHome, "plain");
		fs.mkdirSync(plainDir, { recursive: true });
		const { standIn, shim, srv } = await startCheckoutRig(
			[{ id: "sp1", folder: plainDir, machine: null, active: true, tabs: [] }],
			{ home },
		);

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
			foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: plainDir },
		});

		const relaunchRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(relaunchRes.status).toBe(200);
		const sendCall = standIn.rpcLog.find(c => c.method === "terminal.send");
		const sent = String(sendCall?.params.text ?? "");
		expect(sent.startsWith("env ")).toBe(true);
		expect(sent.startsWith("cd --")).toBe(false);
		expect(sent).not.toContain("AIRPORT_CONTROLLER_CHECKOUT");
	});

	test("own-shell relaunch of a repo tower runs cd into shell-quoted launch_dir and exports AIRPORT_CONTROLLER_CHECKOUT", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const repo = initGitRepo(path.join(realHome, "repo"));
		const spacedWt = path.join(realHome, "wt with spaces");
		const { standIn, srv } = await startCheckoutRig([{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], {
			home,
		});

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
});
