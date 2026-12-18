/**
 * Server-mode behaviour of the `SessionStore` seam in `omp-session/` against a real Rust server on a temporary home.
 */
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { ClientError, createClient } from "../../../client/index.ts";
import { SERVER_URL_ENV, SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { wakeFolder } from "../../../core/store/deliveries.ts";
import { SCRATCHPAD_FILE } from "../../../core/store/scratchpad.ts";
import { AirportError, paths } from "../../../core/store/store.ts";
import { TICKET_FILE } from "../../../core/store/tickets/schema.ts";
import { main as cliMain } from "../../../program/cli/cli.ts";
import { cleanupTestServers, mkHome, startServer } from "../../../testing/server.ts";
import { gitSandbox } from "../../../testing/world.ts";
import { timedFetch } from "../../shared/server/index.ts";
import { localSessionStore, openSessionStore } from "../../shared/store.ts";

// Host server tests run without `@oh-my-pi/*` view packages installed; stand in the two TUI view imports before loading the rig so production files keep static imports.
mock.module("@oh-my-pi/pi-coding-agent/config/keybindings/keybindings", () => ({
	KeybindingsManager: { inMemory: () => ({ matches: () => false }) },
}));
mock.module("@oh-my-pi/pi-tui/driver/input/decoder", () => ({
	decodeInput: () => [],
}));
const { default: flightplanEntry } = await import("../../flight/index.ts");

const {
	ALPHA,
	boot,
	closeRigs,
	CONTROLLER_ENV,
	CONTROLLER_MD,
	FLIGHT_ENV,
	OPAQUE_ZOD,
	refused,
	REPORT,
	scriptReporter,
	SESSION_NAME,
	SPACE,
	summaryFile,
	TOWER_NAME,
} = await import("../../../testing/extension-rig.ts");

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
	test("controller and flight sessions read tower and flights from the server without writing local store.json", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: { directUrl: true } });
		await controller.fire("session_start");
		expect(controller.session.name).toBe(TOWER_NAME);
		expect(fs.existsSync(paths(controller.home, SPACE).store)).toBe(false);

		await controller.server!.admin.agents.upsertFlight(SPACE, "a", {
			id: "a",
			title: "Build seam",
			charter: "Add SessionStore",
			repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main },
			terminal: "t7",
			launched: 1_000,
			copy: { path: "/tmp/wt-a", branch: "wt/a", base: "main" },
		});

		const flight = await boot(FLIGHT_ENV, { server: { running: controller.server!.running } });
		await flight.fire("session_start");
		expect(flight.session.name).toBe("\u{f001d} A: Build seam");
		expect(fs.existsSync(paths(flight.home, SPACE).store)).toBe(false);
	});

	test("needTower refuses with fixed words when no tower exists on the server, and reportsOff fails closed", async () => {
		const controller = await boot(CONTROLLER_ENV, { tower: false, server: true });
		await controller.fire("session_start");
		expect(controller.active).not.toContain("report");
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

	test("report fails closed in server mode while tickets are unported so no unscrubbed issue is posted", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: { reportsEnabled: true } });
		scriptReporter(controller, summaryFile({ evidence: "saw a ticket title" }));

		expect(await controller.run("report", REPORT)).toEqual(refused("tickets is not yet available in server mode"));
		expect(controller.ghCalls()).toEqual([]);
	});

	test("flight sessions register, place, and identify themselves on the server, and sessionRow matches exact key", async () => {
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

		// Register a prefix-matching sibling after `sp1/a@t7` so it lists first (newest first); sessionRow must still match exact key.
		await flight.server!.admin.agents.registerSession(SPACE, { key: `${SESSION_NAME}0`, terminal: "t70" });
		await flight.server!.admin.agents.updateSession(SPACE, `${SESSION_NAME}0`, { terminal: "t70", omp_session_id: "omp-sibling" });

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

	test("flight start, turn, and session_switch while the server is down notify without throwing, keep mailbox open, and retry once the server returns", async () => {
		const running = await startServer(mkHome());
		const urlFile = path.join(running.home, "dynamic.url");
		fs.writeFileSync(urlFile, "http://127.0.0.1:1\n");
		const flight = await boot({ ...FLIGHT_ENV, [SERVER_URL_FILE_ENV]: urlFile }, { server: { running } });
		await flight.server!.admin.agents.createTower({
			id: SPACE,
			place_key: ALPHA.key,
			place_path: ALPHA.main,
			repo_label: ALPHA.label,
		});

		await flight.fire("session_start");
		expect(flight.notifications).toContainEqual(["airport: the airport server could not be reached", "warning"]);
		expect(flight.notifications).toContainEqual([
			"the airport's mailbox: deliveries is not yet available in server mode",
			"warning",
		]);

		// A turn and a session_switch while the server is still down do not reject, and notify with fixed words.
		await flight.fire("before_agent_start", { systemPrompt: [] }, flight.ctx({ cwd: flight.dir }));
		flight.sessionId = "omp-2";
		await flight.fire("session_switch", {}, flight.ctx({ cwd: flight.dir }));
		expect(flight.notifications.filter(([msg]) => msg === "airport: the airport server could not be reached")).toHaveLength(3);

		// Once the server is reachable, the next turn registers, places, and identifies the new session id.
		fs.writeFileSync(urlFile, `${running.url}\n`);
		await flight.fire("before_agent_start", { systemPrompt: [] }, flight.ctx({ cwd: flight.dir }));

		const rows = await flight.server!.admin.agents.listSessions(SPACE, SESSION_NAME);
		expect(rows).toEqual([
			{
				key: SESSION_NAME,
				terminal: "t7",
				worktree: flight.dir,
				omp_session_id: "omp-2",
			},
		]);
	});

	test.each([
		["ticket list", "ticket", { op: "list" }, "tickets is not yet available in server mode"],
		["flight watch", "flight", { op: "watch", seconds: 30 }, "news is not yet available in server mode"],
	] as const)("unported server domain refuses %s in fixed words", async (_case, tool, params, expected) => {
		const controller = await boot(CONTROLLER_ENV, { server: true });
		expect(await controller.run(tool, params)).toEqual(refused(expected));
	});

	test("controller scratchpad tool, standing rules block, and /scratchpad command read and write the server without local scratchpad.db", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: true });
		await controller.fire("session_start");

		const ruleOut = await controller.run("scratchpad", {
			op: "write",
			text: "Merge docs on green.",
			standing_rule: true,
			evidence: "agreed in review",
		});
		expect(ruleOut).toEqual({ text: "S1 written as a standing rule", isError: undefined });

		const noteOut = await controller.run("scratchpad", { op: "write", text: "Wait for report." });
		expect(noteOut).toEqual({ text: "S2 written", isError: undefined });
		expect(fs.existsSync(path.join(controller.home, SCRATCHPAD_FILE))).toBe(false);

		// Standing rules block is injected into the controller's system prompt from the server.
		const started = (await controller.fire("before_agent_start", { systemPrompt: ["base prompt"] })) as {
			systemPrompt: string[];
		};
		const promptText = started.systemPrompt.join("\n");
		expect(promptText).toContain("S1");
		expect(promptText).toContain("Merge docs on green.");
		expect(promptText).not.toContain("Wait for report.");

		// Search and get read from the server.
		const searched = await controller.run("scratchpad", { op: "search", text: "green" });
		expect(searched.isError).toBeUndefined();
		expect(searched.text).toContain("S1");
		expect(searched.text).not.toContain("S2");

		const got = await controller.run("scratchpad", { op: "get", entries: [1, 99] });
		expect(got.isError).toBeUndefined();
		expect(got.text).toContain("Merge docs on green.");
		expect(got.text).toContain("agreed in review");
		expect(got.text).toContain("Not found: S99.");

		// /scratchpad command opens the overlay with server entries.
		const cmd = controller.commands.get("scratchpad")!;
		const mounted = Promise.withResolvers<void>();
		const baseCtx = controller.ctx();
		const closed = cmd.handler("", {
			...baseCtx,
			ui: {
				...baseCtx.ui,
				custom: (factory, options) => {
					const result = baseCtx.ui.custom(factory, options);
					mounted.resolve();
					return result;
				},
			},
		});
		await mounted.promise;
		expect(controller.overlays).toHaveLength(1);
		const shown = controller.overlays[0].component.render(200).join("\n");
		expect(shown).toContain("Merge docs on green.");
		expect(shown).toContain("Wait for report.");
		controller.overlays[0].component.handleInput("q");
		await closed;

		// Strike removes the standing rule from before_agent_start; striking again refuses with fixed words.
		expect(await controller.run("scratchpad", { op: "strike", entry: 1, reason: "superseded" })).toEqual({
			text: "S1 struck",
			isError: undefined,
		});
		const afterStrike = (await controller.fire("before_agent_start", { systemPrompt: ["base prompt"] })) as {
			systemPrompt: string[];
		};
		const afterText = afterStrike.systemPrompt.join("\n");
		expect(afterText).toContain("No standing rule stands in this tower.");
		expect(afterText).toContain("1 other entry stands");
		expect(afterText).not.toContain("Merge docs on green.");
		expect(await controller.run("scratchpad", { op: "strike", entry: 1, reason: "again" })).toEqual(
			refused("the airport server reported a conflict"),
		);

		// Server-down refusal uses fixed words for both the tool and /scratchpad.
		await controller.server!.running.stop();
		expect(await controller.run("scratchpad", { op: "search" })).toEqual(
			refused("the airport server could not be reached"),
		);
		await cmd.handler("", controller.ctx());
		expect(controller.notifications).toContainEqual([
			"scratchpad: the airport server could not be reached",
			"warning",
		]);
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

	test("flightplanEntry runs full pilot plan lifecycle, checker verdicts, refusals, and cached plan view against a real server", async () => {
		const flight = await boot(FLIGHT_ENV, { server: true });
		await flight.fire("session_start");
		const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "airport-fp-srv-"));
		const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-fp-repo-"));
		// Minimal git repo so `flightplan file` and `end` resolve base/commits cleanly.
		Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repoDir });
		Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: repoDir });
		Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: repoDir });
		fs.writeFileSync(path.join(repoDir, "a.txt"), "v1\n");
		Bun.spawnSync(["git", "add", "a.txt"], { cwd: repoDir });
		Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: repoDir });
		Bun.spawnSync(["git", "switch", "-c", "feat/test"], { cwd: repoDir });
		fs.writeFileSync(path.join(repoDir, "a.txt"), "v2\n");
		Bun.spawnSync(["git", "add", "a.txt"], { cwd: repoDir });
		Bun.spawnSync(["git", "commit", "-m", "change"], { cwd: repoDir });
		const headSha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repoDir }).stdout.toString().trim();

		// Temp install dir with `airport` wrapper beside `omp-session/` so `runAirport` executes `program/cli/cli.ts` end to end.
		const repoRoot = path.resolve(import.meta.dir, "../../..");
		const installDir = path.join(tempHome, "install");
		fs.mkdirSync(installDir, { recursive: true });
		fs.symlinkSync(path.join(repoRoot, "client"), path.join(installDir, "client"));
		fs.symlinkSync(path.join(repoRoot, "core"), path.join(installDir, "core"));
		fs.cpSync(path.join(repoRoot, "omp-session"), path.join(installDir, "omp-session"), { recursive: true });
		fs.writeFileSync(
			path.join(installDir, "airport"),
			`#!/bin/sh\nexec "${process.execPath}" "${path.join(repoRoot, "program/cli/cli.ts")}" "$@"\n`,
			{ mode: 0o755 },
		);
		const { default: installedFlightplanEntry } = await import(path.join(installDir, "omp-session/flight/index.ts"));

		const saved = new Map<string, string | undefined>();
		const env: Record<string, string | undefined> = {
			AIRPORT_ROLE: "flight",
			AIRPORT_HOME: tempHome,
			AIRPORT_SPACE: SPACE,
			AIRPORT_FLIGHT: "a",
			HC_TERMINAL_ID: "t7",
			AIRPORT_PID: undefined,
			[SERVER_URL_ENV]: undefined,
			[SERVER_URL_FILE_ENV]: flight.server!.running.urlFile,
			[TOKEN_FILE_ENV]: flight.server!.tokenFile,
		};
		for (const [k, v] of Object.entries(env)) {
			saved.set(k, process.env[k]);
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		try {
			const tools: { name: string; execute: (id: string, params: unknown, sig: unknown, upd: unknown, ctx: ExtensionContext) => Promise<{ content: { text: string }[]; isError?: boolean }> }[] = [];
			const hooks = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
			const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
			const notifications: [string, string][] = [];
			const sent: string[] = [];
			const overlays: { component: { render(w: number): string[]; handleInput(d: string): void; dispose?(): void }; done: () => void }[] = [];
			const timers: { run: () => unknown; ms: number; cleared: boolean }[] = [];
			let onRender: (() => void) | undefined;
			const pi = {
				zod: OPAQUE_ZOD,
				on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => hooks.set(name, [...(hooks.get(name) ?? []), fn]),
				registerTool: (t: (typeof tools)[number]) => tools.push(t),
				registerCommand: (name: string, cmd: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) => commands.set(name, cmd),
				sendMessage: (msg: { content: string }) => { sent.push(msg.content); },
				sendUserMessage: async (text: string) => { sent.push(text); },
				getAllTools: () => [{ name: "task", description: "- `flight-validator` (read-only): checks steps" }],
			} as unknown as ExtensionAPI;

			installedFlightplanEntry(pi);
			const mounted = Promise.withResolvers<void>();
			const ctx = {
				agent: { kind: "main", name: "main", id: "Main", depth: 0 },
				mode: "tui",
				cwd: repoDir,
				hasUI: true,
				ui: {
					notify: (msg: string, level: string) => notifications.push([msg, level]),
					setWidget: () => {},
					custom: (factory: (tui: object, theme: object, keybindings: object, done: () => void) => { render(w: number): string[]; handleInput(d: string): void; dispose?(): void }) => {
						const closed = Promise.withResolvers<void>();
						const done = () => closed.resolve();
						const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
						const component = factory({ requestRender: () => onRender?.() }, theme, { matches: () => false }, done);
						overlays.push({ component, done });
						mounted.resolve();
						return closed.promise.finally(() => component.dispose?.());
					},
				},
				setInterval: (run: () => unknown, ms: number) => {
					const timer = { run, ms, cleared: false };
					timers.push(timer);
					return timer;
				},
				clearTimer: (timer: { cleared: boolean }) => { timer.cleared = true; },
				sessionManager: { getSessionId: () => "omp-plan-1" },
			} as unknown as ExtensionContext;
			const fpTool = tools.find(t => t.name === "flightplan")!;
			const runFp = (params: unknown) => fpTool.execute("call", params, undefined, undefined, ctx);
			const fireHook = async (name: string, event: unknown, hookCtx = ctx) => {
				let last: unknown;
				for (const fn of hooks.get(name) ?? []) last = await fn(event, hookCtx);
				return last;
			};

			// File, start, and end a build step on the server with zero local tickets.db.
			const filed = await runFp({
				op: "file",
				objectives: ["Ship server plans"],
				base: "main",
				steps: [
					{ step: "build", goal: "Build it", criteria: ["Passes tests"] },
					{ step: "review", goal: "Review it" },
				],
			});
			expect(filed.isError).toBeUndefined();
			expect(filed.content[0].text).toContain("filed");
			expect(fs.existsSync(path.join(tempHome, TICKET_FILE))).toBe(false);

			// Control characters in a server 400/409 refusal are scrubbed before reaching the model.
			const ctrlRefusal = await runFp({ op: "start", id: "bad\x1b[31mid" });
			expect(ctrlRefusal.isError).toBe(true);
			expect(ctrlRefusal.content[0].text).not.toContain("\x1b");
			expect(ctrlRefusal.content[0].text).toContain("bad");

			// Server act mappings for add (with after), move (with after), criteria, and drop round-trip through the server.
			expect((await runFp({ op: "add", step: "research:extra", goal: "Check edge", after: "build", reason: "need check" })).isError).toBeUndefined();
			expect((await runFp({ op: "criteria", id: "build", criteria: ["Passes tests", "No leaks"], reason: "tighten" })).isError).toBeUndefined();
			expect((await runFp({ op: "move", id: "extra", after: "build", reason: "keep after build" })).isError).toBeUndefined();
			expect((await runFp({ op: "drop", id: "extra", reason: "no longer needed" })).isError).toBeUndefined();
			const afterEdits = (await runFp({ op: "status" })).content[0].text;
			expect(afterEdits).toContain("No leaks");
			expect(afterEdits).toContain("dropped: no longer needed");

			// Scrubbed server 400/409 refusal passes through as `{ why }`.
			const badEnd = await runFp({ op: "end", id: "build", result: "too early", commits: [headSha] });
			expect(badEnd.isError).toBe(true);
			expect(badEnd.content[0].text).toBe("step build is not started");

			expect((await runFp({ op: "start", id: "build" })).isError).toBeUndefined();
			expect((await runFp({ op: "end", id: "build", result: "done", commits: [headSha] })).content[0].text).toContain("build#1");

			// Checker tool_call rewrites brief; yield verdict records fail #1 and fail #2 -> held.
			const checkerCtx = { ...ctx, agent: { kind: "sub", name: "flight-validator", id: "Chk", depth: 1 } } as unknown as ExtensionContext;
			const dispatchCheck = async (label: string, verdict: "pass" | "fail") => {
				const taskInput = { context: "check", tasks: [{ agent: "flight-validator", task: `Check ${label}`, solutionSpace: "check" }] };
				const rewritten = (await fireHook("tool_call", { toolName: "task", input: taskInput })) as {
					input: { tasks: { task: string }[] };
				};
				expect(rewritten.input.tasks[0].task).toContain("Ship server plans");
				await fireHook(
					"tool_result",
					{
						toolName: "yield",
						isError: false,
						details: {
							status: "success",
							data: {
								step: label,
								verdict,
								explanation: verdict === "pass" ? "looks good" : "missing check",
								findings: verdict === "fail" ? [{ priority: "P1", title: "Bug", evidence: "x" }] : [],
								corrections: [],
							},
						},
					},
					checkerCtx,
				);
			};
			await dispatchCheck("build#1", "fail");
			expect((await runFp({ op: "end", id: "build", result: "try 2", commits: [headSha] })).content[0].text).toContain("build#2");
			await dispatchCheck("build#2", "fail");
			expect((await runFp({ op: "status" })).content[0].text).toContain("(held)");

			// Pilot token is rejected with 403 by the server when attempting `by: "person"`.
			const pilotClient = createClient({ baseUrl: flight.server!.running.url, tokenFile: flight.server!.tokenFile });
			const heldPlan = (await pilotClient.plans.getBySession("omp-plan-1"))!;
			let personErr: unknown;
			try {
				await pilotClient.plans.act(heldPlan.id, { by: "person", act: { op: "stop", reason: "nope" } });
			} catch (error) {
				personErr = error;
			}
			expect(personErr).toBeInstanceOf(ClientError);
			expect((personErr as ClientError).status).toBe(403);

			// Controller answer on the server lifts hold #1 (`by: "controller"`).
			const ctrlToken = await flight.server!.admin.http.mintToken({
				role: "controller",
				tower_id: SPACE,
				flight_id: null,
				terminal_key: `controller:${SPACE}`,
			});
			const ctrlClient = createClient({ baseUrl: flight.server!.running.url, tokenFile: ctrlToken.token_file });
			const continued = await ctrlClient.plans.act(heldPlan.id, {
				by: "controller",
				act: { op: "answer", action: "continue", words: "try again", holds: 1 },
			});
			expect(continued.state).toBe("active");
			expect((await runFp({ op: "status" })).content[0].text).toContain("(active)");

			// A third failed check opens hold #2, which the person lifts via `/flightplan resume` through `runAirport` -> `airport flightplan resume`.
			expect((await runFp({ op: "end", id: "build", result: "try 3", commits: [headSha] })).content[0].text).toContain("build#3");
			await dispatchCheck("build#3", "fail");
			expect((await runFp({ op: "status" })).content[0].text).toContain("(held)");

			// CLI `OMPCODE` guard refuses agent shells before hitting the server.
			const blockedOut: string[] = [];
			const blockedErr: string[] = [];
			const blockedCode = await cliMain(["flightplan", "resume", "omp-plan-1", "2", "carry on"], {
				run: async () => ({ code: 1, stdout: "", stderr: "" }),
				interactive: async () => 1,
				anyKey: async () => {},
				env: { ...process.env, OMPCODE: "1" },
				cwd: repoDir,
				install: tempHome,
				userHome: tempHome,
				stdin: async () => "",
				out: line => blockedOut.push(line),
				err: line => blockedErr.push(line),
				now: Date.now,
				random: Math.random,
				sleep: async () => {},
			});
			expect(blockedCode).toBe(1);
			expect(blockedErr.join("\n")).toBe("flightplan is refused in an agent's shell: use the flightplan tool");

			// Person `/flightplan resume` slash command in server mode routes through `runAirport` -> `airport flightplan resume` using human-token.
			await commands.get("flightplan")!.handler("resume carry on", ctx);
			expect(notifications).toContainEqual(["continued the plan", "info"]);
			expect(sent.some(line => line.includes('continued the plan: "carry on"'))).toBe(true);
			expect((await runFp({ op: "status" })).content[0].text).toContain("(active)");

			// Cached /flightplan plan screen renders from server and refreshes asynchronously on the 1 s tick.
			const viewClosed = commands.get("flightplan")!.handler("", ctx);
			await mounted.promise;
			expect(overlays).toHaveLength(1);
			expect(overlays[0].component.render(120).join("\n")).toContain("Ship server plans");

			// Person `/flightplan stop` slash command in server mode routes through `runAirport` -> `airport flightplan stop` while the screen is open, then tick refresh updates the view.
			await commands.get("flightplan")!.handler("stop user halted", ctx);
			expect(sent.some(line => line.includes('ended the plan: "user halted"'))).toBe(true);
			const refreshed = Promise.withResolvers<void>();
			let seen = 0;
			onRender = () => {
				seen++;
				if (seen >= 2) refreshed.resolve();
			};
			timers[0].run();
			await refreshed.promise;
			expect(overlays[0].component.render(120).join("\n")).toContain("ended");
			overlays[0].done();
			// Calling `/flightplan stop` on an already-ended plan surfaces the server's refusal as a warning without prompting the pilot again.
			const sentBefore = sent.length;
			await commands.get("flightplan")!.handler("stop again", ctx);
			expect(sent).toHaveLength(sentBefore);
			expect(notifications.some(([msg, lvl]) => lvl === "warning" && msg.includes("ended"))).toBe(true);
			await viewClosed;
			expect(timers[0].cleared).toBe(true);

			// Server down -> fixed network-error words.
			await flight.server!.running.stop();
			const downOut = await runFp({ op: "status" });
			expect(downOut.isError).toBe(true);
			expect(downOut.content[0].text).toBe("the plan store could not be used: the airport server could not be reached");

			await fireHook("session_shutdown", {});
		} finally {
			for (const [k, v] of saved) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			fs.rmSync(tempHome, { recursive: true, force: true });
			fs.rmSync(repoDir, { recursive: true, force: true });
		}
	});

	test("localSessionStore news and conditions round-trip the server ConditionEntry and cursor/post_cursor shape", async () => {
		const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "airport-local-news-"));
		const store = localSessionStore(tempHome);
		try {
			await store.markRead(SPACE, {
				cursor: 5,
				post_cursor: 2,
				conditions: [
					{ flight_terminal: "a@t7", condition: "held", hold_number: 3 },
					{ flight_terminal: "b@t8", condition: "blocked" },
				],
			});
			expect(await store.readConditions(SPACE)).toEqual([
				{ flight_terminal: "a@t7", condition: "held", hold_number: 3 },
				{ flight_terminal: "b@t8", condition: "blocked" },
			]);
			const batch = await store.news(SPACE, []);
			expect(batch.cursor).toBe(0);
			expect(batch.post_cursor).toBe(0);
			expect(batch.posts).toEqual([]);
			expect(batch.conditions).toEqual([
				{ flight_terminal: "a@t7", condition: "held", hold_number: 3 },
				{ flight_terminal: "b@t8", condition: "blocked" },
			]);

			await store.forgetConditions(SPACE, [{ flight_terminal: "a@t7", condition: "held", hold_number: 3 }]);
			expect(await store.readConditions(SPACE)).toEqual([{ flight_terminal: "b@t8", condition: "blocked" }]);
		} finally {
			store.dispose();
			fs.rmSync(tempHome, { recursive: true, force: true });
		}
	});

	test("a stalled server that accepts and never responds hits the request deadline and maps to network_error", async () => {
		const sockets = new Set<net.Socket>();
		const stalled = net.createServer(socket => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
		});
		const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "airport-stalled-"));
		try {
			const listening = Promise.withResolvers<void>();
			stalled.listen(0, "127.0.0.1", listening.resolve);
			await listening.promise;
			const port = (stalled.address() as net.AddressInfo).port;
			const tokenFile = path.join(tempHome, "tok");
			fs.writeFileSync(tokenFile, "dummy-token");
			const store = openSessionStore(
				{ [SERVER_URL_ENV]: `http://127.0.0.1:${port}`, [TOKEN_FILE_ENV]: tokenFile },
				tempHome,
				{ timeoutMs: 100 },
			);
			let caught: unknown;
			try {
				await store.loadTower(SPACE);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(AirportError);
			expect((caught as AirportError).kind).toBe("network_error");
			expect((caught as AirportError).message).toBe("the airport server could not be reached");
		} finally {
			for (const socket of sockets) socket.destroy();
			stalled.close();
			fs.rmSync(tempHome, { recursive: true, force: true });
		}
	});

	test("an event stream open longer than the request deadline is not aborted", async () => {
		let sendLater: ReturnType<typeof setTimeout> | undefined;
		const sseServer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch() {
				const encoder = new TextEncoder();
				const body = new ReadableStream({
					start(controller) {
						controller.enqueue(encoder.encode(": connected\n\n"));
						// Genuine wall-clock delay past the 80ms request deadline to prove SSE is not cut by AbortSignal.timeout.
						sendLater = setTimeout(() => {
							controller.enqueue(
								encoder.encode(`id: 1\ndata: ${JSON.stringify({ id: 1, type: "tower.updated", at: 1, tower_id: SPACE })}\n\n`),
							);
						}, 160);
					},
					cancel() {
						clearTimeout(sendLater);
					},
				});
				return new Response(body, {
					status: 200,
					headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
				});
			},
		});
		const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "airport-sse-"));
		const tokenFile = path.join(tempHome, "tok");
		fs.writeFileSync(tokenFile, "dummy-token");
		let stream: ReturnType<ReturnType<typeof createClient>["events"]> | undefined;
		try {
			const client = createClient({
				baseUrl: sseServer.url.toString(),
				tokenFile,
				fetch: timedFetch(80),
			});
			const got = Promise.withResolvers<string>();
			const errors: Error[] = [];
			stream = client.events({
				towerId: SPACE,
				onEvent: event => got.resolve(event.type),
				onError: err => errors.push(err),
			});
			await stream.ready;
			expect(await got.promise).toBe("tower.updated");
			expect(errors).toEqual([]);
		} finally {
			stream?.close();
			clearTimeout(sendLater);
			sseServer.stop(true);
			fs.rmSync(tempHome, { recursive: true, force: true });
		}
	});

	test("raw server error messages never reach the model: errors map to fixed words by code", async () => {
		const rawServer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch() {
				return new Response(JSON.stringify({ error: "internal_error", message: "SECRET-RAW-SERVER-DETAIL" }), {
					status: 500,
					headers: { "content-type": "application/json" },
				});
			},
		});
		const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "airport-raw-err-"));
		const tokenFile = path.join(tempHome, "tok");
		fs.writeFileSync(tokenFile, "dummy-token");
		try {
			const store = openSessionStore(
				{ [SERVER_URL_ENV]: rawServer.url.toString(), [TOKEN_FILE_ENV]: tokenFile },
				tempHome,
			);
			let caught: unknown;
			try {
				await store.loadTower(SPACE);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(AirportError);
			expect((caught as AirportError).message).toBe("the airport server returned an error");
			expect((caught as AirportError).message).not.toContain("SECRET-RAW-SERVER-DETAIL");
		} finally {
			rawServer.stop(true);
			fs.rmSync(tempHome, { recursive: true, force: true });
		}
	});

	test("when the server is down, tools answer fixed network-error words, reportsOff fails closed, and lifecycle leaves the name unchanged", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: true });
		await controller.fire("session_start");
		expect(controller.session.name).toBe(TOWER_NAME);
		expect(controller.active).toContain("report");

		await controller.server!.running.stop();

		// Positive assertion on the exact fixed-word reply the session gets.
		expect(await controller.run("flight", { op: "status" })).toEqual(
			refused("the airport server could not be reached"),
		);

		// Lifecycle leaves the session name unchanged on session_switch, and reportsOff fails closed.
		await controller.fire("session_switch");
		expect(controller.session.name).toBe(TOWER_NAME);
		expect(controller.active).not.toContain("report");
		expect(await controller.run("report", REPORT)).toEqual(
			refused("reporting is turned off here. Tell the user what you saw instead."),
		);
	});
});
