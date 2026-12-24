import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { cleanupStandIns, initGitRepo, postJson, readJson } from "../../testing/open-tower-standin.ts";
import { cleanupTestServers, mkHome } from "../../testing/server.ts";
import {
	type OpenTowerResponse,
	gitOrThrow,
	parseTabNew,
	putPlace,
	startCheckoutRig,
	waitForFsCondition,
} from "./controller-checkout-fixture.ts";

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
});

describe("controller checkout lock ordering and concurrency", () => {
	test("blocked setup_command for one repo does not block opening an unrelated repo", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const repoA = initGitRepo(path.join(realHome, "repo-a"));
		const repoB = initGitRepo(path.join(realHome, "repo-b"));
		const enteredA = path.join(realHome, "setup-a.entered");
		const releaseA = path.join(realHome, "setup-a.release");

		const { srv } = await startCheckoutRig([{ id: "sp-a", folder: repoA, machine: null, active: true, tabs: [] }], {
			home,
			newTabTerminal: "t-b",
			newSpaceId: "sp-b",
		});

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

		fs.writeFileSync(releaseA, "go");
		expect((await openAPromise).status).toBe(200);
	}, 20_000);

	test("ending a tower while setup_command is blocked succeeds immediately and open_tower aborts and cleans up the fresh checkout", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const repoA = initGitRepo(path.join(realHome, "repo-a"));
		const enteredA = path.join(realHome, "setup-a.entered");
		const releaseA = path.join(realHome, "setup-a.release");

		const { shim, srv } = await startCheckoutRig([{ id: "sp-a", folder: repoA, machine: null, active: true, tabs: [] }], {
			home,
		});

		await putPlace(srv.url, srv.humanToken, {
			folder: repoA,
			setup_command: `touch "${enteredA}" && while [ ! -f "${releaseA}" ]; do sleep 0.02; done`,
		});

		const openAPromise = postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		await waitForFsCondition(realHome, () => fs.existsSync(enteredA), enteredA);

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
		expect(shim.readLog().filter(l => l.startsWith("do tab.new "))).toHaveLength(0);
	}, 20_000);

	test("concurrent same-place active-workspace opens serialize so setup_command runs once and one tab opens", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const repoC = initGitRepo(path.join(realHome, "repo-c"));
		const enteredC = path.join(realHome, "setup-c.entered");
		const releaseC = path.join(realHome, "setup-c.release");
		const setupCountC = path.join(realHome, "setup-c.count");

		const { shim, srv } = await startCheckoutRig([{ id: "sp-c", folder: repoC, machine: null, active: true, tabs: [] }], {
			home,
			terms: [{ address: "t-c", state: "live", status: { app: "omp", state: "idle" } }],
			newTabTerminal: "t-c",
		});

		await putPlace(srv.url, srv.humanToken, {
			folder: repoC,
			setup_command: `echo ran >> "${setupCountC}" && touch "${enteredC}" && while [ ! -f "${releaseC}" ]; do sleep 0.02; done`,
		});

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

	test("concurrent open_tower with explicit folder (choose) serializes behind setup_command under place_lock", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const repo = initGitRepo(path.join(realHome, "repo-choose"));
		const entered = path.join(realHome, "setup-choose.entered");
		const release = path.join(realHome, "setup-choose.release");
		const setupCount = path.join(realHome, "setup-choose.count");

		const { shim, srv } = await startCheckoutRig([{ id: "sp-1", folder: repo, machine: null, active: true, tabs: [] }], {
			home,
			terms: [{ address: "t-1", state: "live", status: { app: "omp", state: "idle" } }],
			newTabTerminal: "t-1",
			newSpaceId: "sp-2",
		});

		await putPlace(srv.url, srv.humanToken, {
			folder: repo,
			setup_command: `echo ran >> "${setupCount}" && touch "${entered}" && while [ ! -f "${release}" ]; do sleep 0.02; done`,
		});

		const firstOpen = postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		await waitForFsCondition(realHome, () => fs.existsSync(entered), entered);

		// Concurrent choose for the same folder must wait on place_lock before calling space.new or making a checkout.
		const chooseOpen = postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {
			folder: repo,
			restore: false,
		});
		// Round-trip unrelated server reads while setup_command is still blocked so chooseOpen is queued on place_lock.
		for (let i = 0; i < 3; i++) {
			const probe = await fetch(`${srv.url}/api/v1/towers`, { headers: { authorization: `Bearer ${srv.humanToken}` } });
			expect(probe.status).toBe(200);
		}
		expect(shim.readLog().filter(l => l.startsWith("do space.new "))).toHaveLength(0);

		fs.writeFileSync(release, "go");
		const [res1, res2] = await Promise.all([firstOpen, chooseOpen]);
		expect(res1.status).toBe(200);
		expect(res2.status).toBe(409);
		expect((await readJson<{ error: string }>(res2)).error).toBe("folder_claimed");

		expect(fs.readFileSync(setupCount, "utf8").trim().split("\n")).toHaveLength(1);
		const tabSpaces = shim
			.readLog()
			.filter(l => l.startsWith("do tab.new "))
			.map(l => parseTabNew(l).space);
		expect(tabSpaces).toEqual(["sp-1"]);
		expect(shim.readLog().filter(l => l.startsWith("do space.new "))).toHaveLength(0);
		const wtParent = path.join(realHome, ".airport", "wt", "repo-choose");
		expect(fs.readdirSync(wtParent)).toHaveLength(1);
	}, 20_000);

	test("returns 409 conflict when the active workspace changes between initial place-key read and Phase 1", async () => {
		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const repoA = initGitRepo(path.join(realHome, "repo-swap-a"));
		const repoB = initGitRepo(path.join(realHome, "repo-swap-b"));
		const wrapperBin = path.join(realHome, "wrap-bin");
		const lsCountFile = path.join(realHome, "ls-count");
		const realShimPath = path.join(home, "bin", "herdr-app");
		const statePath = path.join(home, "herdr-state.json");
		fs.mkdirSync(wrapperBin, { recursive: true });
		fs.writeFileSync(
			path.join(wrapperBin, "herdr-app"),
			`#!/usr/bin/env bun
import * as fs from "node:fs";
const args = process.argv.slice(2);
const proc = Bun.spawnSync([${JSON.stringify(realShimPath)}, ...args], { stdout: "pipe", stderr: "pipe" });
process.stdout.write(proc.stdout);
process.stderr.write(proc.stderr);
if (args[0] === "ls") {
	const n = (fs.existsSync(${JSON.stringify(lsCountFile)}) ? Number(fs.readFileSync(${JSON.stringify(lsCountFile)}, "utf8")) : 0) + 1;
	fs.writeFileSync(${JSON.stringify(lsCountFile)}, String(n));
	if (n === 1) {
		const st = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, "utf8"));
		st.spaces = [
			{ id: "sp-a", folder: ${JSON.stringify(repoA)}, machine: null, active: false, tabs: [] },
			{ id: "sp-b", folder: ${JSON.stringify(repoB)}, machine: null, active: true, tabs: [] },
		];
		fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(st));
	}
}
process.exit(proc.exitCode);
`,
			{ mode: 0o755 },
		);

		const { shim, srv } = await startCheckoutRig(
			[
				{ id: "sp-a", folder: repoA, machine: null, active: true, tabs: [] },
				{ id: "sp-b", folder: repoB, machine: null, active: false, tabs: [] },
			],
			{ home, extraBinDir: wrapperBin },
		);

		const res = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(res.status).toBe(409);
		const body = await readJson<{ error: string; message: string }>(res);
		expect(body.error).toBe("conflict");
		expect(body.message).toBe("the active workspace changed: try again");
		expect(shim.readLog().filter(l => l.startsWith("do tab.new "))).toHaveLength(0);
		const listed = await readJson<{ towers: unknown[] }>(
			await fetch(`${srv.url}/api/v1/towers`, { headers: { authorization: `Bearer ${srv.humanToken}` } }),
		);
		expect(listed.towers).toHaveLength(0);
	});
});
