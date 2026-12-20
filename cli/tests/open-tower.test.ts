import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli, type CliTarget } from "../../testing/cli-spec.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

afterEach(async () => {
	await cleanupCliFixtures();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function withTempInstall(target: CliTarget): CliTarget {
	const install = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-open-install-")));
	tempDirs.push(install);
	fs.mkdirSync(path.join(install, "prompts/templates"), { recursive: true });
	fs.writeFileSync(path.join(install, "prompts/templates/CONTROLLER_TEMPLATE.md"), "controller of {{label}}\n{{scope}}\n");
	if (target.name === "rust") {
		fs.mkdirSync(path.join(install, "bin"), { recursive: true });
		const bin = path.join(install, "bin/airport");
		fs.copyFileSync(target.cmd[0], bin);
		fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
		return { name: "rust", cmd: [bin] };
	}
	const cliPath = path.resolve(REPO_ROOT, "program/cli/cli.ts");
	const code = `import { main, processIo } from ${JSON.stringify(cliPath)}; process.exitCode = await main(process.argv.slice(1), processIo(${JSON.stringify(install)}));`;
	return { name: "ts", cmd: [process.execPath, "-e", code, "--"] };
}

describeCli("airport open tower CLI specs", target => {
	test("refuses missing workspace, remote machine, and unreadable git repo with zero side effects", async () => {
		const f = await createCliFixture({ server: true });
		const runTarget = withTempInstall(target);
		f.world.space("sp1", f.repo);
		expect(await f.run(runTarget, ["open", "tower"])).toEqual({
			code: 1,
			stdout: "",
			stderr: "open tower needs a workspace\n",
		});
		expect(f.world.calls).toEqual([["herdr-app", "ls"]]);

		const beforeRemote = f.world.calls.length;
		const remote = f.world.space("sp-remote", f.repo, f.repo, "m1");
		f.world.shown = { space: "sp-remote", tab: remote.tabs[0].id };
		expect(await f.run(runTarget, ["open", "tower"])).toEqual({
			code: 1,
			stdout: "",
			stderr: "a workspace on another machine gets no tower\n",
		});
		expect(f.world.calls.slice(beforeRemote)).toEqual([["herdr-app", "ls"]]);

		const broken = path.join(path.dirname(f.repo), "broken-git");
		fs.mkdirSync(broken, { recursive: true });
		fs.writeFileSync(path.join(broken, ".git"), "gitdir: /nonexistent-airport-gitdir\n");
		const brokenReal = fs.realpathSync.native(broken);
		const spBroken = f.world.space("sp-broken", brokenReal);
		f.world.shown = { space: "sp-broken", tab: spBroken.tabs[0].id };
		const gitErr = await f.run(runTarget, ["open", "tower"]);
		expect(gitErr.code).toBe(1);
		expect(gitErr.stdout).toBe("");
		expect(gitErr.stderr.startsWith(`git cannot read ${brokenReal}: fatal: `)).toBe(true);
		expect(gitErr.stderr.endsWith("\n")).toBe(true);
		expect(f.world.did("tab.new")).toEqual([]);
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		expect(await admin.agents.listTowers()).toEqual([]);
	});

	test("plain folder opens a single plain omp tab with server plain-place message", async () => {
		const f = await createCliFixture({ server: true });
		const runTarget = withTempInstall(target);
		const plain = path.join(path.dirname(f.repo), "plain-dir");
		fs.mkdirSync(plain, { recursive: true });
		const plainReal = fs.realpathSync.native(plain);
		const sp = f.world.space("sp1", plainReal);
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };

		const expectedOut = `${plainReal} is plain omp, not an airport: it is not in a git repository with a main checkout. Put it in a git repository to make it one. A plain omp session is open there.\n`;
		expect(await f.run(runTarget, ["open", "tower"])).toEqual({
			code: 0,
			stdout: expectedOut,
			stderr: "",
		});
		expect(f.world.did("tab.new")).toEqual([
			{ space: "sp1", name: "omp", folder: plainReal, argv: ["omp"], focus: true },
		]);

		expect(await f.run(runTarget, ["open", "tower"])).toEqual({
			code: 0,
			stdout: expectedOut,
			stderr: "",
		});
		expect(f.world.did("tab.new")).toHaveLength(1);
	});

	test("git repo creates tower tab with companion shell, focuses controller, repeats cleanly, and refuses second workspace on same folder", async () => {
		const f = await createCliFixture({ server: true });
		const runTarget = withTempInstall(target);
		const sp1 = f.world.space("sp1", f.repo);
		f.world.shown = { space: "sp1", tab: sp1.tabs[0].id };

		expect(await f.run(runTarget, ["open", "tower"])).toEqual({
			code: 0,
			stdout: "",
			stderr: "",
		});
		const towerTab = sp1.tabs[0];
		expect(towerTab.name).toBe("tower");
		expect(towerTab.terminals).toHaveLength(2);
		expect(f.world.shown).toEqual({
			space: "sp1",
			tab: towerTab.id,
			pane: `p-${towerTab.terminals[0]}`,
		});

		// Launch environment keeps admin token out and passes server URL file + controller token link.
		const argv = f.world.did("tab.new")[0].argv as string[];
		const uIdx = argv.indexOf("-u");
		expect(uIdx).toBeGreaterThan(-1);
		expect(argv[uIdx + 1]).toBe("AIRPORT_ADMIN_TOKEN_FILE");
		expect(argv.some(w => w.startsWith("AIRPORT_SERVER_URL_FILE="))).toBe(true);
		expect(argv.some(w => w.startsWith("AIRPORT_TOKEN_FILE=") && w.endsWith("spaces/sp1/controller.token"))).toBe(true);
		expect(argv.some(w => w.includes(f.server!.humanTokenFile))).toBe(false);

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		expect((await admin.agents.listFolderClaims(f.placeKey)).map(c => c.tower_id)).toEqual(["sp1"]);

		const tabNewCount = f.world.did("tab.new").length;
		f.world.shown = { space: "sp1", tab: sp1.tabs[1].id };
		expect(await f.run(runTarget, ["open", "tower"])).toEqual({
			code: 0,
			stdout: "",
			stderr: "",
		});
		expect(f.world.did("tab.new")).toHaveLength(tabNewCount);
		expect(f.world.shown).toEqual({
			space: "sp1",
			tab: towerTab.id,
			pane: `p-${towerTab.terminals[0]}`,
		});
		const sp2 = f.world.space("sp2", f.repo);
		f.world.shown = { space: "sp2", tab: sp2.tabs[0].id };
		const held = await f.run(runTarget, ["open", "tower"]);
		expect(held.code).toBe(1);
		expect(held.stdout).toBe("");
		expect(held.stderr).toBe(
			`this folder's tower is already open in workspace sp1 (if its session ended, close that workspace or its tower terminal in Herdr and open a new tower, or run \`airport tower release ${f.placeKey}\` in a plain terminal)\n`,
		);
		expect(f.world.did("tab.new")).toHaveLength(tabNewCount);
		expect(() => fs.lstatSync(path.join(path.dirname(f.repo), "state", "spaces", "sp2", "controller.token"))).toThrow();
		expect((await admin.agents.listTowers()).map(t => t.id)).toEqual(["sp1"]);
		expect(sp2.tabs.some(t => t.name === "tower")).toBe(false);
	});
});
