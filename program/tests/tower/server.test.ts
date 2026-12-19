import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { type Context, folderPlaceKey } from "../../../core/host/run.ts";
import { AirportError, paths } from "../../../core/store/store.ts";
import { cleanupTestServers, mkHome, type RunningServer, startServer } from "../../../testing/server.ts";
import { fixture, gitSandbox } from "../../../testing/world.ts";
import { main } from "../../cli/cli.ts";
import { runOp } from "../../flights/ops.ts";
import { ADMIN_TOKEN_FILE_ENV, openProgramStore, SERVER_URL_ENV, SERVER_URL_FILE_ENV, serverConfigOf, TOKEN_FILE_ENV } from "../../store.ts";
import { closeEarlierFlights, GONE_CONFIRM_MS } from "../../tower/earlier-flights.ts";
import { ensureFolderAvailable, reconcileFolderClaims, releaseFolderByHand } from "../../tower/folder-claim.ts";
import { giveTower } from "../../tower/give-tower.ts";
import { sessionsOnOldFiles } from "../../tower/old-files.ts";
import { choose } from "../../tower/open.ts";
import { tick } from "../../tower/tick.ts";
import type { Interactive } from "../../tower/types.ts";
gitSandbox();
afterEach(cleanupTestServers);

function serverCtx(ctx: Context, srv: RunningServer, extra: Record<string, string> = {}): Context {
	return {
		...ctx,
		env: {
			...ctx.env,
			[SERVER_URL_FILE_ENV]: srv.urlFile,
			[ADMIN_TOKEN_FILE_ENV]: srv.humanTokenFile,
			...extra,
		},
	};
}

