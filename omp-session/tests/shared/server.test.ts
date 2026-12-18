/**
 * Server-mode behaviour of the `SessionStore` seam in `omp-session/` against a real Rust server on a temporary home.
 */
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createClient } from "../../../client/index.ts";
import { SERVER_URL_ENV, SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { wakeFolder } from "../../../core/store/deliveries.ts";
import { AirportError, paths } from "../../../core/store/store.ts";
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
	BRAVO,
	closeRigs,
	CONTROLLER_ENV,
	CONTROLLER_MD,
	CREATED,
	FLIGHT_ENV,
	OPAQUE_ZOD,
	PULL,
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

	test("controller report in server mode scrubs open and blocked ticket titles from the server", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: { reportsEnabled: true } });
		expect(await controller.run("ticket", { op: "file", title: "SecretControllerTitle", text: "body" })).toEqual({ text: "filed #1" });
		expect(await controller.run("ticket", { op: "ready", ticket: 1 })).toEqual({ text: "ready, in this order: #1" });

		scriptReporter(controller, summaryFile({ evidence: "saw SecretControllerTitle in log" }));
		expect(await controller.run("report", REPORT)).toEqual({ text: `Reported: ${CREATED}` });
		expect(controller.ghBody()).toContain("<title>");
		expect(controller.ghBody()).not.toContain("SecretControllerTitle");
	});

	test("flight report in server mode scrubs blocked ticket titles of its own place even when another flight works in another repo", async () => {
		const flight = await boot(FLIGHT_ENV, { server: { reportsEnabled: true } });
		await flight.server!.admin.agents.upsertFlight(SPACE, "b", {
			id: "b",
			title: "Other repo flight",
			charter: "Work elsewhere",
			repo: { key: BRAVO.key, label: BRAVO.label, main: BRAVO.main },
			terminal: "t9",
			launched: 1_000,
			copy: { path: "/tmp/wt-b", branch: "wt/b", base: "main" },
		});
		const created = await flight.server!.admin.tickets.create({
			place_key: ALPHA.key,
			place_label: ALPHA.label,
			title: "SecretFlightBlockedTitle",
			body: "body",
		});
		await flight.server!.admin.tickets.postUpdate(created.id, { state: "ready", text: "ready" });
		expect(await flight.run("ticket", { op: "claim", ticket: created.id })).toEqual({ text: `claimed #${created.id}` });
		expect(await flight.run("ticket", { op: "block", ticket: created.id, text: "waiting on spec" })).toEqual({ text: `blocked #${created.id}` });

		scriptReporter(flight, summaryFile({ evidence: "flight saw SecretFlightBlockedTitle" }));
		expect(await flight.run("report", REPORT)).toEqual({ text: `Reported: ${CREATED}` });
		expect(flight.ghBody()).toContain("<title>");
		expect(flight.ghBody()).not.toContain("SecretFlightBlockedTitle");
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

	test("flightplanEntry in server mode refuses without syncPlans on SessionStore and guards /flightplan", async () => {
		const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "airport-fp-srv-"));
		const saved = new Map<string, string | undefined>();
		const env: Record<string, string | undefined> = {
			AIRPORT_ROLE: "flight",
			AIRPORT_HOME: tempHome,
			AIRPORT_SPACE: SPACE,
			AIRPORT_FLIGHT: "a",
			HC_TERMINAL_ID: "t7",
			AIRPORT_PID: undefined,
			[SERVER_URL_ENV]: "http://127.0.0.1:1",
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

	test("controller ticket operations work end to end against the server: file, ready, list, read, note, under, after, label, colour, and close", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: true });

		expect(await controller.run("ticket", { op: "file", title: "Parent epic", text: "Goal", labels: ["Area-One"] })).toEqual({
			text: "filed #1, with 1 label",
		});
		expect(await controller.run("ticket", { op: "file", title: "First task", text: "Do first", parent: 1 })).toEqual({
			text: "filed #2 under #1",
		});
		expect(await controller.run("ticket", { op: "file", title: "Second task", text: "Do second", after: [2] })).toEqual({
			text: "filed #3, waiting for #2",
		});

		expect(await controller.run("ticket", { op: "ready", tickets: [3, 2], text: "queued together" })).toEqual({
			text: "ready, in this order: #3, #2",
		});
		const listed = await controller.run("ticket", { op: "list" });
		expect(listed.isError).toBeUndefined();
		expect(listed.text.indexOf("#3 [ready] Second task")).toBeLessThan(listed.text.indexOf("#2 [ready] First task"));
		expect(listed.text).toContain("Labels in use: area-one (");

		expect(await controller.run("ticket", { op: "under", tickets: [3], parent: 1 })).toEqual({ text: "#3 is under #1" });
		expect(await controller.run("ticket", { op: "under", tickets: [3] })).toEqual({ text: "#3 has no parent now" });
		expect(await controller.run("ticket", { op: "after", ticket: 3, after: [] })).toEqual({ text: "#3 waits for no ticket now" });
		expect(await controller.run("ticket", { op: "label", ticket: 3, labels: ["bug", "area-one"] })).toEqual({
			text: "#3 has 2 labels now: `ticket read` shows them",
		});
		expect(await controller.run("ticket", { op: "colour", label: "bug", colour: "red" })).toEqual({
			text: "the label is red now",
		});
		expect(await controller.run("ticket", { op: "note", ticket: 3, text: "controller update" })).toEqual({
			text: "noted on #3",
		});

		const read3 = await controller.run("ticket", { op: "read", ticket: 3 });
		expect(read3.text).toContain("Title: Second task");
		expect(read3.text).toContain("labels area-one, bug");
		expect(read3.text).toContain("| controller update");

		expect(await controller.run("ticket", { op: "close", ticket: 2, as: "completed" })).toEqual({
			text: "closed #2 as completed",
		});
		expect(await controller.run("ticket", { op: "close", ticket: 3, as: "dropped", text: "not needed" })).toEqual({
			text: "closed #3 as dropped",
		});
		const closedList = await controller.run("ticket", { op: "list", state: "closed" });
		expect(closedList.text).toContain("#2 [closed] First task");
		expect(closedList.text).toContain("#3 [closed] Second task");
		expect(await controller.run("ticket", { op: "block", ticket: 1, text: "x" })).toEqual(refused("a controller cannot block"));
	});

	test("flight ticket operations work end to end against the server: claim, note, block, reclaim, release, done, and blocked in list", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: true });
		const flight = await boot(FLIGHT_ENV, { server: { running: controller.server!.running } });

		expect(await flight.run("ticket", { op: "file", title: "Flight work", text: "Details" })).toEqual({
			text: "filed #1: the controller decides when it is ready",
		});
		expect(await controller.run("ticket", { op: "ready", ticket: 1 })).toEqual({ text: "ready, in this order: #1" });

		expect(await flight.run("ticket", { op: "claim", ticket: 1, text: "starting now" })).toEqual({ text: "claimed #1" });
		expect(await flight.run("ticket", { op: "note", ticket: 1, text: "first progress", branch: "feat/one" })).toEqual({
			text: "noted on #1",
		});
		// Implicit note does not overwrite an already-recorded branch.
		expect(await flight.run("ticket", { op: "note", ticket: 1, text: "second progress" })).toEqual({
			text: "noted on #1",
		});
		const afterNote = await flight.run("ticket", { op: "read", ticket: 1 });
		expect(afterNote.text).toContain("Branch: feat/one");
		expect(afterNote.text).toContain("| first progress");
		expect(afterNote.text).toContain("| second progress");

		expect(await flight.run("ticket", { op: "block", ticket: 1, text: "blocked on upstream" })).toEqual({
			text: "blocked #1",
		});
		const openList = await flight.run("ticket", { op: "list" });
		expect(openList.text).toContain("#1 [blocked] Flight work");
		const blockedOnly = await flight.run("ticket", { op: "list", state: "blocked" });
		expect(blockedOnly.text).toContain("#1 [blocked] Flight work");
		const claimedOnly = await flight.run("ticket", { op: "list", state: "claimed" });
		expect(claimedOnly.text).toBe("No tickets.");

		// Reclaim from blocked, release preserving branch, claim again and report done.
		expect(await flight.run("ticket", { op: "claim", ticket: 1, text: "unblocked" })).toEqual({ text: "claimed #1" });
		expect(await flight.run("ticket", { op: "release", ticket: 1, text: "pausing" })).toEqual({
			text: "released #1: it is back in the queue",
		});
		const afterRelease = await flight.run("ticket", { op: "read", ticket: 1 });
		expect(afterRelease.text).toContain("Branch: feat/one");

		expect(await flight.run("ticket", { op: "claim", ticket: 1 })).toEqual({ text: "claimed #1" });
		expect(await flight.run("ticket", { op: "done", ticket: 1, text: "all green", pull: PULL, branch: "feat/one" })).toEqual({
			text: "done: #1",
		});
		const afterDone = await flight.run("ticket", { op: "read", ticket: 1 });
		expect(afterDone.text).toContain(`Pull request: ${PULL}`);
		expect(afterDone.text).toContain("| all green");
	});

	test("multi-ticket operations report which tickets succeeded when a later ticket fails, using fixed server error words", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: true });
		const flight = await boot(FLIGHT_ENV, { server: { running: controller.server!.running } });

		await controller.run("ticket", { op: "file", title: "One", text: "a" });
		await controller.run("ticket", { op: "file", title: "Two", text: "b" });

		const partialReady = await controller.run("ticket", { op: "ready", tickets: [1, 999] });
		expect(partialReady).toEqual(refused("not found on the airport server (succeeded: #1; failed at #999)"));

		await controller.run("ticket", { op: "ready", ticket: 2 });
		await flight.run("ticket", { op: "claim", ticket: 1 });
		// Ticket #2 is ready, not claimed, so done succeeds on #1 and fails on #2 with a conflict.
		const partialDone = await flight.run("ticket", { op: "done", tickets: [1, 2], text: "finished" });
		expect(partialDone).toEqual(refused("the airport server reported a conflict (succeeded: #1; failed at #2)"));

		const partialUnder = await controller.run("ticket", { op: "under", tickets: [2, 999], parent: 1 });
		expect(partialUnder).toEqual(refused("not found on the airport server (succeeded: #2; failed at #999)"));
	});
});
