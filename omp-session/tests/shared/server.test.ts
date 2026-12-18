/**
 * Server-mode behaviour of the `SessionStore` seam in `omp-session/` against a real Rust server on a temporary home.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { wakeFolder } from "../../../core/store/deliveries.ts";
import { paths } from "../../../core/store/store.ts";
import { TicketError } from "../../../core/store/tickets/types.ts";
import {
	ALPHA,
	boot,
	closeRigs,
	CONTROLLER_ENV,
	FLIGHT_ENV,
	CONTROLLER_MD,
	OPAQUE_ZOD,
	refused,
	REPORT,
	scriptReporter,
	SESSION_NAME,
	SPACE,
	summaryFile,
	TOWER_NAME,
} from "../../../testing/extension-rig.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../../testing/server.ts";
import { gitSandbox } from "../../../testing/world.ts";
import flightplanEntry from "../../flight/index.ts";
import { localSessionStore, openSessionStore } from "../../shared/store.ts";

gitSandbox();
afterEach(async () => {
	closeRigs();
	await cleanupTestServers();
});
afterAll(async () => {
	closeRigs();
	await cleanupTestServers();
});

describe("omp-session server mode", () => {
	test("controller and flight sessions read tower and flights from the server without local store.json", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: { directUrl: true } });
		expect(fs.existsSync(paths(controller.home, SPACE).store)).toBe(false);
		await controller.fire("session_start");
		expect(controller.session.name).toBe(TOWER_NAME);

		await controller.server!.admin.agents.upsertFlight(SPACE, "a", {
			id: "a",
			title: "Build seam",
			charter: "Add SessionStore",
			repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main },
			terminal: "t7",
			launched: 1_000,
			copy: { path: "/tmp/wt-a", branch: "wt/a", base: "main" },
		});

		const flight = await boot(FLIGHT_ENV, { server: { running: controller.server!.running, createTower: false } });
		expect(fs.existsSync(paths(flight.home, SPACE).store)).toBe(false);
		await flight.fire("session_start");
		expect(flight.session.name).toBe("\u{f001d} A: Build seam");
	});

	test("needTower refuses with fixed words when no tower exists on the server", async () => {
		const controller = await boot(CONTROLLER_ENV, { tower: false, server: { createTower: false } });
		expect(await controller.run("flight", { op: "status" })).toEqual(refused("this workspace has no tower yet"));
	});

	test("server reports_enabled controls report tool activation, prompt lines, and tool refusal", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: { reportsEnabled: false } });
		await controller.fire("session_start");
		expect(controller.active).not.toContain("report");

		const reportLine = CONTROLLER_MD.split("\n").find(line => line.includes("`report`"))!;
		const started = (await controller.fire("before_agent_start", {
			systemPrompt: [`keep this line\n${reportLine}`],
		})) as { systemPrompt: string[] };
		expect(started.systemPrompt[0]).toBe("keep this line");
		expect(await controller.run("report", REPORT)).toEqual(
			refused("reporting is turned off here. Tell the user what you saw instead."),
		);

		// Enabling reports_enabled on the server activates `report` on session_switch; disabling removes it again.
		await controller.server!.admin.agents.updateTower(SPACE, { reports_enabled: true });
		await controller.fire("session_switch");
		expect(controller.active).toContain("report");

		await controller.server!.admin.agents.updateTower(SPACE, { reports_enabled: false });
		await controller.fire("session_switch");
		expect(controller.active).not.toContain("report");
	});

	test("report scrubs flight session ids from the server even while tickets are unported", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: { reportsEnabled: true } });
		await controller.server!.admin.agents.upsertFlight(SPACE, "a", {
			id: "a",
			title: "Build seam",
			charter: "Add SessionStore",
			repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main },
			terminal: "t7",
			launched: 1_000,
			copy: { path: "/tmp/wt-a", branch: "wt/a", base: "main" },
		});
		await controller.server!.admin.agents.registerSession(SPACE, { key: SESSION_NAME, terminal: "t7" });
		await controller.server!.admin.agents.updateSession(SPACE, SESSION_NAME, { terminal: "t7", omp_session_id: "omp-secret-42" });
		scriptReporter(controller, summaryFile({ evidence: "session omp-secret-42 saw the error" }));

		const out = await controller.run("report", REPORT);
		expect(out.isError).toBeUndefined();
		expect(controller.ghBody()).toContain("<session>");
		expect(controller.ghBody()).not.toContain("omp-secret-42");
	});

	test("flight sessions register, place, and identify themselves on the server", async () => {
		const flight = await boot(FLIGHT_ENV, { server: true });
		await flight.fire("session_start");

		const initial = await flight.server!.admin.agents.listSessions(SPACE, SESSION_NAME);
		expect(initial).toEqual([
			{
				key: SESSION_NAME,
				terminal: "t7",
				worktree: flight.dir,
				omp_session_id: "omp-1",
			},
		]);
		const moved = path.join(flight.dir, "moved");
		fs.mkdirSync(moved);
		await flight.fire("before_agent_start", { systemPrompt: [] }, flight.ctx({ cwd: moved }));
		flight.sessionId = "omp-2";
		await flight.fire("session_switch", {}, flight.ctx({ cwd: moved }));

		const updated = await flight.server!.admin.agents.listSessions(SPACE, SESSION_NAME);
		expect(updated).toEqual([
			{
				key: SESSION_NAME,
				terminal: "t7",
				worktree: moved,
				omp_session_id: "omp-2",
			},
		]);
		const store = openSessionStore(
			{ [SERVER_URL_FILE_ENV]: flight.server!.running.urlFile, [TOKEN_FILE_ENV]: flight.server!.tokenFile },
			flight.home,
		);
		expect(await store.sessionRow(SPACE, SESSION_NAME)).toEqual({
			key: SESSION_NAME,
			terminal: "t7",
			worktree: moved,
			omp: "omp-2",
		});
	});

	test.each([
		["ticket list", "ticket", { op: "list" }, "tickets is not yet available in server mode"],
		["scratchpad search", "scratchpad", { op: "search" }, "scratchpad is not yet available in server mode"],
		["flight watch", "flight", { op: "watch", seconds: 30 }, "news is not yet available in server mode"],
	] as const)("unported server domain refuses %s in fixed words", async (_case, tool, params, expected) => {
		const controller = await boot(CONTROLLER_ENV, { server: true });
		expect(await controller.run(tool, params)).toEqual(refused(expected));
	});

	test("server-mode flight mailbox notifies without creating local wake folders", async () => {
		const flight = await boot(FLIGHT_ENV, { server: true });
		await flight.fire("session_start");
		expect(fs.existsSync(wakeFolder(flight.home))).toBe(false);
		expect(flight.notifications).toContainEqual([
			"the airport's mailbox: deliveries is not yet available in server mode",
			"warning",
		]);
	});

	test("flightplanEntry in server mode refuses via SessionStore and guards /flightplan", async () => {
		const running = await startServer(mkHome());
		const minted = await mintTokenFile(running, { role: "pilot", tower_id: SPACE, flight_id: "a", terminal_key: "t7" });
		const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "airport-fp-srv-"));
		const saved = new Map<string, string | undefined>();
		const env: Record<string, string> = {
			AIRPORT_ROLE: "flight",
			AIRPORT_HOME: tempHome,
			AIRPORT_SPACE: SPACE,
			AIRPORT_FLIGHT: "a",
			HC_TERMINAL_ID: "t7",
			[SERVER_URL_FILE_ENV]: running.urlFile,
			[TOKEN_FILE_ENV]: minted.tokenFile,
		};
		for (const [k, v] of Object.entries(env)) {
			saved.set(k, process.env[k]);
			process.env[k] = v;
		}
		delete process.env.AIRPORT_PID;
		try {
			const tools: { name: string; execute: (id: string, params: unknown, sig: unknown, upd: unknown, ctx: ExtensionContext) => Promise<{ content: { text: string }[]; isError?: boolean }> }[] = [];
			const hooks = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
			const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
			const notifications: [string, string][] = [];
			const pi = {
				zod: OPAQUE_ZOD,
				on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => hooks.set(name, [...(hooks.get(name) ?? []), fn]),
				registerTool: (t: (typeof tools)[number]) => tools.push(t),
				registerCommand: (name: string, cmd: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) => commands.set(name, cmd),
				sendMessage: () => {},
				sendUserMessage: async () => {},
				getAllTools: () => [],
			} as unknown as ExtensionAPI;

			flightplanEntry(pi);
			const ctx = {
				agent: { kind: "main", name: "main", id: "Main", depth: 0 },
				cwd: tempHome,
				hasUI: true,
				ui: { notify: (msg: string, level: string) => notifications.push([msg, level]), setWidget: () => {} },
				sessionManager: { getSessionId: () => "omp-1" },
			} as unknown as ExtensionContext;

			const fpTool = tools.find(t => t.name === "flightplan")!;
			const statusOut = await fpTool.execute("call", { op: "status" }, undefined, undefined, ctx);
			expect(statusOut.isError).toBe(true);
			expect(statusOut.content[0].text).toBe("the plan store could not be used: plans is not yet available in server mode");

			await commands.get("flightplan")!.handler("", ctx);
			expect(notifications).toContainEqual([
				"flightplan: the plan store could not be used: plans is not yet available in server mode",
				"warning",
			]);
		} finally {
			for (const [k, v] of saved) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			fs.rmSync(tempHome, { recursive: true, force: true });
		}
	});

	test("localSessionStore.blockTicket refuses in fixed words", async () => {
		const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "airport-local-block-"));
		const store = localSessionStore(tempHome);
		try {
			await expect(store.blockTicket(SPACE, 1, SESSION_NAME, "waiting", undefined, 1_000, false)).rejects.toThrow(TicketError);
			await expect(store.blockTicket(SPACE, 1, SESSION_NAME, "waiting", undefined, 1_000, false)).rejects.toThrow(
				"block is only available in server mode",
			);
		} finally {
			store.dispose();
			fs.rmSync(tempHome, { recursive: true, force: true });
		}
	});

	test("when the server is down, tools answer a plain error, look stays silent, and lifecycle leaves the session name unchanged", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: true });
		await controller.fire("session_start");
		expect(controller.session.name).toBe(TOWER_NAME);

		await controller.server!.running.stop();

		// Tool returns a plain error reply rather than throwing.
		const toolOut = await controller.run("flight", { op: "status" });
		expect(toolOut.isError).toBe(true);
		expect(toolOut.text.length).toBeGreaterThan(0);

		// Look stays silent when the server is down.
		await controller.round();
		expect(controller.sent).toEqual([]);

		// Lifecycle leaves the session name unchanged on session_switch when the server is down.
		await controller.fire("session_switch");
		expect(controller.session.name).toBe(TOWER_NAME);

		// Standing rules block degrades to its unreadable message instead of throwing.
		const turn = (await controller.fire("before_agent_start", { systemPrompt: ["base"] })) as { systemPrompt: string[] };
		expect(turn.systemPrompt.at(-1)).toContain("The standing rules could not be read this turn");
	});
});
