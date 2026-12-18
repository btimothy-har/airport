import { Database } from "bun:sqlite";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { type Context } from "../../../core/host/run.ts";
import { paths } from "../../../core/store/store.ts";
import type { LogKind } from "../../../core/store/tickets/types.ts";
import { cleanupTestServers, mkHome, type RunningServer, startServer } from "../../../testing/server.ts";
import { fixture, gitSandbox } from "../../../testing/world.ts";
import { type Board, boardJson, type Page, pageJson } from "../../board/board.ts";
import { main } from "../../cli/cli.ts";
import { ADMIN_TOKEN_FILE_ENV, openProgramStore, SERVER_URL_FILE_ENV } from "../../store.ts";
import { giveTower } from "../../tower/give-tower.ts";
gitSandbox();
afterEach(cleanupTestServers);

function serverCtx(ctx: Context, srv: RunningServer): Context {
	return {
		...ctx,
		env: {
			...ctx.env,
			[SERVER_URL_FILE_ENV]: srv.urlFile,
			[ADMIN_TOKEN_FILE_ENV]: srv.humanTokenFile,
		},
	};
}

describe("program/board and program/cli server mode", () => {
	test("boardJson and pageJson read tickets, children, and repos from the server with empty watch paths", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const sp = f.world.space("sp1", f.repo);
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const ctrlToken = path.join(paths(f.state, "sp1").dir, "controller.token");
		const ctrl = createClient({ baseUrl: srv.url, tokenFile: ctrlToken });
		const parent = await ctrl.tickets.create({
			place_key: f.repo,
			place_label: "alpha",
			title: "Parent epic",
			body: "Epic body",
		});
		await ctrl.tickets.postUpdate(parent.id, { state: "ready", text: "ready" });
		const child = await ctrl.tickets.create({
			place_key: f.repo,
			place_label: "alpha",
			title: "Child task",
			body: "Child body",
			parent: parent.id,
		});

		const board = JSON.parse(await boardJson(ctx, "sp1", {})) as Board;
		expect(board.watch).toBe("");
		expect(board.watchFile).toBe("");
		expect(board.queues.find(q => q.id === "ready")?.rows.map(r => r.title)).toEqual(["Parent epic"]);
		expect(board.queues.find(q => q.id === "new")?.rows.map(r => r.title)).toEqual(["Child task"]);

		const page = JSON.parse(await pageJson(ctx, parent.id, "sp1")) as Page;
		expect(page.id).toBe(parent.id);
		expect(page.title).toBe("Parent epic");
		expect(page.under).toEqual([{ id: child.id, title: "Child task", badge: expect.objectContaining({ text: "new" }) }]);

		await expect(boardJson(ctx, "sp9", {})).rejects.toThrow("this workspace has no tower yet");
	});

	test("CLI `airport board` and `airport ticket <n> --json` run against the server", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const sp = f.world.space("sp1", f.repo);
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const ctrlToken = path.join(paths(f.state, "sp1").dir, "controller.token");
		const ctrl = createClient({ baseUrl: srv.url, tokenFile: ctrlToken });
		const ticket = await ctrl.tickets.create({
			place_key: f.repo,
			place_label: "alpha",
			title: "CLI board ticket",
			body: "Body text",
		});

		const out: string[] = [];
		const err: string[] = [];
		const io = {
			run: ctx.run,
			interactive: async () => 0,
			anyKey: async () => {},
			env: { ...ctx.env, AIRPORT_HOME: f.state },
			cwd: f.repo,
			install: f.install,
			userHome: f.userHome,
			stdin: async () => "",
			out: (text: string) => out.push(text),
			err: (text: string) => err.push(text),
			now: ctx.now,
			random: ctx.random,
			sleep: ctx.sleep,
		};

		expect(await main(["board", "sp1", "--scope", "tower"], io)).toBe(0);
		expect(err).toEqual([]);
		const board = JSON.parse(out.pop()!) as Board;
		expect(board.watch).toBe("");
		expect(board.queues.find(q => q.id === "new")?.rows.map(r => r.title)).toEqual(["CLI board ticket"]);

		expect(await main(["ticket", String(ticket.id), "--json", "--space", "sp1"], io)).toBe(0);
		const page = JSON.parse(out.pop()!) as Page;
		expect(page.title).toBe("CLI board ticket");
	});

	test("server-mode boardJson tower scope excludes a controller ticket filed under another place", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const sp = f.world.space("sp1", f.repo);
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const ctrlToken = path.join(paths(f.state, "sp1").dir, "controller.token");
		const ctrl = createClient({ baseUrl: srv.url, tokenFile: ctrlToken });
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		await ctrl.tickets.create({
			place_key: f.repo,
			place_label: "alpha",
			title: "Own place ticket",
			body: "Body",
		});
		const other = await admin.tickets.create({
			place_key: "/other/repo",
			place_label: "beta",
			title: "Other place ticket",
			body: "Body",
		});
		// Simulate a legacy/migrated ticket filed by controller:sp1 in another place.
		const db = new Database(path.join(srv.home, "airport.db"));
		try {
			db.run("UPDATE tickets SET filed_by = ? WHERE id = ?", ["controller:sp1", other.id]);
		} finally {
			db.close();
		}

		const board = JSON.parse(await boardJson(ctx, "sp1", { scope: "tower" })) as Board;
		const titles = board.queues.flatMap(q => q.rows.map(r => r.title));
		expect(titles).toEqual(["Own place ticket"]);
		expect(board.filters[0].choices.map(c => c.id)).toEqual(["tower", f.repo, "/other/repo", "all"]);

		const allBoard = JSON.parse(await boardJson(ctx, "sp1", { scope: "all" })) as Board;
		expect(allBoard.queues.flatMap(q => q.rows.map(r => r.title)).sort()).toEqual(["Other place ticket", "Own place ticket"]);
	});
	test("pageJson rethrows a non-AirportError from loadTower", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const sp = f.world.space("sp1", f.repo);
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const ctrlToken = path.join(paths(f.state, "sp1").dir, "controller.token");
		const ctrl = createClient({ baseUrl: srv.url, tokenFile: ctrlToken });
		const ticket = await ctrl.tickets.create({
			place_key: f.repo,
			place_label: "alpha",
			title: "Non-AirportError propagation",
			body: "Body",
		});

		const originalFetch = globalThis.fetch;
		globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/towers/sp1")) {
				const err = new Error("tower load aborted");
				err.name = "AbortError";
				return Promise.reject(err);
			}
			return originalFetch(input, init);
		}) as typeof fetch;
		try {
			await expect(pageJson(ctx, ticket.id, "sp1")).rejects.toThrow("tower load aborted");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("server-mode store classifies listed latest and ticket view consistently across real ticket lifecycles", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const sp = f.world.space("sp1", f.repo);
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);

		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const ctrlToken = path.join(paths(f.state, "sp1").dir, "controller.token");
		const ctrl = createClient({ baseUrl: srv.url, tokenFile: ctrlToken });
		const p1Mint = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "f1", terminal_key: "t101" });
		const p2Mint = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "f2", terminal_key: "t102" });
		const pilot1 = createClient({ baseUrl: srv.url, tokenFile: p1Mint.token_file });
		const pilot2 = createClient({ baseUrl: srv.url, tokenFile: p2Mint.token_file });
		const placeKey = f.repo;
		const p1Author = "sp1/f1@t101";
		const p2Author = "sp1/f2@t102";
		const ctrlAuthor = "controller:sp1";

		const cases: Array<{
			name: string;
			setup: (id: number) => Promise<void>;
			expectedLatest:
				| { type: "note"; author: string }
				| { type: "log"; kind: LogKind; author: string; text: string };
			expectedViewLogKinds: LogKind[];
			expectedViewNoteBodies: string[];
		}> = [
			{
				name: "initial filing",
				setup: async () => {},
				expectedLatest: { type: "log", kind: "filed", author: ctrlAuthor, text: "" },
				expectedViewLogKinds: ["filed"],
				expectedViewNoteBodies: [],
			},
			{
				name: "note on new",
				setup: async id => {
					await ctrl.tickets.postUpdate(id, { state: "new", text: "clarification" });
				},
				expectedLatest: { type: "note", author: ctrlAuthor },
				expectedViewLogKinds: ["filed"],
				expectedViewNoteBodies: ["clarification"],
			},
			{
				name: "promote with text",
				setup: async id => {
					await ctrl.tickets.postUpdate(id, { state: "ready", text: "priority for sprint" });
				},
				expectedLatest: { type: "log", kind: "promoted", author: ctrlAuthor, text: "priority for sprint" },
				expectedViewLogKinds: ["filed", "promoted"],
				expectedViewNoteBodies: ["priority for sprint"],
			},
			{
				name: "note on ready",
				setup: async id => {
					await ctrl.tickets.postUpdate(id, { state: "ready", text: "ready" });
					await ctrl.tickets.postUpdate(id, { state: "ready", text: "extra context" });
				},
				expectedLatest: { type: "note", author: ctrlAuthor },
				expectedViewLogKinds: ["filed", "promoted"],
				expectedViewNoteBodies: ["ready", "extra context"],
			},
			{
				name: "claim with text",
				setup: async id => {
					await ctrl.tickets.postUpdate(id, { state: "ready", text: "ready" });
					await pilot1.tickets.postUpdate(id, { state: "claimed", text: "starting" });
				},
				expectedLatest: { type: "log", kind: "claimed", author: p1Author, text: "" },
				expectedViewLogKinds: ["filed", "promoted", "claimed"],
				expectedViewNoteBodies: ["ready", "starting"],
			},
			{
				name: "holder note after controller note on claimed ticket",
				setup: async id => {
					await ctrl.tickets.postUpdate(id, { state: "ready", text: "ready" });
					await pilot1.tickets.postUpdate(id, { state: "claimed", text: "starting" });
					await ctrl.tickets.postUpdate(id, { state: "claimed", text: "check-in" });
					// toListedTicket detects a take-over via at === claimedAt, so the holder's next note must land in a later millisecond.
					await Bun.sleep(2);
					await pilot1.tickets.postUpdate(id, { state: "claimed", text: "making progress" });
				},
				expectedLatest: { type: "note", author: p1Author },
				expectedViewLogKinds: ["filed", "promoted", "claimed"],
				expectedViewNoteBodies: ["ready", "starting", "check-in", "making progress"],
			},
			{
				name: "take-over claim by another pilot",
				setup: async id => {
					await ctrl.tickets.postUpdate(id, { state: "ready", text: "ready" });
					await pilot1.tickets.postUpdate(id, { state: "claimed", text: "start" });
					await ctrl.tickets.assign(id, { terminal_key: "t102", seen_holder: p1Author, text: "take over" });
					await pilot2.tickets.postUpdate(id, { state: "claimed", text: "taking over" });
				},
				expectedLatest: { type: "log", kind: "claimed", author: p2Author, text: "" },
				expectedViewLogKinds: ["filed", "promoted", "claimed", "claimed"],
				expectedViewNoteBodies: ["ready", "start", "taking over"],
			},
			{
				name: "note by new holder after take-over",
				setup: async id => {
					await ctrl.tickets.postUpdate(id, { state: "ready", text: "ready" });
					await pilot1.tickets.postUpdate(id, { state: "claimed", text: "start" });
					await ctrl.tickets.assign(id, { terminal_key: "t102", seen_holder: p1Author, text: "take over" });
					await pilot2.tickets.postUpdate(id, { state: "claimed", text: "taking over" });
					// toListedTicket detects a take-over via at === claimedAt, so the new holder's next note must land in a later millisecond.
					await Bun.sleep(2);
					await pilot2.tickets.postUpdate(id, { state: "claimed", text: "progress update" });
				},
				expectedLatest: { type: "note", author: p2Author },
				expectedViewLogKinds: ["filed", "promoted", "claimed", "claimed"],
				expectedViewNoteBodies: ["ready", "start", "taking over", "progress update"],
			},
			{
				name: "note on blocked",
				setup: async id => {
					await ctrl.tickets.postUpdate(id, { state: "ready", text: "ready" });
					await pilot1.tickets.postUpdate(id, { state: "claimed", text: "start" });
					await pilot1.tickets.postUpdate(id, { state: "blocked", text: "waiting on API" });
					await pilot1.tickets.postUpdate(id, { state: "blocked", text: "still waiting" });
				},
				expectedLatest: { type: "note", author: p1Author },
				expectedViewLogKinds: ["filed", "promoted", "claimed", "blocked"],
				expectedViewNoteBodies: ["ready", "start", "still waiting"],
			},
			{
				name: "unblock from blocked to claimed",
				setup: async id => {
					await ctrl.tickets.postUpdate(id, { state: "ready", text: "ready" });
					await pilot1.tickets.postUpdate(id, { state: "claimed", text: "start" });
					await pilot1.tickets.postUpdate(id, { state: "blocked", text: "waiting on API" });
					await pilot1.tickets.postUpdate(id, { state: "claimed", text: "API ready" });
				},
				expectedLatest: { type: "log", kind: "claimed", author: p1Author, text: "" },
				expectedViewLogKinds: ["filed", "promoted", "claimed", "blocked", "claimed"],
				expectedViewNoteBodies: ["ready", "start", "API ready"],
			},
			{
				name: "release from claimed keeps reason",
				setup: async id => {
					await ctrl.tickets.postUpdate(id, { state: "ready", text: "ready" });
					await pilot1.tickets.postUpdate(id, { state: "claimed", text: "start" });
					await pilot1.tickets.postUpdate(id, { state: "ready", text: "blocked by infra" });
				},
				expectedLatest: { type: "log", kind: "released", author: p1Author, text: "blocked by infra" },
				expectedViewLogKinds: ["filed", "promoted", "claimed", "released"],
				expectedViewNoteBodies: ["ready", "start"],
			},
			{
				name: "note on done",
				setup: async id => {
					await ctrl.tickets.postUpdate(id, { state: "ready", text: "ready" });
					await pilot1.tickets.postUpdate(id, { state: "claimed", text: "start" });
					await pilot1.tickets.postUpdate(id, { state: "done", text: "all green" });
					await ctrl.tickets.postUpdate(id, { state: "done", text: "reviewing now" });
				},
				expectedLatest: { type: "note", author: ctrlAuthor },
				expectedViewLogKinds: ["filed", "promoted", "claimed", "done"],
				expectedViewNoteBodies: ["ready", "start", "all green", "reviewing now"],
			},
			{
				name: "closed with reason and text",
				setup: async id => {
					await ctrl.tickets.postUpdate(id, { state: "closed", closed_as: "merged", text: "merged in pr#99" });
				},
				expectedLatest: { type: "log", kind: "closed", author: ctrlAuthor, text: "merged" },
				expectedViewLogKinds: ["filed", "closed"],
				expectedViewNoteBodies: [],
			},
		];

		const store = openProgramStore(ctx);
		try {
			for (const c of cases) {
				const created = await ctrl.tickets.create({
					place_key: placeKey,
					place_label: "alpha",
					title: c.name,
					body: "Details",
				});
				await c.setup(created.id);
				const listed = (await store.listTickets("sp1", [placeKey])).find(t => t.id === created.id);
				expect(listed).toBeDefined();
				const view = await store.getTicket("sp1", created.id);
				expect(view).toBeDefined();
				const latestAt = Math.max(...view!.log.map(e => e.at), ...view!.notes.map(n => n.at));
				expect({
					row: c.name,
					latest: listed!.latest,
					log: view!.log.map(entry => entry.kind),
					notes: view!.notes.map(note => note.body),
				}).toEqual({
					row: c.name,
					latest: { ...c.expectedLatest, at: latestAt },
					log: c.expectedViewLogKinds,
					notes: c.expectedViewNoteBodies,
				});
			}
		} finally {
			store.dispose();
		}
	});

	test("server-mode board disambiguates duplicate labels using the full folder path rather than its grandparent", async () => {
		const srv = await startServer(mkHome());
		const f = fixture();
		const sp = f.world.space("sp1", f.repo);
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		const ctx = serverCtx(f.ctx, srv);
		await giveTower(ctx, false);
		const admin = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		await admin.tickets.create({ place_key: "/work/one/app", place_label: "app", title: "One app", body: "Body" });
		await admin.tickets.create({ place_key: "/work/two/app", place_label: "app", title: "Two app", body: "Body" });

		const board = JSON.parse(await boardJson(ctx, "sp1", {})) as Board;
		const scopeTexts = board.filters[0].choices.map(c => c.text);
		expect(scopeTexts).toContain("app (/work/one/app)");
		expect(scopeTexts).toContain("app (/work/two/app)");
	});
});
