import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli, type CliTarget } from "../../testing/cli-spec.ts";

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
	fs.writeFileSync(path.join(install, "prompts/templates/FLIGHT_TEMPLATE.md"), "flight {{flight}} of {{tower}} {{where}}\n");
	fs.mkdirSync(path.join(install, "bin"), { recursive: true });
	const bin = path.join(install, "bin/airport");
	fs.copyFileSync(target.cmd[0], bin);
	fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
	return { name: "rust", cmd: [bin] };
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

	test("plain folder opens a single plain omp tab without a tower", async () => {
		const f = await createCliFixture({ server: true });
		const runTarget = withTempInstall(target);
		const plain = path.join(path.dirname(f.repo), "plain-dir");
		fs.mkdirSync(plain, { recursive: true });
		const plainReal = fs.realpathSync.native(plain);
		const sp = f.world.space("sp1", plainReal);
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };

		expect((await f.run(runTarget, ["open", "tower"])).code).toBe(0);
		expect(f.world.did("tab.new")).toMatchObject([{ space: "sp1", name: "omp", folder: plainReal, argv: ["omp"] }]);
		expect((await f.run(runTarget, ["open", "tower"])).code).toBe(0);
		expect(f.world.did("tab.new")).toHaveLength(1);
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		expect(await admin.agents.listTowers()).toEqual([]);
	});

	test("git repo gets one controller tab with a scoped token and refuses a second workspace on the same folder", async () => {
		const f = await createCliFixture({ server: true });
		const runTarget = withTempInstall(target);
		const sp1 = f.world.space("sp1", f.repo);
		f.world.shown = { space: "sp1", tab: sp1.tabs[0].id };

		expect((await f.run(runTarget, ["open", "tower"])).code).toBe(0);
		const towerTab = sp1.tabs[0];
		expect(towerTab.name).toBe("tower");

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		const [{ id }] = await admin.agents.listTowers();
		// Launch environment keeps admin token out and passes server URL file + controller token link.
		const argv = f.world.did("tab.new")[0].argv as string[];
		const uIdx = argv.indexOf("-u");
		expect(uIdx).toBeGreaterThan(-1);
		expect(argv[uIdx + 1]).toBe("AIRPORT_ADMIN_TOKEN_FILE");
		expect(argv.some(w => w.startsWith("AIRPORT_SERVER_URL_FILE="))).toBe(true);
		expect(argv.some(w => w.startsWith("AIRPORT_TOKEN_FILE=") && w.endsWith(`spaces/${id}/controller.token`))).toBe(true);
		expect(argv.some(w => w.includes(f.server!.humanTokenFile))).toBe(false);

		const claimsBefore = await admin.agents.listFolderClaims(f.placeKey);
		expect(claimsBefore.map(c => c.tower_id)).toEqual([id]);
		const tokenLink = path.join(path.dirname(f.repo), "state", "spaces", id, "controller.token");
		const tokenTargetBefore = fs.readlinkSync(tokenLink);

		const tabNewCount = f.world.did("tab.new").length;
		f.world.shown = { space: "sp1", tab: sp1.tabs[1].id };
		expect((await f.run(runTarget, ["open", "tower"])).code).toBe(0);
		expect(f.world.did("tab.new")).toHaveLength(tabNewCount);
		const sp2 = f.world.space("sp2", f.repo);
		f.world.shown = { space: "sp2", tab: sp2.tabs[0].id };
		const expectedRefusal = `this folder's tower is already open in workspace sp1 (if its session ended, close that workspace or its tower terminal in Herdr and open a new tower, or run \`airport tower release ${f.placeKey}\` in a plain terminal)\n`;
		const held = await f.run(runTarget, ["open", "tower"]);
		expect(held).toEqual({ code: 1, stdout: "", stderr: expectedRefusal });
		expect(held.stderr).not.toContain(id);
		expect(f.world.did("tab.new")).toHaveLength(tabNewCount);
		expect(() => fs.lstatSync(path.join(path.dirname(f.repo), "state", "spaces", "sp2", "controller.token"))).toThrow();
		expect(await admin.agents.listTowers()).toMatchObject([{ id, workspace_id: "sp1" }]);
		expect(await admin.agents.listFolderClaims(f.placeKey)).toEqual(claimsBefore);
		expect(fs.readlinkSync(tokenLink)).toBe(tokenTargetBefore);
		expect(sp2.tabs.some(t => t.name === "tower")).toBe(false);

		// Fail closed when `hc ls` fails even if the holder's workspace and terminal are gone.
		f.world.spaces.splice(f.world.spaces.indexOf(sp1), 1);
		f.world.terminals.delete(towerTab.terminals[0]);
		f.world.hcFail.set("ls", { kind: "unavailable", message: "herdr-core down" });
		expect(await f.run(runTarget, ["open", "tower"])).toEqual({ code: 1, stdout: "", stderr: expectedRefusal });
		expect(f.world.did("tab.new")).toHaveLength(tabNewCount);
		expect(await admin.agents.listTowers()).toMatchObject([{ id, workspace_id: "sp1" }]);
		expect(await admin.agents.listFolderClaims(f.placeKey)).toEqual(claimsBefore);
		expect(fs.readlinkSync(tokenLink)).toBe(tokenTargetBefore);
	});

	test("reopening a folder in a new workspace preserves its tower, flight, read markers and controller session", async () => {
		const f = await createCliFixture({ server: true });
		const runTarget = withTempInstall(target);
		const space = f.world.space("ws-1", f.repo);
		f.world.shown = { space: "ws-1", tab: space.tabs[0].id };

		const opened = await f.run(runTarget, ["open", "tower"]);
		expect(opened).toMatchObject({ code: 0, stderr: "" });
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		const [{ id }] = await admin.agents.listTowers({ workspace_id: "ws-1" });
		expect(id).toMatch(/^tw_[0-9a-f]{16}$/);
		expect(f.world.did("tab.new")[0].argv).toContain(`AIRPORT_SPACE=${id}`);
		const controller = space.tabs[0].terminals[0];
		expect(f.world.terminals.get(controller)?.labels).toEqual({
			"airport.tower": id,
			"airport.role": "controller",
		});

		const launched = await f.run(runTarget, ["new"], {
			env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: id, HC_TERMINAL_ID: controller },
			stdin: JSON.stringify({ id: "kestrel-10", title: "Fix parser", charter: "Ship it" }),
		});
		expect(launched).toMatchObject({ code: 0, stderr: "" });
		const [flight] = await admin.agents.listFlights(id);
		expect(f.world.terminals.get(flight.terminal)?.labels).toEqual({
			"airport.tower": id,
			"airport.role": "flight",
			"airport.flight": "kestrel-10",
		});
		await admin.agents.markControllerRead(id, { cursor: 7, post_cursor: 4, conditions: [] });
		f.world.spaces.splice(f.world.spaces.indexOf(space), 1);
		f.world.terminals.delete(controller);
		const [work] = f.world.space("ws-2", f.repo).tabs;
		f.world.shown = { space: "ws-2", tab: work.id };

		expect(await f.run(runTarget, ["open", "tower"])).toMatchObject({ code: 0, stderr: "" });
		expect(await admin.agents.listTowers()).toMatchObject([{ id, workspace_id: "ws-2" }]);
		expect(await admin.agents.listFlights(id)).toEqual([flight]);
		expect(await admin.agents.getControllerNews(id)).toMatchObject({ cursor: 7, post_cursor: 4 });
		expect(f.world.did("tab.new").at(-1)).toMatchObject({ space: "ws-2", argv: expect.arrayContaining([
			`AIRPORT_SPACE=${id}`, `--session-dir=${path.join(path.dirname(f.repo), "state", "spaces", id, "sessions")}`, "--continue",
		]) });
		const status = await f.run(runTarget, ["status", "--json"], { env: { HC_TERMINAL_ID: work.terminals[0] } });
		expect(status).toMatchObject({ code: 0, stderr: "" });
		expect(JSON.parse(status.stdout).space).toBe(id);
	}, 30_000);
});
