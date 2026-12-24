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
	type StandInTerm,
} from "../../testing/open-tower-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

type OpenTowerResponse = components["schemas"]["OpenTowerResponse"];

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
});

describe("POST /api/v1/machine/towers/open — adoption, relaunch, rollback, lock, and disconnect safety", () => {
	test("adopts an unrecorded controller tab matching the tower role template without opening a second tab", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const airportHome = path.join(home, "ap");
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [
			{ id: "sp1", folder: repo, machine: null, active: true, tabs: [{ id: "tb-existing", name: "tower", terminals: [{ terminal: "t5", pane: "p5" }] }] },
		]);
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: airportHome,
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const adoptRes = await postJson(`${srv.url}/api/v1/towers`, srv.humanToken, { place_key: repo });
		expect(adoptRes.status).toBe(201);
		const adoptId = (await readJson<{ id: string }>(adoptRes)).id;
		const rolePath = path.join(airportHome, "spaces", adoptId, "controller.md");
		standIn.setTerminal({ address: "t5", state: "live", argv: ["omp", `--system-prompt-template=${rolePath}`], cwd: repo });
		const res = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(res.status).toBe(200);
		expect(await readJson<OpenTowerResponse>(res)).toEqual({
			tower_id: adoptId,
			workspace_id: "sp1",
			terminal: "t5",
			created: false,
			plain_omp: false,
			text: "",
		});
		expect(shim.readLog().some(l => l.startsWith("do tab.new"))).toBe(false);
	});

	test("relaunches an own-shell controller only when restore is true, status is present-null, and past CONTROLLER_STARTING_MS", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], { newTabTerminal: "t10" });
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(home, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const opened = await readJson<OpenTowerResponse>(await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const twId = opened.tower_id!;

		standIn.setTerminal({
			address: "t10",
			state: "live",
			pid: 42,
			status: null,
			foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo },
		});
		const starting = await readJson<OpenTowerResponse>(await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		expect(starting.text).toBe("the controller is still starting: try again in a few seconds");
		expect(standIn.rpcLog.some(c => c.method === "terminal.send")).toBe(false);

		const backdated = Date.now() - 20_000;
		const patchRes = await fetch(`${srv.url}/api/v1/towers/${twId}`, {
			method: "PATCH",
			headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
			body: JSON.stringify({ controller: { terminal: "t10", tab: "tb-tower", since: backdated, launched: backdated } }),
		});
		expect(patchRes.status).toBe(200);

		const noSendCases: Array<[string, StandInTerm, boolean]> = [
			["restore=false on own shell", { address: "t10", state: "live", pid: 42, status: null, foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo } }, false],
			["non-null status", { address: "t10", state: "live", pid: 42, status: { app: "omp", state: "idle" }, foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo } }, true],
			["absent status field on wire", { address: "t10", state: "live", pid: 42, omitStatus: true, foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo } }, true],
			["non-shell foreground", { address: "t10", state: "live", pid: 42, status: null, foreground: { pid: 42, name: "vim", argv: ["vim"], cwd: repo } }, true],
			["nested shell pid mismatch", { address: "t10", state: "live", pid: 42, status: null, foreground: { pid: 99, name: "zsh", argv: ["zsh"], cwd: repo } }, true],
			["missing terminal pid", { address: "t10", state: "live", pid: null, status: null, foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo } }, true],
		];
		for (const [label, termState, restore] of noSendCases) {
			standIn.setTerminal(termState);
			const r = await readJson<OpenTowerResponse>(await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore }));
			expect(r.text, label).toBe("");
			expect(standIn.rpcLog.some(c => c.method === "terminal.send"), label).toBe(false);
		}

		standIn.setTerminal({
			address: "t10",
			state: "live",
			pid: 42,
			status: null,
			foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo },
		});
		const relaunched = await readJson<OpenTowerResponse>(await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true }));
		expect(relaunched.text).toBe("");
		const sendCall = standIn.rpcLog.find(c => c.method === "terminal.send");
		expect(sendCall?.params.terminal).toBe("t10");
		expect(String(sendCall?.params.text)).toContain("omp-session/controller/controller.sh");
	});

	test("rolls back claims accurately, serializes concurrent opens, and finishes without cancellation on caller disconnect", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const airportHome = path.join(home, "ap");
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], { failTabNew: true });
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: airportHome,
			AIRPORT_INSTALL_DIR: makeInstallDir(home, false),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();
		const auth = { authorization: `Bearer ${srv.humanToken}` };

		const listClaims = async () =>
			(await readJson<{ claims: Array<{ tower_id: string; token_id: string }> }>(
				await fetch(`${srv.url}/api/v1/folder-claims`, { headers: auth }),
			)).claims;
		const listCtrlTokens = async (twId: string) =>
			(await readJson<{ tokens: Array<{ role: string; tower_id?: string | null; token_id: string }> }>(
				await fetch(`${srv.url}/api/v1/tokens`, { headers: auth }),
			)).tokens.filter(t => t.role === "controller" && t.tower_id === twId);

		// 1. Missing template -> write_role fails -> newly minted token revoked, symlink removed, folder claim cleared.
		expect((await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {})).status).toBe(500);
		const twId = (await readJson<{ towers: Array<{ id: string }> }>(await fetch(`${srv.url}/api/v1/towers`, { headers: auth }))).towers[0]!.id;
		const tokenLink = path.join(airportHome, "spaces", twId, "controller.token");
		expect(await listClaims()).toEqual([]);
		expect(fs.existsSync(tokenLink)).toBe(false);
		expect(await listCtrlTokens(twId)).toEqual([]);

		// 2. Template present, tab.new fails -> newly minted token revoked, symlink removed, claim cleared.
		makeInstallDir(home, true);
		expect((await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {})).status).toBe(502);
		expect(await listClaims()).toEqual([]);
		expect(fs.existsSync(tokenLink)).toBe(false);
		expect(await listCtrlTokens(twId)).toEqual([]);

		// 3. Reused token whose claim is taken in this call: tab.new fails -> claim released, symlink & token kept.
		const reused = await mintTokenFile(srv, { role: "controller", tower_id: twId, flight_id: null });
		fs.mkdirSync(path.dirname(tokenLink), { recursive: true });
		fs.symlinkSync(reused.tokenFile, tokenLink);
		expect((await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {})).status).toBe(502);
		expect(await listClaims()).toEqual([]);
		expect(fs.lstatSync(tokenLink).isSymbolicLink()).toBe(true);
		expect((await listCtrlTokens(twId)).some(t => t.token_id === reused.tokenId)).toBe(true);

		// 4. Caller disconnect mid-tab.new: spawned task keeps lock until done, finishes saving controller, then next open runs.
		shim.setFailTabNew(false);
		shim.setNextTerm("t30");
		const entered = path.join(home, "tab-new.entered");
		const release = path.join(home, "tab-new.release");
		shim.setBlock("tab.new", entered, release);

		const ac = new AbortController();
		const openPromise = postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}, ac.signal).catch(e => e);
		const sab = new Int32Array(new SharedArrayBuffer(4));
		for (let i = 0; i < 200 && !fs.existsSync(entered); i++) Atomics.wait(sab, 0, 0, 10);
		expect(fs.existsSync(entered)).toBe(true);
		expect((await listClaims()).some(c => c.tower_id === twId)).toBe(true);
		// Abort HTTP client while tab.new is still running; a concurrent open for another folder must STILL wait on open_tower_lock.
		ac.abort();
		await openPromise;
		const otherRepo = initGitRepo(path.join(home, "other-repo"));
		const secondOpen = postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { folder: otherRepo, restore: false });
		expect(
			await Promise.race([
				secondOpen.then(() => "done"),
				Bun.sleep(300).then(() => "waiting"),
			]),
		).toBe("waiting");

		standIn.setTerminal({ address: "t30", state: "live", labels: { "airport.tower": twId, "airport.role": "controller" }, status: { app: "omp", state: "idle" } });
		fs.writeFileSync(release, "go");
		const secondRes = await secondOpen;
		expect(secondRes.status).toBe(200);
		expect((await listClaims()).some(c => c.tower_id === twId)).toBe(true);
		// The detached open task finished saving controller and moving the tab before the next open acquired the lock.
		expect(shim.readLog().some(l => l.startsWith("do tab.move"))).toBe(true);
		expect(shim.readLog().some(l => l.startsWith("do pane.split"))).toBe(false);

		// 5. Already-held claim preserved when ownShell relaunch fails at write_role.
		shim.setBlock(null, null, null);
		const repo2 = initGitRepo(path.join(home, "repo2"));
		shim.setSpaces([{ id: "sp2", folder: repo2, machine: null, active: true, tabs: [] }]);
		shim.setNextTerm("t40");
		const opened2 = await readJson<OpenTowerResponse>(await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const tw2 = opened2.tower_id!;
		const backdated = Date.now() - 20_000;
		await fetch(`${srv.url}/api/v1/towers/${tw2}`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ controller: { terminal: "t40", tab: "tb-tower", since: backdated, launched: backdated } }),
		});
		standIn.setTerminal({
			address: "t40",
			state: "live",
			pid: 42,
			status: null,
			foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo2 },
		});
		fs.unlinkSync(path.join(home, "install", "prompts/templates/CONTROLLER_TEMPLATE.md"));
		expect((await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true })).status).toBe(500);
		expect((await listClaims()).some(c => c.tower_id === tw2)).toBe(true);
		expect(fs.lstatSync(path.join(airportHome, "spaces", tw2, "controller.token")).isSymbolicLink()).toBe(true);
	});
});