function showSpace(f: ReturnType<typeof fixture>, id: string, folder: string): void {
	const sp = f.world.space(id, folder);
	f.world.shown = { space: id, tab: sp.tabs[0].id };
}
async function expectFolderClaimed(action: () => Promise<unknown>, holder: string, placeKey?: string): Promise<void> {
	let caught: unknown;
	try {
		await action();
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(AirportError);
	expect((caught as AirportError).kind).toBe("folder_claimed");
	if (placeKey !== undefined) {
		expect((caught as AirportError).message).toBe(
			`this folder's tower is already open in workspace ${holder} (if its session ended, close that workspace or its tower terminal in Herdr and open a new tower, or run \`airport tower release ${placeKey}\` in a plain terminal)`,
		);
	} else {
		expect((caught as AirportError).message).toContain(`this folder's tower is already open in workspace ${holder}`);
		expect((caught as AirportError).message).toContain("airport tower release ");
	}
}

describe("program/tower server mode", () => {
	test("giveTower creates the tower on the server, hands over a symlinked controller token, and strips AIRPORT_ADMIN_TOKEN_FILE", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const made = f.world.did("tab.new");
		expect(made).toHaveLength(1);
		const argv = made[0].argv as string[];
		const tokenLink = path.join(paths(f.state, "sp1").dir, "controller.token");
		expect(argv).toContain("-u");
		expect(argv).toContain(ADMIN_TOKEN_FILE_ENV);
		expect(argv).toContain(`${SERVER_URL_FILE_ENV}=${srv.urlFile}`);
		expect(argv).toContain(`${TOKEN_FILE_ENV}=${tokenLink}`);
		expect(argv.some(a => a.startsWith(`${ADMIN_TOKEN_FILE_ENV}=`))).toBe(false);
		expect(argv.some(a => a.includes(srv.humanTokenFile))).toBe(false);

		expect(fs.lstatSync(tokenLink).isSymbolicLink()).toBe(true);
		expect(fs.existsSync(paths(f.state, "sp1").store)).toBe(false);

		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const tower = await admin.agents.getTower("sp1");
		expect(tower.id).toBe("sp1");
		expect(tower.folder).toBe(f.repo);
		expect(tower.controller?.terminal).toBeTruthy();

		const controllerClient = createClient({ baseUrl: srv.url, tokenFile: tokenLink });
		const pad = await controllerClient.scratchpad.list("sp1");
		expect(pad.entries).toEqual([]);
	});

	test("takeUpEarlier defers server tower creation until openController succeeds, then transfers controller state and scratchpad", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const sp1Token = path.join(paths(f.state, "sp1").dir, "controller.token");
		const ctrl1 = createClient({ baseUrl: srv.url, tokenFile: sp1Token });
		await ctrl1.scratchpad.create("sp1", { text: "keep this note across workspace ids", standing_rule: false });
		fs.mkdirSync(paths(f.state, "sp1").ompSessions, { recursive: true });
		fs.writeFileSync(path.join(paths(f.state, "sp1").ompSessions, "session.jsonl"), "{}\n");

		// Simulate sp1 gone (close its tabs so its controller terminal ends) and sp2 opened for the same repo; first make tab.new fail to prove sp2 is left with no controller, no taken_from, and no claim.
		for (const tab of [...f.world.spaces[0].tabs]) f.world.closeTab(tab.id);
		showSpace(f, "sp2", f.repo);
		const failingCtx: Context = {
			...ctx,
			run: async (cmd, opts) => {
				if (cmd[0] === "herdr-app" && cmd[1] === "do" && cmd[2] === "tab.new") {
					return { code: 1, stdout: "", stderr: "simulated tab.new failure" };
				}
				return ctx.run(cmd, opts);
			},
		};
		await expect(giveTower(failingCtx, false)).rejects.toThrow("simulated tab.new failure");
		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const afterFailure = await admin.agents.getTower("sp2");
		expect(afterFailure.controller).toBeNull();
		expect(afterFailure.taken_from).toBeNull();
		expect(await admin.agents.listFolderClaims(folderPlaceKey(f.repo))).toEqual([]);
		// Now let giveTower succeed: sp2 takes up sp1's scratchpad and records taken_from.
		await giveTower(ctx, false);
		const sp2Tower = await admin.agents.getTower("sp2");
		expect(sp2Tower.taken_from).toBe("sp1");
		const sp2Token = path.join(paths(f.state, "sp2").dir, "controller.token");
		const ctrl2 = createClient({ baseUrl: srv.url, tokenFile: sp2Token });
		const pad = await ctrl2.scratchpad.list("sp2");
		expect(pad.entries.map(e => [e.text, e.tower_id])).toEqual([["keep this note across workspace ids", "sp2"]]);
	});

	test("takeUpEarlier in server mode does not take up an unlisted earlier tower from a sibling nested folder of the same git repository", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const pkgA = path.join(f.repo, "packages", "a");
		const pkgB = path.join(f.repo, "packages", "b");
		fs.mkdirSync(pkgA, { recursive: true });
		fs.mkdirSync(pkgB, { recursive: true });
		showSpace(f, "sp-a", pkgA);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const spAToken = path.join(paths(f.state, "sp-a").dir, "controller.token");
		const ctrlA = createClient({ baseUrl: srv.url, tokenFile: spAToken });
		await ctrlA.scratchpad.create("sp-a", { text: "note from package a", standing_rule: false });
		fs.mkdirSync(paths(f.state, "sp-a").ompSessions, { recursive: true });
		fs.writeFileSync(path.join(paths(f.state, "sp-a").ompSessions, "session.jsonl"), "{}\n");

		for (const tab of [...f.world.spaces[0].tabs]) f.world.closeTab(tab.id);
		showSpace(f, "sp-b", pkgB);
		await giveTower(ctx, false);

		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const spBTower = await admin.agents.getTower("sp-b");
		expect(spBTower.place_key).toBe(pkgB);
		expect(spBTower.taken_from).toBeNull();
		const spBToken = path.join(paths(f.state, "sp-b").dir, "controller.token");
		const padB = await createClient({ baseUrl: srv.url, tokenFile: spBToken }).scratchpad.list("sp-b");
		expect(padB.entries).toEqual([]);
		expect((await ctrlA.scratchpad.list("sp-a")).entries.map(e => e.text)).toEqual(["note from package a"]);
		expect(fs.existsSync(path.join(paths(f.state, "sp-a").ompSessions, "session.jsonl"))).toBe(true);
	});

	test("sessionsOnOldFiles and tick operate against server towers without local store.json or airport.db", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const old = await sessionsOnOldFiles(ctx);
		expect(old.some(line => line.includes("controller"))).toBe(true);

		const res = await tick(ctx, false);
		expect(res.errors).toEqual([]);
		expect(res.skipped).toBeUndefined();
	});

	test("closeEarlierFlights runs in server mode via hasTicketStore without local airport.db, writing gone-since and starting successor news", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		let now = 1_000_000;
		const ctx = serverCtx({ ...f.ctx, now: () => now }, srv);
		await giveTower(ctx, false);

		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		await admin.agents.upsertFlight("sp1", "f1", {
			id: "f1",
			title: "gone flight",
			charter: "test",
			repo: { key: f.repo, label: "alpha", main: f.repo },
			terminal: "t99",
			launched: now,
			copy: { path: f.repo, branch: "b1", base: "main" },
		});

		// Close sp1 and open sp2 on the same repo as successor.
		for (const tab of [...f.world.spaces[0].tabs]) f.world.closeTab(tab.id);
		showSpace(f, "sp2", f.repo);
		await giveTower(ctx, false);

		// First sighting writes gone-since even though no local airport.db exists.
		const marker = path.join(paths(f.state, "sp1").dir, "gone-since");
		expect(fs.existsSync(marker)).toBe(false);
		expect(await closeEarlierFlights(ctx)).toEqual([]);
		expect(fs.existsSync(marker)).toBe(true);

		// Second sighting after GONE_CONFIRM_MS starts successor news on the server.
		now += GONE_CONFIRM_MS + 1;
		expect(await closeEarlierFlights(ctx)).toEqual([]);
		expect(await admin.agents.listFlights("sp1")).toEqual([]);
		expect(fs.existsSync(marker)).toBe(false);
		const sp2Token = path.join(paths(f.state, "sp2").dir, "controller.token");
		const ctrl2 = createClient({ baseUrl: srv.url, tokenFile: sp2Token });
		const state = await ctrl2.agents.getControllerState("sp2");
		expect(state.tower_id).toBe("sp2");
		expect(typeof state.log_cursor).toBe("number");
	});

	test("serverConfigOf ignores AIRPORT_HOME and URL-only server mode is refused at start when host home is unknown", async () => {
		expect(serverConfigOf({ AIRPORT_HOME: "/tmp/live-airport" })).toBeUndefined();

		const srv = await startServer(mkHome());
		const f = fixture();
		expect(() =>
			openProgramStore({
				home: f.state,
				env: { AIRPORT_SERVER_URL: srv.url },
			}),
		).toThrow("AIRPORT_SERVER_HOME");
	});

	test("take-up stays retriable while taken-from exists, folder-shared scratchpad needs no take-up of an empty tower, and clears taken-from on final 403 or 409 refusal", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const ctx = serverCtx(f.ctx, srv);
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		await admin.agents.createTower({
			id: "sp-old",
			place_key: f.repo,
			place_path: f.repo,
			repo_label: "alpha",
			controller_terminal_key: "controller:sp-old",
		});
		await admin.agents.updateTower("sp-old", {
			label: "alpha",
			folder: f.repo,
			space_folder: f.repo,
			controller: { terminal: "t-old", tab: "tab-old", since: 1, launched: 1 },
		});
		const oldMinted = await admin.http.mintToken({ role: "controller", tower_id: "sp-old", flight_id: null, terminal_key: "controller:sp-old" });
		await createClient({ baseUrl: srv.url, tokenFile: oldMinted.token_file }).scratchpad.create("sp-old", { text: "Carry this note forward", standing_rule: false });

		// Open a new workspace on the same folder: sp-old has no conversation so it is not taken up, yet sp-new sees sp-old's scratchpad via folder ownership.
		showSpace(f, "sp-new", f.repo);
		await giveTower(ctx, false);
		expect((await admin.agents.getTower("sp-new")).taken_from).toBeNull();
		const spNewToken = path.join(paths(f.state, "sp-new").dir, "controller.token");
		const ctrlNew = createClient({ baseUrl: srv.url, tokenFile: spNewToken });
		expect((await ctrlNew.scratchpad.list("sp-new", { all: true })).entries.map(e => e.text)).toContain("Carry this note forward");

		// If a taken-from marker was left behind after controller save (e.g. failed takeUpTower), the next tick retries and removes it.
		const f3 = fixture();
		const ctx3 = serverCtx(f3.ctx, srv);
		await admin.agents.createTower({
			id: "sp-src3",
			place_key: f3.repo,
			place_path: f3.repo,
			repo_label: "gamma",
			controller_terminal_key: "controller:sp-src3",
		});
		const src3Minted = await admin.http.mintToken({ role: "controller", tower_id: "sp-src3", flight_id: null, terminal_key: "controller:sp-src3" });
		await createClient({ baseUrl: srv.url, tokenFile: src3Minted.token_file }).scratchpad.create("sp-src3", { text: "Deferred retry note", standing_rule: false });
		const spDst3 = f3.world.space("sp-dst3", f3.repo);
		f3.world.shown = { space: "sp-dst3", tab: spDst3.tabs[0].id };
		const dstStore = openProgramStore(ctx3);
		try {
			await dstStore.saveController(
				"sp-dst3",
				{ version: 2, space: "sp-dst3", label: "gamma", folder: f3.repo, spaceFolder: f3.repo, repo: { key: `${f3.repo}/.git`, label: "gamma", main: f3.repo }, flights: [] },
				{ terminal: spDst3.tabs[0].terminals[0], tab: spDst3.tabs[0].id, since: 1, launched: 1 },
			);
		} finally {
			dstStore.dispose();
		}
		const marker3 = path.join(paths(f3.state, "sp-dst3").dir, "taken-from");
		fs.mkdirSync(paths(f3.state, "sp-dst3").dir, { recursive: true });
		fs.writeFileSync(marker3, "sp-src3");
		const res3 = await tick(ctx3, false);
		expect(res3.errors).toEqual([]);
		expect(fs.existsSync(marker3)).toBe(false);
		const dst3Token = path.join(paths(f3.state, "sp-dst3").dir, "controller.token");
		expect((await createClient({ baseUrl: srv.url, tokenFile: dst3Token }).scratchpad.list("sp-dst3", { all: true })).entries.map(e => [e.text, e.tower_id])).toContainEqual(["Deferred retry note", "sp-dst3"]);

		// Final 403 refusal (sp-src3 was already taken up by sp-dst3): reports once and removes taken-from so the next tick succeeds.
		const forbiddenMarker = path.join(paths(f.state, "sp-new").dir, "taken-from");
		fs.writeFileSync(forbiddenMarker, "sp-src3");
		const refused403 = await tick(ctx, false);
		expect(refused403.errors.length).toBe(1);
		expect(fs.existsSync(forbiddenMarker)).toBe(false);
		expect((await tick(ctx, false)).errors).toEqual([]);

		// Final 409 refusal (fresh destination tower already has a scratchpad entry): reports once and removes taken-from so the next tick succeeds.
		const f4 = fixture();
		const ctx4 = serverCtx(f4.ctx, srv);
		await admin.agents.createTower({
			id: "sp-src4",
			place_key: f4.repo,
			place_path: f4.repo,
			repo_label: "delta",
			controller_terminal_key: "controller:sp-src4",
		});
		const src4Mint = await admin.http.mintToken({ role: "controller", tower_id: "sp-src4", flight_id: null, terminal_key: "controller:sp-src4" });
		await createClient({ baseUrl: srv.url, tokenFile: src4Mint.token_file }).scratchpad.create("sp-src4", { text: "Source 4 note", standing_rule: false });
		await admin.http.revokeToken(src4Mint.token_id);
		showSpace(f4, "sp-dst4", f4.repo);
		await giveTower(ctx4, false);
		const dst4Token = path.join(paths(f4.state, "sp-dst4").dir, "controller.token");
		await createClient({ baseUrl: srv.url, tokenFile: dst4Token }).scratchpad.create("sp-dst4", { text: "Already has a note", standing_rule: false });
		const conflictMarker = path.join(paths(f4.state, "sp-dst4").dir, "taken-from");
		fs.writeFileSync(conflictMarker, "sp-src4");
		const refused409 = await tick(ctx4, false);
		expect(refused409.errors.length).toBe(1);
		expect(fs.existsSync(conflictMarker)).toBe(false);
		expect((await tick(ctx4, false)).errors).toEqual([]);
	});
	test("takeUpEarlier in server mode picks an older tower holding a conversation over a newer empty tower even when the folder has scratchpad entries", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const ctx = serverCtx(f.ctx, srv);
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });

		await admin.agents.createTower({
			id: "sp-older",
			place_key: f.repo,
			place_path: f.repo,
			repo_label: "alpha",
			controller_terminal_key: "controller:sp-older",
		});
		await admin.agents.updateTower("sp-older", {
			label: "alpha",
			folder: f.repo,
			space_folder: f.repo,
			controller: { terminal: "t-older", tab: "tab-older", since: 100, launched: 100 },
		});
		fs.mkdirSync(paths(f.state, "sp-older").ompSessions, { recursive: true });
		fs.writeFileSync(path.join(paths(f.state, "sp-older").ompSessions, "conv.jsonl"), "older-session\n");

		await admin.agents.createTower({
			id: "sp-newer-empty",
			place_key: f.repo,
			place_path: f.repo,
			repo_label: "alpha",
			controller_terminal_key: "controller:sp-newer-empty",
		});
		await admin.agents.updateTower("sp-newer-empty", {
			label: "alpha",
			folder: f.repo,
			space_folder: f.repo,
			controller: { terminal: "t-newer", tab: "tab-newer", since: 200, launched: 200 },
		});

		const olderMint = await admin.http.mintToken({
			role: "controller",
			tower_id: "sp-older",
			flight_id: null,
			terminal_key: "controller:sp-older",
		});
		await createClient({ baseUrl: srv.url, tokenFile: olderMint.token_file }).scratchpad.create("sp-older", {
			text: "Shared folder rule",
			standing_rule: true,
		});
		await admin.http.revokeToken(olderMint.token_id);

		showSpace(f, "sp-current", f.repo);
		await giveTower(ctx, false);

		const currentTower = await admin.agents.getTower("sp-current");
		expect(currentTower.taken_from).toBe("sp-older");
		expect(fs.readFileSync(path.join(paths(f.state, "sp-current").ompSessions, "conv.jsonl"), "utf8")).toBe("older-session\n");
		const currentToken = path.join(paths(f.state, "sp-current").dir, "controller.token");
		const pad = await createClient({ baseUrl: srv.url, tokenFile: currentToken }).scratchpad.list("sp-current", { all: true });
		expect(pad.entries.map(e => e.text)).toEqual(["Shared folder rule"]);
	});
	test("local-mode closeEarlierFlights opens ticket store before writing gone-since marker and keeps closing earlier flights prefix", async () => {
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		await giveTower(f.ctx, false);
		const localCtrlCtx: Context = { ...f.ctx, env: { ...f.ctx.env, AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: f.world.spaces[0].tabs[0].terminals[0] } };
		await runOp("new", { input: { id: "f1", title: "Earlier flight", charter: "Work" } }, localCtrlCtx);
		for (const tab of [...f.world.spaces[0].tabs]) f.world.closeTab(tab.id);
		showSpace(f, "sp2", f.repo);
		await giveTower(f.ctx, false);
		// Set airport.db to a newer schema version so openTickets throws TicketError before touching gone-since.
		const db = new Database(path.join(f.state, "airport.db"));
		db.run("PRAGMA user_version = 999");
		db.close();
		const marker = path.join(paths(f.state, "sp1").dir, "gone-since");
		const errors = await closeEarlierFlights(f.ctx);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toMatch(/^closing earlier flights: /);
		expect(fs.existsSync(marker)).toBe(false);
	});
	test("holding a folder refuses open tower, choose, and tick for a second workspace with zero side effects", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		expect((await admin.agents.listFolderClaims(folderPlaceKey(f.repo))).map(c => c.tower_id)).toEqual(["sp1"]);

		// open tower in a second workspace at the same folder refuses with zero side effects.
		showSpace(f, "sp2", f.repo);
		const tabNewBefore = f.world.did("tab.new").length;
		await expectFolderClaimed(() => giveTower(ctx, true), "sp1");
		await expect(admin.agents.getTower("sp2")).rejects.toThrow();
		expect(fs.existsSync(path.join(paths(f.state, "sp2").dir, "controller.token"))).toBe(false);
		expect(f.world.did("tab.new").length).toBe(tabNewBefore);

		// choose refuses before creating a workspace or appending open-tower guidance.
		const quitIn = (folder: string): Interactive => async (cmd, options) => {
			fs.writeFileSync(options.env.LAZYGIT_NEW_DIR_FILE ?? cmd[4], folder);
			return 0;
		};
		const spacesBefore = f.world.spaces.length;
		await expectFolderClaimed(() => choose(ctx, "yazi", f.plain, quitIn(f.repo)), "sp1");
		expect(f.world.did("space.new")).toEqual([]);
		expect(f.world.spaces.length).toBe(spacesBefore);
		expect(f.world.did("tab.new").length).toBe(tabNewBefore);

		// tick skips a second workspace even with a taken-from marker on disk.
		fs.mkdirSync(paths(f.state, "sp2").dir, { recursive: true });
		fs.writeFileSync(path.join(paths(f.state, "sp2").dir, "taken-from"), "sp-old");
		const res = await tick(ctx, true);
		expect(res.created).toEqual([]);
		expect(res.errors).toEqual([]);
		await expect(admin.agents.getTower("sp2")).rejects.toThrow();
		expect(fs.existsSync(path.join(paths(f.state, "sp2").dir, "controller.token"))).toBe(false);
		expect(f.world.did("tab.new").length).toBe(tabNewBefore);
	});

	test("status in a plain workspace at a held folder names the holding workspace and recovery paths", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const sp2 = f.world.space("sp2", f.repo);
		const sp2Ctx: Context = { ...ctx, env: { ...ctx.env, HC_TERMINAL_ID: sp2.tabs[0].terminals[0] } };
		await expectFolderClaimed(() => runOp("status", {}, sp2Ctx), "sp1");

		// An unclaimed plain workspace still reports no tower yet.
		const sp3 = f.world.space("sp3", f.plain);
		const sp3Ctx: Context = { ...ctx, env: { ...ctx.env, HC_TERMINAL_ID: sp3.tabs[0].terminals[0] } };
		await expect(runOp("status", {}, sp3Ctx)).rejects.toThrow("this workspace has no tower yet");
	});

	test("stale-claim cleanup fails closed when hc ls fails or holder terminal is live or still in a tab, and releases once gone", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const placeKey = folderPlaceKey(f.repo);
		const sp1Tower = await admin.agents.getTower("sp1");
		const sp1Terminal = sp1Tower.controller!.terminal;

		// Live controller terminal in a listed workspace: claim stays held.
		expect((await tick(ctx, false)).errors).toEqual([]);
		expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.tower_id)).toEqual(["sp1"]);

		// Unlisted workspace whose controller terminal is still live in hc ls: fail closed, claim stays held.
		const sp1Space = f.world.spaces.splice(0, 1)[0];
		expect((await tick(ctx, false)).errors).toEqual([]);
		expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.tower_id)).toEqual(["sp1"]);
		f.world.spaces.unshift(sp1Space);

		// Finished terminal still sitting in sp1's tab: claim stays held until the tab or workspace is closed.
		f.world.setState(sp1Terminal, "finished");
		expect((await tick(ctx, false)).errors).toEqual([]);
		expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.tower_id)).toEqual(["sp1"]);
		// Close sp1's workspace, but fail hc ls: fail closed, do NOT release claim.
		for (const tab of [...f.world.spaces[0].tabs]) f.world.closeTab(tab.id);
		showSpace(f, "sp2", f.repo);
		f.world.failHc("ls", "internal");
		await expect(giveTower(ctx, true)).rejects.toThrow("already open in workspace sp1");
		expect((await tick(ctx, false)).errors).toEqual([]);
		expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.tower_id)).toEqual(["sp1"]);

		// Once hc ls succeeds again, stale claim is released.
		f.world.hcFail.delete("ls");
		expect((await tick(ctx, false)).errors).toEqual([]);
		expect(await admin.agents.listFolderClaims(placeKey)).toEqual([]);
	});

	test("after an earlier tower closes, giveTower releases its stale claim, takes up its conversation, and claims the folder for the new tower", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const placeKey = folderPlaceKey(f.repo);
		const sp1Claim = (await admin.agents.listFolderClaims(placeKey))[0];
		expect(sp1Claim?.tower_id).toBe("sp1");

		const sp1Token = path.join(paths(f.state, "sp1").dir, "controller.token");
		await createClient({ baseUrl: srv.url, tokenFile: sp1Token }).scratchpad.create("sp1", { text: "carry forward", standing_rule: false });
		fs.mkdirSync(paths(f.state, "sp1").ompSessions, { recursive: true });
		fs.writeFileSync(path.join(paths(f.state, "sp1").ompSessions, "conv.jsonl"), "saved-session\n");

		for (const tab of [...f.world.spaces[0].tabs]) f.world.closeTab(tab.id);
		showSpace(f, "sp2", f.repo);
		await giveTower(ctx, true);

		const sp2Tower = await admin.agents.getTower("sp2");
		expect(sp2Tower.taken_from).toBe("sp1");
		expect(fs.readFileSync(path.join(paths(f.state, "sp2").ompSessions, "conv.jsonl"), "utf8")).toBe("saved-session\n");
		const sp2Claims = await admin.agents.listFolderClaims(placeKey);
		expect(sp2Claims).toHaveLength(1);
		expect(sp2Claims[0].tower_id).toBe("sp2");
		expect(sp2Claims[0].token_id).not.toBe(sp1Claim.token_id);
	});

	test("workspace-id rename handoff releases the unlisted earlier tower's claim and claims for the renamed workspace", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const placeKey = folderPlaceKey(f.repo);
		expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.tower_id)).toEqual(["sp1"]);

		// Rename the workspace id from sp1 to sp2 while keeping its live controller terminal inside sp2's tabs.
		f.world.spaces[0].id = "sp2";
		f.world.shown = { space: "sp2", tab: f.world.spaces[0].tabs[0].id };

		const res = await tick(ctx, false);
		expect(res.errors).toEqual([]);
		expect(res.created).toEqual(["sp2"]);
		expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.tower_id)).toEqual(["sp2"]);
	});

	test("ownShell relaunch is refused when another live tower holds the folder", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		let now = 1_000_000;
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx({ ...f.ctx, now: () => now }, srv);
		await giveTower(ctx, false);

		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const sp1Tower = await admin.agents.getTower("sp1");
		const sp1Term = f.world.terminal(sp1Tower.controller!.terminal);
		// Simulate sp1's omp exiting back to its own shell and releasing its claim on session_shutdown.
		sp1Term.status = null;
		sp1Term.foreground = { name: "zsh", pid: sp1Term.pid, cwd: f.repo, argv: ["/bin/zsh", "-l"] };
		await admin.agents.releaseFolderClaim("sp1");

		// Open sp2 at the same folder so sp2 now holds the live claim.
		showSpace(f, "sp2", f.repo);
		await giveTower(ctx, false);
		expect((await admin.agents.listFolderClaims(folderPlaceKey(f.repo))).map(c => c.tower_id)).toEqual(["sp2"]);

		// Advance past relaunch cooldown and run boot tick + open tower for sp1: neither relaunches omp in sp1's shell.
		now += 120_000;
		const bootRes = await tick(ctx, true);
		expect(bootRes.created).toEqual([]);
		expect(f.world.sent()).toEqual([]);

		f.world.shown = { space: "sp1", tab: f.world.spaces[0].tabs[0].id };
		await expect(giveTower(ctx, true)).rejects.toThrow("already open in workspace sp2");
		expect(f.world.sent()).toEqual([]);

		// Once sp2 closes and its claim is free, relaunching sp1's ownShell via open tower re-claims the folder for sp1.
		for (const tab of [...f.world.spaces[1].tabs]) f.world.closeTab(tab.id);
		await giveTower(ctx, true);
		expect(f.world.sent()).toHaveLength(1);
		expect((await admin.agents.listFolderClaims(folderPlaceKey(f.repo))).map(c => c.tower_id)).toEqual(["sp1"]);
	});

	test("first tick migrates pre-existing live controllers by earliest since, leaves a duplicate live controller running, and reports it", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const ctx = serverCtx(f.ctx, srv);
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const placeKey = folderPlaceKey(f.repo);

		const sp1 = f.world.space("sp1", f.repo);
		const sp2 = f.world.space("sp2", f.repo);
		f.world.setState(sp1.tabs[0].terminals[0], "live", "idle");
		f.world.setState(sp2.tabs[0].terminals[0], "live", "idle");
		const store = openProgramStore(ctx);
		try {
			await store.saveController(
				"sp1",
				{ version: 2, space: "sp1", label: "alpha", folder: f.repo, spaceFolder: f.repo, repo: { key: `${f.repo}/.git`, label: "alpha", main: f.repo }, flights: [] },
				{ terminal: sp1.tabs[0].terminals[0], tab: sp1.tabs[0].id, since: 200, launched: 200 },
			);
			await store.saveController(
				"sp2",
				{ version: 2, space: "sp2", label: "alpha", folder: f.repo, spaceFolder: f.repo, repo: { key: `${f.repo}/.git`, label: "alpha", main: f.repo }, flights: [] },
				{ terminal: sp2.tabs[0].terminals[0], tab: sp2.tabs[0].id, since: 100, launched: 100 },
			);
			await store.ensureControllerToken("sp1");
			await store.ensureControllerToken("sp2");
		} finally {
			store.dispose();
		}

		expect(await admin.agents.listFolderClaims(placeKey)).toEqual([]);
		const res = await tick(ctx, false);
		expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.tower_id)).toEqual(["sp2"]);
		expect(res.errors.some(line => line.includes("sp1") && line.includes("sp2"))).toBe(true);
		// sp1 was left running.
		expect(f.world.terminal(sp1.tabs[0].terminals[0]).state).toBe("live");
		expect(f.world.spaces.find(s => s.id === "sp1")?.tabs.length).toBe(1);
	});

	test("airport tower release is refused in agent sessions and local mode, revokes token and frees claim in a plain terminal, and tick does not re-claim", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const placeKey = folderPlaceKey(f.repo);
		const tokenLink = path.join(paths(f.state, "sp1").dir, "controller.token");
		const rawToken = fs.readFileSync(tokenLink, "utf8").trim();

		const runCli = async (argv: string[], env: NodeJS.ProcessEnv, cwd = f.plain) => {
			const out: string[] = [];
			const err: string[] = [];
			const code = await main(argv, {
				run: f.ctx.run,
				interactive: async () => 0,
				anyKey: async () => {},
				env: { ...env, AIRPORT_HOME: f.state },
				cwd,
				install: f.ctx.install,
				userHome: f.ctx.userHome,
				stdin: async () => "",
				out: line => out.push(line),
				err: line => err.push(line),
				now: f.ctx.now,
				random: f.ctx.random,
				sleep: f.ctx.sleep,
			});
			return { code, out, err };
		};

		// Refused inside controller session and agent shells.
		const asCtrl = await runCli(["tower", "release", f.repo], { ...ctx.env, AIRPORT_ROLE: "controller" });
		expect(asCtrl.code).toBe(1);
		expect(asCtrl.err[0]).toContain("plain terminal");
		const asOmp = await runCli(["tower", "release", f.repo], { ...ctx.env, OMPCODE: "1" });
		expect(asOmp.code).toBe(1);
		expect(asOmp.err[0]).toContain("plain terminal");
		expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.tower_id)).toEqual(["sp1"]);

		// Bad subcommand and local mode refusals.
		const badSub = await runCli(["tower", "other"], ctx.env);
		expect(badSub.code).toBe(1);
		expect(badSub.err[0]).toBe("tower needs release [<folder>]");
		const inLocal = await runCli(["tower", "release", f.repo], { ...f.ctx.env });
		expect(inLocal.code).toBe(1);
		expect(inLocal.err[0]).toBe("folder claims are only used in server mode");

		// Succeeds in a plain terminal: revokes token, clears claim, removes controller.token.
		const released = await runCli(["tower", "release", f.repo], ctx.env);
		expect(released.code).toBe(0);
		expect(released.out).toEqual([`Released folder ${placeKey} (was held by tower sp1) and revoked its controller token.`]);
		expect(await admin.agents.listFolderClaims(placeKey)).toEqual([]);
		expect(fs.lstatSync(tokenLink, { throwIfNoEntry: false })).toBeUndefined();
		await expect(createClient({ baseUrl: srv.url, token: rawToken }).agents.claimFolder("sp1")).rejects.toMatchObject({ status: 401 });

		// Subsequent tick does NOT mint a new token or re-claim for sp1.
		const afterTick = await tick(ctx, false);
		expect(afterTick.errors).toEqual([]);
		expect(await admin.agents.listFolderClaims(placeKey)).toEqual([]);
		expect(fs.lstatSync(tokenLink, { throwIfNoEntry: false })).toBeUndefined();
		// Releasing an unclaimed folder reports no tower holds it (defaulting to cwd).
		const alreadyFree = await runCli(["tower", "release"], ctx.env, f.repo);
		expect(alreadyFree.code).toBe(0);
		expect(alreadyFree.out).toEqual([`no tower holds ${placeKey}`]);
	});

	test("saveController rejects a 409 tower collision whose existing place_key differs", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const ctx = serverCtx(f.ctx, srv);
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		await admin.agents.createTower({
			id: "sp1",
			place_key: folderPlaceKey(f.plain),
			place_path: f.plain,
			repo_label: "plain",
			controller_terminal_key: "controller:sp1",
		});

		const store = openProgramStore(ctx);
		try {
			await expect(
				store.saveController(
					"sp1",
					{ version: 2, space: "sp1", label: "alpha", folder: f.repo, spaceFolder: f.repo, repo: { key: `${f.repo}/.git`, label: "alpha", main: f.repo }, flights: [] },
					{ terminal: "t1", tab: "tb1", since: 1, launched: 1 },
				),
			).rejects.toMatchObject({ kind: "conflict" });
			expect((await admin.agents.getTower("sp1")).place_key).toBe(folderPlaceKey(f.plain));
		} finally {
			store.dispose();
		}
	});

	test("claimBeforeOpen claims before tab.new and saveController: a lost race leaves no tab, no controller, no taken conversation, and revokes a token minted over a dangling symlink", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const ctx = serverCtx(f.ctx, srv);
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const placeKey = folderPlaceKey(f.repo);

		// sp1 exists on server without claiming yet; put a conversation in sp1 to prove takeUpEarlier does not run on refusal.
		await admin.agents.createTower({
			id: "sp1",
			place_key: placeKey,
			place_path: f.repo,
			repo_label: "alpha",
		});
		const sp1Mint = await admin.http.mintToken({
			role: "controller",
			tower_id: "sp1",
			flight_id: null,
			terminal_key: "controller:sp1",
		});
		const sp1Client = createClient({ baseUrl: srv.url, tokenFile: sp1Mint.token_file });
		fs.mkdirSync(paths(f.state, "sp1").ompSessions, { recursive: true });
		fs.writeFileSync(path.join(paths(f.state, "sp1").ompSessions, "conv.jsonl"), "keep-in-sp1\n");

		// Seed a dangling controller.token symlink for sp2 so rollback must compare link targets rather than lstat existence.
		const sp2Dir = paths(f.state, "sp2").dir;
		fs.mkdirSync(sp2Dir, { recursive: true });
		const sp2Link = path.join(sp2Dir, "controller.token");
		fs.symlinkSync(path.join(sp2Dir, "missing-old.tok"), sp2Link);

		showSpace(f, "sp2", f.repo);
		let hcGets = 0;
		let capturedBearer = "";
		const proxy = Bun.serve({
			port: 0,
			async fetch(req) {
				const url = new URL(req.url);
				if (req.method === "POST" && url.pathname === "/api/v1/towers/sp2/claim") {
					capturedBearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
				}
				return fetch(`${srv.url}${url.pathname}${url.search}`, {
					method: req.method,
					headers: req.headers,
					body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
				});
			},
		});
		try {
			const racingCtx: Context = {
				...f.ctx,
				env: {
					...f.ctx.env,
					[SERVER_URL_ENV]: `http://127.0.0.1:${proxy.port}`,
					[ADMIN_TOKEN_FILE_ENV]: srv.humanTokenFile,
				},
				run: async (cmd, opts) => {
					const res = await ctx.run(cmd, opts);
					// Trigger sp1's claim on the 2nd hc get (ensureController's controllerFolder, after checkFolderAvailable and before claimBeforeOpen).
					if (cmd[0] === "hc" && cmd[1] === "get" && ++hcGets === 2) {
						await sp1Client.agents.claimFolder("sp1");
					}
					return res;
				},
			};
			await expectFolderClaimed(() => giveTower(racingCtx, false), "sp1", placeKey);
			expect(capturedBearer).not.toBe("");
			await expect(createClient({ baseUrl: srv.url, token: capturedBearer }).agents.claimFolder("sp2")).rejects.toMatchObject({ status: 401 });
			expect(f.world.did("tab.new")).toHaveLength(0);
			expect(fs.lstatSync(sp2Link, { throwIfNoEntry: false })).toBeUndefined();
			const sp2Tower = await admin.agents.getTower("sp2");
			expect(sp2Tower.controller).toBeNull();
			expect(sp2Tower.taken_from).toBeNull();
			expect(fs.existsSync(path.join(paths(f.state, "sp1").ompSessions, "conv.jsonl"))).toBe(true);
			expect(fs.existsSync(paths(f.state, "sp2").ompSessions)).toBe(false);
			expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.tower_id)).toEqual(["sp1"]);
		} finally {
			proxy.stop(true);
		}
	});

	test("stale and handoff claim releases send expected_token_id CAS so a newer claim is never clobbered", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const placeKey = folderPlaceKey(f.repo);
		const oldClaim = (await admin.agents.listFolderClaims(placeKey))[0];
		expect(oldClaim?.tower_id).toBe("sp1");

		// Close sp1 so Herdr shows sp1 as stale, then replace sp1's claim with a fresh token on the real server.
		for (const tab of [...f.world.spaces[0].tabs]) f.world.closeTab(tab.id);
		const freshMint = await admin.http.mintToken({
			role: "controller",
			tower_id: "sp1",
			flight_id: null,
			terminal_key: "controller:sp1",
		});
		await admin.agents.releaseFolderClaim("sp1", { expectedTokenId: oldClaim.token_id });
		await createClient({ baseUrl: srv.url, tokenFile: freshMint.token_file }).agents.claimFolder("sp1");

		const store = openProgramStore(ctx);
		try {
			const known = new Map((await store.listTowers()).map(entry => [path.basename(entry.paths.dir), entry]));
			const staleViewStore = { ...store, listFolderClaims: async () => [oldClaim] };

			// 1. ensureFolderAvailable stale branch must guard DELETE with expectedTokenId.
			await ensureFolderAvailable(staleViewStore, placeKey, "sp2", [], known, new Map());
			expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.token_id)).toEqual([freshMint.token_id]);

			// 2. reconcileFolderClaims stale branch must guard DELETE with expectedTokenId.
			await reconcileFolderClaims(store, [], known, new Map(), [oldClaim]);
			expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.token_id)).toEqual([freshMint.token_id]);

			// 3. ensureFolderAvailable earlier-tower handoff branch must also guard with expectedTokenId CAS.
			await ensureFolderAvailable(staleViewStore, placeKey, "sp2", [], known, new Map(), "sp1");
			expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.token_id)).toEqual([freshMint.token_id]);
		} finally {
			store.dispose();
		}
	});

	test("adopting an unrecorded controller tab claims the folder, and choose rethrows a post-space.new folder_claimed race cleanly", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const ctx = serverCtx(f.ctx, srv);
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const placeKey = folderPlaceKey(f.repo);

		// 1. Adopt an existing controller tab that has no tower record yet: folder must be claimed for sp1.
		const sp1 = f.world.space("sp1", f.repo);
		await f.world.run(["herdr-app", "do", "tab.new", JSON.stringify({ space: sp1.id, name: "tower", folder: f.repo, argv: ["omp", `--system-prompt-template=${paths(f.state, "sp1").role}`] })]);
		f.world.shown = { space: "sp1", tab: sp1.tabs[1].id };
		await giveTower(ctx, true);
		expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.tower_id)).toEqual(["sp1"]);

		// 2. choose racing a claim that lands right after space.new rethrows folder_claimed without the open-tower suffix.
		await admin.agents.releaseFolderClaim("sp1");
		let claimedAfterSpace = false;
		const sp1Ctrl = createClient({ baseUrl: srv.url, tokenFile: path.join(paths(f.state, "sp1").dir, "controller.token") });
		const raceCtx: Context = {
			...ctx,
			run: async (cmd, opts) => {
				const res = await ctx.run(cmd, opts);
				if (!claimedAfterSpace && cmd[0] === "herdr-app" && cmd[1] === "do" && cmd[2] === "space.new") {
					claimedAfterSpace = true;
					await sp1Ctrl.agents.claimFolder("sp1");
				}
				return res;
			},
		};
		const pickRepo: Interactive = async cmd => {
			const picked = cmd[cmd.indexOf("--chooser-file") + 1];
			fs.writeFileSync(picked, `${f.repo}\n`);
			return 0;
		};
		let caught: unknown;
		try {
			await choose(raceCtx, "yazi", f.repo, pickRepo);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(AirportError);
		expect((caught as AirportError).kind).toBe("folder_claimed");
		expect((caught as AirportError).message).not.toContain("run airport open tower in it");
	});

	test("boot tick restoring two closed towers in the same folder opens only one and does not treat its fresh claim as stale", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const ctx = serverCtx(f.ctx, srv);
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const placeKey = folderPlaceKey(f.repo);

		const sp1 = f.world.space("sp1", f.repo);
		const sp2 = f.world.space("sp2", f.repo);
		const store = openProgramStore(ctx);
		try {
			await store.saveController(
				"sp1",
				{ version: 2, space: "sp1", label: "alpha", folder: f.repo, spaceFolder: f.repo, repo: { key: `${f.repo}/.git`, label: "alpha", main: f.repo }, flights: [] },
				{ terminal: "gone-t1", tab: "gone-tab1", since: 100, launched: 100 },
			);
			await store.saveController(
				"sp2",
				{ version: 2, space: "sp2", label: "alpha", folder: f.repo, spaceFolder: f.repo, repo: { key: `${f.repo}/.git`, label: "alpha", main: f.repo }, flights: [] },
				{ terminal: "gone-t2", tab: "gone-tab2", since: 200, launched: 200 },
			);
		} finally {
			store.dispose();
		}
		expect(sp1.tabs).toHaveLength(1);
		expect(sp2.tabs).toHaveLength(1);

		const res = await tick(ctx, true);
		expect(res.errors).toEqual([]);
		expect(res.created).toEqual(["sp1"]);
		expect(f.world.did("tab.new")).toHaveLength(1);
		expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.tower_id)).toEqual(["sp1"]);
	});

	test("migration skips a controller terminal sitting at a plain shell (status null) and claims only live omp controllers", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const placeKey = folderPlaceKey(f.repo);

		await giveTower(ctx, false);
		// Remove the claim as if sp1 was created before folder claims, and put sp1's controller terminal back at its shell (status: null).
		await admin.agents.releaseFolderClaim("sp1");
		const t1 = f.world.spaces[0].tabs[0].terminals[0];
		f.world.setState(t1, "live", null);
		const res = await tick(ctx, false);
		expect(res.errors).toEqual([]);
		expect(await admin.agents.listFolderClaims(placeKey)).toEqual([]);
	});

	test("server older than program (404 on folder-claims routes): tick records one restart error, still restores existing towers, creates no new tower, and open/choose/status report the same sentence", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const ctx = serverCtx(f.ctx, srv);

		// Create sp1 on the real server, then close its tower tab so a boot tick must restore it.
		showSpace(f, "sp1", f.repo);
		await giveTower(ctx, false);
		for (const tab of [...f.world.spaces[0].tabs]) {
			if (tab.name === "tower") f.world.closeTab(tab.id);
		}
		// Open a plain second workspace sp2 on the same git repo with no tower.
		showSpace(f, "sp2", f.repo);

		// Stand-in HTTP proxy forwarding to the real server but returning 404 on folder-claims routes.
		const proxy = Bun.serve({
			port: 0,
			async fetch(req) {
				const url = new URL(req.url);
				if (url.pathname === "/api/v1/folder-claims" || /^\/api\/v1\/towers\/[^/]+\/claim$/.test(url.pathname)) {
					return new Response("", { status: 404 });
				}
				return fetch(`${srv.url}${url.pathname}${url.search}`, {
					method: req.method,
					headers: req.headers,
					body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
				});
			},
		});
		try {
			const olderCtx: Context = {
				...f.ctx,
				env: {
					...f.ctx.env,
					[SERVER_URL_ENV]: `http://127.0.0.1:${proxy.port}`,
					[ADMIN_TOKEN_FILE_ENV]: srv.humanTokenFile,
				},
			};

			const res = await tick(olderCtx, true);
			expect(res.errors).toEqual(["the airport server is older than the installed airport: run `airport server-agent restart` in a plain terminal"]);
			expect(res.created).toEqual(["sp1"]);

			// open tower, choose, and status (plain workspace) all report the exact same sentence.
			await expect(giveTower(olderCtx, false)).rejects.toThrow("airport server-agent restart");
			const pickRepo: Interactive = async cmd => {
				const picked = cmd[cmd.indexOf("--chooser-file") + 1];
				fs.writeFileSync(picked, `${f.repo}\n`);
				return 0;
			};
			await expect(choose(olderCtx, "yazi", f.repo, pickRepo)).rejects.toThrow("airport server-agent restart");
			const statusCtx: Context = { ...olderCtx, env: { ...olderCtx.env, HC_TERMINAL_ID: f.world.spaces[1].tabs[0].terminals[0] } };
			await expect(runOp("status", {}, statusCtx)).rejects.toThrow("airport server-agent restart");
		} finally {
			proxy.stop(true);
		}
	});

	test("releaseFolderByHand lists held folders when the requested folder has no claim", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const other = path.join(path.dirname(f.repo), "unclaimed");
		fs.mkdirSync(other, { recursive: true });
		const msg = await releaseFolderByHand(ctx, other);
		expect(msg).toContain(`no tower holds ${folderPlaceKey(other)}`);
		expect(msg).toContain(`- ${folderPlaceKey(f.repo)} (workspace sp1)`);
	});

	test("non-boot tick finishes creating a tower after tab.new failed during a take-up", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		fs.mkdirSync(paths(f.state, "sp1").ompSessions, { recursive: true });
		fs.writeFileSync(path.join(paths(f.state, "sp1").ompSessions, "conv.jsonl"), "take-up-me\n");
		for (const tab of [...f.world.spaces[0].tabs]) f.world.closeTab(tab.id);
		showSpace(f, "sp2", f.repo);

		const failingCtx: Context = {
			...ctx,
			run: async (cmd, opts) => {
				if (cmd[0] === "herdr-app" && cmd[1] === "do" && cmd[2] === "tab.new") {
					return { code: 1, stdout: "", stderr: "simulated tab.new failure" };
				}
				return ctx.run(cmd, opts);
			},
		};
		await expect(giveTower(failingCtx, false)).rejects.toThrow("simulated tab.new failure");

		// Next non-boot tick must finish creating sp2 and claim the folder.
		const res = await tick(ctx, false);
		expect(res.errors).toEqual([]);
		expect(res.created).toEqual(["sp2"]);
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const sp2Tower = await admin.agents.getTower("sp2");
		expect(sp2Tower.controller).not.toBeNull();
		expect(sp2Tower.taken_from).toBe("sp1");
		expect((await admin.agents.listFolderClaims(folderPlaceKey(f.repo))).map(c => c.tower_id)).toEqual(["sp2"]);
	});

	test("claim bookkeeping error (non-404) is recorded in tick errors and does not stop restoring existing towers", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);
		for (const tab of [...f.world.spaces[0].tabs]) {
			if (tab.name === "tower") f.world.closeTab(tab.id);
		}

		let failedOnce = false;
		const proxy = Bun.serve({
			port: 0,
			async fetch(req) {
				const url = new URL(req.url);
				if (!failedOnce && req.method === "GET" && url.pathname === "/api/v1/folder-claims") {
					failedOnce = true;
					return new Response(JSON.stringify({ error: "unavailable", message: "restarting" }), {
						status: 503,
						headers: { "content-type": "application/json" },
					});
				}
				return fetch(`${srv.url}${url.pathname}${url.search}`, {
					method: req.method,
					headers: req.headers,
					body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
				});
			},
		});
		try {
			const blipCtx: Context = {
				...f.ctx,
				env: {
					...f.ctx.env,
					[SERVER_URL_ENV]: `http://127.0.0.1:${proxy.port}`,
					[ADMIN_TOKEN_FILE_ENV]: srv.humanTokenFile,
				},
			};
			const res = await tick(blipCtx, true);
			expect(res.errors).toHaveLength(1);
			expect(res.errors[0]).toContain("folder claims:");
			expect(res.created).toEqual(["sp1"]);
		} finally {
			proxy.stop(true);
		}
	});

	test("tower refused by its own claim under an older token releases via CAS and claims under the new token", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const placeKey = folderPlaceKey(f.repo);
		const oldClaim = (await admin.agents.listFolderClaims(placeKey))[0];

		// Close sp1's tower tab and remove its local controller.token link so the next restore mints a fresh token while sp1 still holds the claim under oldClaim.token_id.
		for (const tab of [...f.world.spaces[0].tabs]) {
			if (tab.name === "tower") f.world.closeTab(tab.id);
		}
		fs.rmSync(path.join(paths(f.state, "sp1").dir, "controller.token"), { force: true });

		const res = await tick(ctx, true);
		expect(res.errors).toEqual([]);
		expect(res.created).toEqual(["sp1"]);
		const newClaim = (await admin.agents.listFolderClaims(placeKey))[0];
		expect(newClaim.tower_id).toBe("sp1");
		expect(newClaim.token_id).not.toBe(oldClaim.token_id);
	});

	test("rollback of a reused controller token on tab.new failure releases the claim, keeps the token valid, and allows the next boot tick to restore and claim", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		showSpace(f, "sp1", f.repo);
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const placeKey = folderPlaceKey(f.repo);
		const tokenLink = path.join(paths(f.state, "sp1").dir, "controller.token");
		for (const tab of [...f.world.spaces[0].tabs]) {
			if (tab.name === "tower") f.world.closeTab(tab.id);
		}

		const failingCtx: Context = {
			...ctx,
			run: async (cmd, opts) => {
				if (cmd[0] === "herdr-app" && cmd[1] === "do" && cmd[2] === "tab.new") {
					return { code: 1, stdout: "", stderr: "simulated tab.new failure" };
				}
				return ctx.run(cmd, opts);
			},
		};
		const failed = await tick(failingCtx, true);
		expect(failed.errors).toHaveLength(1);
		expect(await admin.agents.listFolderClaims(placeKey)).toEqual([]);
		expect(fs.existsSync(tokenLink)).toBe(true);
		// Reused token must still be valid (not revoked).
		const pad = await createClient({ baseUrl: srv.url, tokenFile: tokenLink }).scratchpad.list("sp1");
		expect(pad.entries).toEqual([]);

		// Next boot tick restores sp1 and re-claims the folder.
		const recovered = await tick(ctx, true);
		expect(recovered.errors).toEqual([]);
		expect(recovered.created).toEqual(["sp1"]);
		expect((await admin.agents.listFolderClaims(placeKey)).map(c => c.tower_id)).toEqual(["sp1"]);
	});
});
