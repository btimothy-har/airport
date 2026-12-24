/**
 * Behaviour of the server-backed `SessionStore` seam in `omp-session/` against a real Rust server on a temporary home.
 */
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../../client/index.ts";
import { SERVER_URL_ENV, SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { AirportError } from "../../../core/store/store.ts";
import { cleanupTestServers, mkHome, startServer } from "../../../testing/server.ts";
import { gitSandbox } from "../../../testing/world.ts";
import { openSessionStore } from "../../shared/store.ts";

// Host server tests run without `@oh-my-pi/*` view packages installed; stand in the two TUI view imports before loading the rig so production files keep static imports.
mock.module("@oh-my-pi/pi-coding-agent/config/keybindings/keybindings", () => ({
	KeybindingsManager: { inMemory: () => ({ matches: () => false }) },
}));
mock.module("@oh-my-pi/pi-tui/driver/input/decoder", () => ({
	decodeInput: () => [],
}));

const {
	ALPHA,
	boot,
	BRAVO,
	closeRigs,
	CONTROLLER_ENV,
	CONTROLLER_MD,
	CREATED,
	SERVER_FLIGHT_ENV,
	refused,
	REPORT,
	scriptReporter,
	SPACE,
	summaryFile,
	TOWER_NAME,
} = await import("../../../testing/extension-rig.ts");
const { until } = await import("../../../testing/extension-mailbox.ts");

gitSandbox();
afterEach(async () => {
	closeRigs();
	await cleanupTestServers();
});
afterAll(async () => {
	closeRigs();
	await cleanupTestServers();
});

describe("omp-session against the server", () => {
	test("controller and flight sessions read tower and flights from the server without writing local store.json", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: { directUrl: true } });
		await controller.fire("session_start");
		expect(controller.session.name).toBe(TOWER_NAME);
		expect(fs.existsSync(path.join(controller.home, "spaces", controller.space, "store.json"))).toBe(false);

		await controller.server!.admin.agents.createFlight(controller.space, {
			callsign: "a",
			title: "Build seam",
			charter: "Add SessionStore",
			repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main },
			terminal: "t7",
			launched: 1_000,
			copy: { kind: "full", path: "/tmp/wt-a", branch: "wt/a", base: "main" },
		});

		const flight = await boot({ ...SERVER_FLIGHT_ENV, AIRPORT_SPACE: controller.space }, { server: { running: controller.server!.running } });
		await flight.fire("session_start");
		expect(flight.session.name).toBe("\u{f001d} A: Build seam");
		expect(fs.existsSync(path.join(flight.home, "spaces", controller.space, "store.json"))).toBe(false);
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
		await controller.server!.admin.agents.updateTower(controller.space, { reports_enabled: true });
		await controller.fire("session_switch");
		expect(controller.active).toContain("report");

		await controller.server!.admin.agents.updateTower(controller.space, { reports_enabled: false });
		await controller.fire("session_switch");
		expect(controller.active).not.toContain("report");
	});

	test("controller report scrubs ticket titles listed from the server", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: { reportsEnabled: true } });
		expect(await controller.run("ticket", { op: "file", title: "SecretControllerTitle", text: "body" })).toEqual({ text: "filed #1" });
		expect(await controller.run("ticket", { op: "ready", ticket: 1 })).toEqual({ text: "ready, in this order: #1" });

		scriptReporter(controller, summaryFile({ evidence: "saw SecretControllerTitle in log" }));
		expect(await controller.run("report", REPORT)).toEqual({ text: `Reported: ${CREATED}` });
		expect(controller.ghBody()).toContain("<title>");
		expect(controller.ghBody()).not.toContain("SecretControllerTitle");
	});

	test("flight report scrubs blocked ticket titles of its own place even when another flight works in another repo", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV, { server: { reportsEnabled: true } });
		await flight.server!.admin.agents.createFlight(flight.space, {
			callsign: "b",
			title: "Other repo flight",
			charter: "Work elsewhere",
			repo: { key: BRAVO.key, label: BRAVO.label, main: BRAVO.main },
			terminal: "t9",
			launched: 1_000,
			copy: { kind: "full", path: "/tmp/wt-b", branch: "wt/b", base: "main" },
		});
		const created = await flight.server!.admin.tickets.create({
			place_key: ALPHA.main,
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

	test("report fails closed when ticket listing is refused and posts nothing", async () => {
		const flight = await boot({ ...SERVER_FLIGHT_ENV, AIRPORT_REPO: BRAVO.main, AIRPORT_REPO_LABEL: BRAVO.label }, { server: { reportsEnabled: true } });
		scriptReporter(flight, summaryFile({ evidence: "saw a secret title" }));
		expect(await flight.run("report", REPORT)).toEqual(refused("cannot list tickets for another place"));
		expect(flight.ghCalls()).toEqual([]);
	});

	test("flight sessions register, place, and identify themselves on the server, and sessionRow filters by agentId", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV, { server: true });
		const flightRec = (await flight.server!.admin.agents.listFlights(flight.space)).find(f => f.callsign === "a")!;
		await flight.fire("session_start");
		const sessionName = `${flight.space}/a@t7`;
		const initial = await flight.server!.admin.agents.listSessions(flight.space, { flight_id: flightRec.id });
		expect(initial).toMatchObject([{ key: sessionName, terminal: "t7", worktree: flight.dir, omp_session_id: "omp-1" }]);

		const moved = path.join(flight.dir, "moved");
		fs.mkdirSync(moved);
		await flight.fire("before_agent_start", { systemPrompt: [] }, flight.ctx({ cwd: moved }));
		flight.sessionId = "omp-2";
		await flight.fire("session_switch", {}, flight.ctx({ cwd: moved }));

		// Register a sibling flight after `a` so it lists newer; sessionRow must return only the queried flight/agent.
		const sibling = await flight.server!.admin.agents.createFlight(flight.space, {
			callsign: "a0", title: "Sibling", charter: "work",
			repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main }, terminal: "t70", launched: 1_001,
			copy: { kind: "full", path: path.join(flight.dir, "wt-a0"), branch: "wt/a0", base: "main" },
		});
		await flight.server!.admin.agents.registerSession(flight.space, {
			agent_id: sibling.pilot_agent_id, terminal: "t70", run_id: "run_0000000000000099", omp_session_id: "omp-sibling",
		});
		const store = openSessionStore({ [SERVER_URL_FILE_ENV]: flight.server!.running.urlFile, [TOKEN_FILE_ENV]: flight.server!.tokenFile });
		expect(await store.sessionRow(flight.space, flightRec.pilot_agent_id)).toEqual({ key: sessionName, terminal: "t7", worktree: flight.dir, omp: "omp-2" });
		expect(await store.sessionRow(flight.space, sibling.pilot_agent_id)).toEqual({ key: `${flight.space}/a0@t70`, terminal: "t70", worktree: null, omp: "omp-sibling" });
	});

	test("flight start, turn, and session_switch while the server is down notify without throwing, keep mailbox open, and retry once the server returns", async () => {
		const running = await startServer(mkHome());
		const urlFile = path.join(running.home, "dynamic.url");
		fs.writeFileSync(urlFile, "http://127.0.0.1:1\n");
		const admin = createClient({ baseUrl: running.url, token: running.humanToken });
		const towerId = (await admin.agents.createTower({
			place_key: ALPHA.main,
			label: ALPHA.label,
		})).id;
		const flight = await boot({ ...SERVER_FLIGHT_ENV, AIRPORT_SPACE: towerId, [SERVER_URL_FILE_ENV]: urlFile }, { server: { running } });

		await flight.fire("session_start");
		expect(flight.notifications).toContainEqual(["airport: the airport server could not be reached", "warning"]);
		await until(
			"mailbox error notice while server is unreachable",
			() => flight.notifications.some(([msg, level]) => msg === "the airport's mailbox: the airport server could not be reached" && level === "error"),
		);
		// A turn and a session_switch while the server is still down do not reject, and notify with fixed words.
		await flight.fire("before_agent_start", { systemPrompt: [] }, flight.ctx({ cwd: flight.dir }));
		flight.sessionId = "omp-2";
		await flight.fire("session_switch", {}, flight.ctx({ cwd: flight.dir }));
		expect(flight.notifications.filter(([msg]) => msg === "airport: the airport server could not be reached")).toHaveLength(3);

		// Once the server is reachable, the next turn registers, places, and identifies the new session id.
		fs.writeFileSync(urlFile, `${running.url}\n`);
		await flight.fire("before_agent_start", { systemPrompt: [] }, flight.ctx({ cwd: flight.dir }));

		const sessionName = `${flight.space}/a@t7`;
		const flightRec = (await flight.server!.admin.agents.listFlights(flight.space)).find(f => f.callsign === "a")!;
		const rows = await flight.server!.admin.agents.listSessions(flight.space, { flight_id: flightRec.id });
		expect(rows).toMatchObject([{ key: sessionName, worktree: flight.dir, omp_session_id: "omp-2" }]);
	}, 30_000);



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
		expect(fs.existsSync(path.join(controller.home, "scratchpad.db"))).toBe(false);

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
		expect(afterText).toContain("No standing rule stands.");
		expect(afterText).toContain("1 other entry stands");
		expect(afterText).not.toContain("Merge docs on green.");
		// 400, 404, and 409 scratchpad refusals preserve the server's scrubbed rule cause.
		expect(await controller.run("scratchpad", { op: "strike", entry: 1, reason: "again" })).toEqual(
			refused("S1 is struck already"),
		);
		expect(await controller.run("scratchpad", { op: "strike", entry: 99, reason: "missing" })).toEqual(
			refused("no entry S99"),
		);
		expect(await controller.run("scratchpad", { op: "search", limit: 999 })).toEqual(
			refused("limit is 1 to 50"),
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
	}, 15_000);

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
			const store = openSessionStore({ [SERVER_URL_ENV]: rawServer.url.toString(), [TOKEN_FILE_ENV]: tokenFile });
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

	test.each([
		["graceful stop (SIGTERM)", "SIGTERM"],
		["crash (SIGKILL)", "SIGKILL"],
	] as const)("when the server is down (%s), tools answer fixed network-error words, reportsOff fails closed, and lifecycle leaves the name unchanged", async (_label, signal) => {
		const controller = await boot(CONTROLLER_ENV, { server: true });
		await controller.fire("session_start");
		expect(controller.session.name).toBe(TOWER_NAME);
		expect(controller.active).toContain("report");

		await controller.server!.running.stop(signal);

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
	}, 15_000);

	test("empty or unreadable server URL file keeps the address-unreadable words", async () => {
		const controller = await boot(CONTROLLER_ENV, { server: true });
		await controller.fire("session_start");
		const urlFile = controller.server!.running.urlFile;

		fs.writeFileSync(urlFile, "   \n");
		expect(await controller.run("flight", { op: "status" })).toEqual(
			refused("the airport server address could not be read"),
		);

		fs.rmSync(urlFile);
		fs.mkdirSync(urlFile);
		expect(await controller.run("flight", { op: "status" })).toEqual(
			refused("the airport server address could not be read"),
		);
	});
});
