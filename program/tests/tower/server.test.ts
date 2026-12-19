import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { type Context } from "../../../core/host/run.ts";
import { paths } from "../../../core/store/store.ts";
import { cleanupTestServers, mkHome, type RunningServer, startServer } from "../../../testing/server.ts";
import { fixture, gitSandbox } from "../../../testing/world.ts";
import { runOp } from "../../flights/ops.ts";
import { ADMIN_TOKEN_FILE_ENV, openProgramStore, SERVER_URL_FILE_ENV, serverConfigOf, TOKEN_FILE_ENV } from "../../store.ts";
import { closeEarlierFlights, GONE_CONFIRM_MS } from "../../tower/earlier-flights.ts";
import { giveTower } from "../../tower/give-tower.ts";
import { sessionsOnOldFiles } from "../../tower/old-files.ts";
import { tick } from "../../tower/tick.ts";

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

		// Simulate sp1 gone (close its tabs so its controller terminal ends) and sp2 opened for the same repo; first make tab.new fail to prove no half-created sp2 tower is left on the server.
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
		await expect(admin.agents.getTower("sp2")).rejects.toThrow();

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
});
