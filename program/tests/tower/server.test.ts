import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { type Context } from "../../../core/host/run.ts";
import { paths } from "../../../core/store/store.ts";
import { cleanupTestServers, mkHome, type RunningServer, startServer } from "../../../testing/server.ts";
import { fixture, gitSandbox } from "../../../testing/world.ts";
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
		expect(pad.entries.map(e => e.text)).toEqual(["keep this note across workspace ids"]);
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

	test("serverConfigOf ignores AIRPORT_HOME and server mode refuses host operations when no host token exists", async () => {
		expect(serverConfigOf({ AIRPORT_HOME: "/tmp/live-airport" })).toBeUndefined();

		const srv = await startServer(mkHome());
		const f = fixture();
		// Pass only AIRPORT_SERVER_URL (no urlFile, no AIRPORT_SERVER_HOME, no AIRPORT_ADMIN_TOKEN_FILE): no host token can be found.
		const store = openProgramStore({
			home: f.state,
			env: { AIRPORT_SERVER_URL: srv.url },
		});
		try {
			await expect(store.ensureControllerToken("sp1")).rejects.toThrow("human-token");
		} finally {
			store.dispose();
		}
	});
});
