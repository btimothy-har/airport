import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { cleanupStandIns, postJson, readJson } from "../../testing/open-tower-standin.ts";
import { cleanupTestServers, mkHome } from "../../testing/server.ts";
import {
	type OpenTowerResponse,
	type TowerView,
	getTower,
	gitOrThrow,
	lastTabNew,
	makeOriginRepo,
	runGit,
	startCheckoutRig,
} from "./controller-checkout-fixture.ts";

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
});

describe("controller checkout recovery, focus-only open, worktree errors, and tower end", () => {
	test("recreates a deleted checkout when reopening a closed controller tab", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const { main: repo } = makeOriginRepo(realHome, "recreate");
		const { shim, srv } = await startCheckoutRig([{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], {
			home,
		});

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
		expect(lastTabNew(shim.readLog()).folder).toBe(checkoutPath);
	});

	test("unrecognized non-worktree directory at checkout path returns 502 worktree_failed without deleting it", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const { main: repo } = makeOriginRepo(realHome, "unrecognized");
		const { shim, srv } = await startCheckoutRig([{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], {
			home,
		});

		const opened = await readJson<OpenTowerResponse>(await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const twId = opened.tower_id!;
		const checkoutPath = (await getTower(srv.url, srv.humanToken, twId)).controller_checkout_path!;

		fs.rmSync(checkoutPath, { recursive: true, force: true });
		fs.mkdirSync(checkoutPath, { recursive: true });
		fs.writeFileSync(path.join(checkoutPath, "keep.txt"), "do-not-delete");
		shim.setSpaces([{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }]);
		shim.clearLog();

		const failed = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(failed.status).toBe(502);
		const err = await readJson<{ error: string; message: string }>(failed);
		expect(err.error).toBe("worktree_failed");
		expect(err.message).toContain("could not make the controller's checkout:");
		expect(err.message).toContain("fix it and open the tower again");
		expect(fs.readFileSync(path.join(checkoutPath, "keep.txt"), "utf8")).toBe("do-not-delete");
		expect(shim.readLog().some(l => l.startsWith("do tab.new"))).toBe(false);
	});

	test("broken origin fetch returns 502 worktree_failed with actionable message, no worktree dir, and no Herdr tab", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const { main: repo } = makeOriginRepo(realHome, "broken-origin");
		gitOrThrow(repo, ["remote", "set-url", "origin", "file:///nonexistent-remote-path"]);
		const { shim, srv } = await startCheckoutRig([{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], {
			home,
		});

		const res = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(res.status).toBe(502);
		const body = await readJson<{ error: string; message: string }>(res);
		expect(body.error).toBe("worktree_failed");
		expect(body.message).toContain("could not make the controller's checkout:");
		expect(body.message).toContain("fix it and open the tower again");
		const wtParent = path.join(realHome, ".airport", "wt", "broken-origin");
		expect(fs.existsSync(wtParent) ? fs.readdirSync(wtParent) : []).toEqual([]);
		expect(shim.readLog().some(l => l.startsWith("do tab.new"))).toBe(false);
	});

	test("focus-only open on a live controller tab succeeds and focuses the pane even when the checkout directory is missing or broken", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const { main: repo } = makeOriginRepo(realHome, "focus-only");
		const { standIn, shim, srv } = await startCheckoutRig(
			[{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }],
			{ home },
		);

		const opened = await readJson<OpenTowerResponse>(await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const twId = opened.tower_id!;
		const checkoutPath = (await getTower(srv.url, srv.humanToken, twId)).controller_checkout_path!;

		standIn.setTerminal({
			address: "t10",
			state: "live",
			labels: { "airport.tower": twId, "airport.role": "controller" },
			status: { app: "omp", state: "idle" },
		});

		// Replace the controller checkout with a broken non-worktree directory.
		fs.rmSync(checkoutPath, { recursive: true, force: true });
		fs.mkdirSync(checkoutPath, { recursive: true });
		fs.writeFileSync(path.join(checkoutPath, "stray.txt"), "keep");
		shim.clearLog();

		const focused = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(focused.status).toBe(200);
		const body = await readJson<OpenTowerResponse>(focused);
		expect(body.tower_id).toBe(twId);
		expect(body.created).toBe(false);
		expect(shim.readLog().some(l => l.startsWith("do pane.focus "))).toBe(true);
		expect(shim.readLog().some(l => l.startsWith("do tab.new "))).toBe(false);
		expect(fs.readFileSync(path.join(checkoutPath, "stray.txt"), "utf8")).toBe("keep");
	});

	test("ending a repo tower clears controller_checkout_path, removes the worktree, and saves uncommitted changes as a patch", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const { main: repo } = makeOriginRepo(realHome, "end-tower", { "README.md": "original\n" });
		const { srv } = await startCheckoutRig([{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], {
			home,
		});

		const opened = await readJson<OpenTowerResponse>(await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const twId = opened.tower_id!;
		const checkoutPath = (await getTower(srv.url, srv.humanToken, twId)).controller_checkout_path!;
		expect(fs.existsSync(checkoutPath)).toBe(true);

		fs.writeFileSync(path.join(checkoutPath, "README.md"), "edited-tracked-content\n");
		fs.writeFileSync(path.join(checkoutPath, "untracked.txt"), "fresh-untracked-note\n");

		const endRes = await postJson(`${srv.url}/api/v1/towers/${twId}/end`, srv.humanToken, {});
		expect(endRes.status).toBe(200);
		const ended = await readJson<{ ended: boolean; tower: TowerView }>(endRes);
		expect(ended.ended).toBe(true);
		expect(ended.tower.controller_checkout_path ?? null).toBeNull();

		const after = await getTower(srv.url, srv.humanToken, twId);
		expect(after.controller_checkout_path ?? null).toBeNull();
		expect(fs.existsSync(checkoutPath)).toBe(false);
		expect(gitOrThrow(repo, ["worktree", "list", "--porcelain"])).not.toContain(`controller-${twId}`);

		const patchDir = path.join(realHome, ".airport", "wt", "end-tower");
		const patches = fs.readdirSync(patchDir).filter(f => f.endsWith(".patch"));
		expect(patches).toHaveLength(1);
		const patchText = fs.readFileSync(path.join(patchDir, patches[0]!), "utf8");
		expect(patchText).toContain("edited-tracked-content");
		expect(patchText).toContain("fresh-untracked-note");
	});
});
