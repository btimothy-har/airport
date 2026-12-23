/**
 * A real omp of the pinned release (as controller and as pilot) against a real Rust server on a temporary home,
 * scripted only by the stand-in model provider.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient, readUrlFile, type AirportClient } from "../../../client/index.ts";
import { folderPlaceKey } from "../../../core/host/run.ts";
import { SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { partsOf, type ProviderRequest, type Reply, resultText, standInProvider } from "../../../testing/provider.ts";
import { cleanHostEnv, cleanupTestServers, mintTokenFile, mkHome, type RunningServer, startServer } from "../../../testing/server.ts";
import { git, gitSandbox } from "../../../testing/world.ts";

const REPO_ROOT = path.join(import.meta.dir, "..", "..", "..");
const EXTENSION_FLAG = `--extension=${path.join(REPO_ROOT, "omp-session", "shared", "extension.ts")}`;
const TOWER_LABEL = "team";
const FLIGHT_ID = "a";
const TERMINAL = "t1";
const OUTAGE_NOTICE = "the airport's mailbox: the airport server could not be reached";
gitSandbox();

const openProcs: Bun.Subprocess[] = [];
const openProviders: { stop: () => void }[] = [];
const scratchDirs: string[] = [];

function ompBinary(): string {
	const omp = Bun.which("omp");
	if (!omp) throw new Error("`omp` not found on PATH");
	return omp;
}

function scratch(): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-omp-srv-")));
	scratchDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (openProcs.length) {
		const proc = openProcs.pop()!;
		try {
			proc.kill();
			await proc.exited;
		} catch {
			// already exited
		}
	}
	while (openProviders.length) openProviders.pop()!.stop();
	await cleanupTestServers();
});

afterAll(() => {
	for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Removes ANSI CSI and OSC escape sequences so terminal output can be matched as plain text. */
const stripAnsi = (raw: string): string =>
	raw
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");

/** Polls `holds` until true or 30 s elapses. */
async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
	for (const end = Date.now() + 30_000; !(await holds()); await Bun.sleep(100)) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
	}
}

/** Extracts all plain-text blocks from user messages of a provider request. */
const userTexts = (request: ProviderRequest): string[] =>
	request.messages
		.filter(m => m.role === "user")
		.flatMap(m => (typeof m.content === "string" ? [m.content] : partsOf(m).flatMap(p => (p.type === "text" && p.text ? [p.text] : []))));

const toolTurns = (requests: ProviderRequest[]): ProviderRequest[] =>
	requests.filter(r => r.tools?.length && !userTexts(r).some(t => t.includes("<composer-prediction>")));

interface TestWorld {
	towerId: string;
	repo: string;
	placeKey: string;
	worktree: string;
	server: RunningServer;
	human: AirportClient;
	controller: AirportClient;
	pilot: AirportClient;
	controllerEnv: (providerUrl: string) => Record<string, string | undefined>;
	pilotEnv: (providerUrl: string) => Record<string, string | undefined>;
	restartServer: () => Promise<void>;
}

/** Builds an isolated scratch agent/XDG environment so host omp settings and plugins never leak into native runs. */
function isolatedOmpEnv(root: string, roleTag: string, providerUrl: string): Record<string, string | undefined> {
	const base = path.join(root, `omp-${roleTag}`);
	const [homeDir, agentDir, cfgDir, xdgCfg, xdgData, xdgState, xdgCache] = ["home", "agent", "cfg", "xdg-cfg", "xdg-data", "xdg-state", "xdg-cache"].map(name => path.join(base, name));
	for (const folder of [homeDir, agentDir, cfgDir, xdgCfg, xdgData, xdgState, xdgCache]) fs.mkdirSync(folder, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "config.yml"), "setupVersion: 2\nstartup:\n  setupWizard: false\n");
	return cleanHostEnv({
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		HOME: homeDir,
		PI_CODING_AGENT_DIR: agentDir,
		PI_CONFIG_DIR: cfgDir,
		XDG_CONFIG_HOME: xdgCfg,
		XDG_DATA_HOME: xdgData,
		XDG_STATE_HOME: xdgState,
		XDG_CACHE_HOME: xdgCache,
		ANTHROPIC_BASE_URL: providerUrl,
		ANTHROPIC_API_KEY: "placeholder-no-requests-are-sent",
	});
}

/** Starts a fresh Rust server with one git-repo tower, one flight, and minted controller + pilot tokens. */
async function startWorld(opts: { withFlight?: boolean } = {}): Promise<TestWorld> {
	const dir = scratch();
	const repo = path.join(dir, "repo");
	const worktree = path.join(dir, "wt-a");
	const airportHome = path.join(dir, "airport-home");
	for (const folder of [repo, airportHome]) fs.mkdirSync(folder, { recursive: true });
	const placeKey = folderPlaceKey(repo);
	git(repo, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(repo, "README.md"), "hi\n");
	git(repo, "add", "README.md");
	git(repo, "commit", "-q", "-m", "init");
	git(repo, "worktree", "add", "-q", "-b", "wt/a", worktree);

	const home = mkHome();
	let server = await startServer(home);
	const human = createClient({ baseUrl: readUrlFile(server.urlFile), tokenFile: server.humanTokenFile });
	const createdTower = await human.agents.createTower({
		place_key: placeKey,
		place_path: repo,
		repo_label: TOWER_LABEL,
	});
	const towerId = createdTower.id;
	await human.agents.updateTower(towerId, {
		label: TOWER_LABEL,
		repo: { key: placeKey, label: TOWER_LABEL, main: repo },
	});
	if (opts.withFlight ?? true) {
		await human.agents.upsertFlight(towerId, FLIGHT_ID, {
			id: FLIGHT_ID,
			title: "Test flight",
			charter: "Live omp test",
			repo: { key: placeKey, label: TOWER_LABEL, main: repo },
			terminal: TERMINAL,
			launched: 1_000,
			copy: { path: worktree, branch: "wt/a", base: "main" },
		});
	}
	const controllerMint = await mintTokenFile(server, { role: "controller", tower_id: towerId, terminal_key: `controller:${towerId}` });
	const pilotMint = await mintTokenFile(server, { role: "pilot", tower_id: towerId, flight_id: FLIGHT_ID, terminal_key: TERMINAL });
	const controller = createClient({ baseUrl: readUrlFile(server.urlFile), tokenFile: controllerMint.tokenFile });
	const pilot = createClient({ baseUrl: readUrlFile(server.urlFile), tokenFile: pilotMint.tokenFile });

	return {
		towerId,
		repo,
		placeKey,
		worktree,
		get server() {
			return server;
		},
		human,
		controller,
		pilot,
		controllerEnv: (providerUrl: string) => ({
			...isolatedOmpEnv(dir, "controller", providerUrl),
			AIRPORT_ROLE: "controller",
			AIRPORT_SPACE: towerId,
			AIRPORT_HOME: airportHome,
			[SERVER_URL_FILE_ENV]: server.urlFile,
			[TOKEN_FILE_ENV]: controllerMint.tokenFile,
		}),
		pilotEnv: (providerUrl: string) => ({
			...isolatedOmpEnv(dir, "pilot", providerUrl),
			AIRPORT_ROLE: "flight",
			AIRPORT_SPACE: towerId,
			HC_TERMINAL_ID: TERMINAL,
			AIRPORT_FLIGHT: FLIGHT_ID,
			AIRPORT_REPO: placeKey,
			AIRPORT_REPO_LABEL: TOWER_LABEL,
			AIRPORT_MAIN: repo,
			AIRPORT_HOME: airportHome,
			[SERVER_URL_FILE_ENV]: server.urlFile,
			[TOKEN_FILE_ENV]: pilotMint.tokenFile,
		}),
		restartServer: async () => {
			server = await startServer(home);
		},
	};
}

/** Spawns a real interactive omp in a PTY and waits for its first terminal title draw. */
async function spawnInteractive(cwd: string, env: Record<string, string | undefined>) {
	let output = "";
	const decoder = new TextDecoder();
	const proc = Bun.spawn([ompBinary(), "--no-session", "--no-title", EXTENSION_FLAG], {
		cwd,
		env,
		terminal: { cols: 160, rows: 40, data: (_terminal, chunk) => void (output += decoder.decode(chunk, { stream: true })) },
	});
	openProcs.push(proc);
	await until("omp's first terminal title", () => output.includes("\x1b]0;π"));
	return {
		screen: () => stripAnsi(output),
		stop: async () => {
			proc.kill();
			await proc.exited;
		},
	};
}

/** Runs a real omp in print mode to completion. */
async function runPrint(cwd: string, env: Record<string, string | undefined>): Promise<void> {
	const proc = Bun.spawn([ompBinary(), "-p", "--no-session", "--no-title", EXTENSION_FLAG, "hi"], {
		cwd,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	openProcs.push(proc);
	const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new Error(`omp exited ${code}: ${stderr}`);
}

/** Waits until the pilot's extension has registered its session and omp_session_id on the server. */
async function waitForPilotRegistered(world: TestWorld): Promise<void> {
	const key = `${world.towerId}/${FLIGHT_ID}@${TERMINAL}`;
	await until("pilot session registered on server", async () => {
		const rows = await world.human.agents.listSessions(world.towerId, key);
		return rows.some(row => row.key === key && Boolean(row.omp_session_id));
	});
}

describe("a real omp against the real Rust server", () => {
	test("an idle pilot receives an assignment made through the server, its model sees the envelope, and the delivery is acked as idle_started", async () => {
		const world = await startWorld();
		const ticket = await world.controller.tickets.create({ place_key: world.placeKey, place_label: TOWER_LABEL, title: "Fix cache", body: "Details." });
		await world.controller.tickets.postUpdate(ticket.id, { state: "ready", text: "ready" });

		const provider = standInProvider(["text"]);
		openProviders.push(provider);
		const pilot = await spawnInteractive(world.worktree, world.pilotEnv(provider.url));
		await waitForPilotRegistered(world);

		const assigned = await world.controller.tickets.assign(ticket.id, {
			terminal_key: TERMINAL,
			text: "Please start on this.",
		});
		expect(assigned.delivery_id).toBeNumber();
		const deliveryId = assigned.delivery_id!;
		await until("assignment delivery delivered", async () => (await world.human.deliveries.get(deliveryId)).state === "delivered");
		const settled = await world.human.deliveries.get(deliveryId);
		await until("provider turn with assignment", () => toolTurns(provider.requests).length >= 1);
		await pilot.stop();

		expect(settled.ack_mode).toBe("idle_started");

		const turns = toolTurns(provider.requests);
		const texts = userTexts(turns[0]);
		const expectedHead = `[from the controller (message ${settled.nonce})]`;
		const expectedFoot = `[end of message ${settled.nonce}]`;
		const match = texts.find(t => t.includes(expectedHead));
		expect(match).toBeDefined();
		expect(match).toContain(`Ticket #${ticket.id} has been assigned to you.`);
		expect(match).toContain("Please start on this.");
		expect(match).toContain(expectedFoot);
	}, 120_000);

	test("a message sent while a pilot's turn is running arrives as a mid-turn aside and is acked as queued_aside", async () => {
		const world = await startWorld();
		let deliveryId = 0;
		let deliveryNonce = "";
		let turnCount = 0;

		const provider = standInProvider(async () => {
			turnCount++;
			if (turnCount === 1) {
				// Pilot is mid-turn while waiting for this provider reply; send a direct delivery now.
				const created = await world.controller.deliveries.create({
					tower_id: world.towerId,
					terminal_key: TERMINAL,
					kind: "direct",
					sender: "controller",
					payload: "Mid-turn steering note.",
				});
				deliveryId = created.delivery.id;
				deliveryNonce = created.delivery.nonce;
				await until("busy delivery delivered", async () => (await world.human.deliveries.get(deliveryId)).state === "delivered");
				return { tool: "bash", input: { command: "true" } };
			}
			return "text";
		});
		openProviders.push(provider);

		const pilot = await spawnInteractive(world.worktree, world.pilotEnv(provider.url));
		await waitForPilotRegistered(world);

		await world.controller.deliveries.create({
			tower_id: world.towerId,
			terminal_key: TERMINAL,
			kind: "direct",
			sender: "controller",
			payload: "Begin work.",
		});
		await until("second provider turn with aside", () => toolTurns(provider.requests).length >= 2);
		const settled = await world.human.deliveries.get(deliveryId);
		await pilot.stop();

		expect(settled.ack_mode).toBe("queued_aside");

		const secondTurn = toolTurns(provider.requests)[1];
		const expectedEnvelope = `[from the controller (message ${deliveryNonce})]\nMid-turn steering note.\n[end of message ${deliveryNonce}]`;
		expect(userTexts(secondTurn)).toContain(expectedEnvelope);
	}, 120_000);

	test("the board tool is registered and usable in both roles, and a post mentioning a pilot arrives in the prompt-taught envelope", async () => {
		const world = await startWorld();

		// Start live pilot that reads the topic and posts a reply when the mention arrives.
		const pilotProvider = standInProvider([
			{ tool: "board", input: { op: "read", topic: 1 } },
			{ tool: "board", input: { op: "post", topic: 1, text: "Pilot reply on board." } },
			"text",
		]);
		openProviders.push(pilotProvider);
		const pilot = await spawnInteractive(world.worktree, world.pilotEnv(pilotProvider.url));
		await waitForPilotRegistered(world);

		// Controller creates a topic mentioning flight `a` and lists topics.
		const controllerProvider = standInProvider([
			{ tool: "board", input: { op: "post", title: "Release sync", text: "Check the lockfile.", mentions: [FLIGHT_ID] } },
			{ tool: "board", input: { op: "topics" } },
			"text",
		]);
		openProviders.push(controllerProvider);
		await runPrint(world.repo, world.controllerEnv(controllerProvider.url));

		await until("pilot replied on board", async () => {
			const topic = await world.human.messageBoard.getTopic(1);
			return topic.posts.length >= 2;
		});
		await until("pilot provider turn with board post result", () => toolTurns(pilotProvider.requests).length >= 3);
		await pilot.stop();

		// Controller checks: board tool registered, post and topics succeeded.
		const cTurns = toolTurns(controllerProvider.requests);
		expect(cTurns[0].tools!.map(t => t.name.replace(/^_/, ""))).toContain("board");
		const cResults = cTurns.slice(1, 3).map(r => partsOf(r.messages.at(-1))[0]);
		expect(cResults.map(r => r?.is_error ?? false)).toEqual([false, false]);
		expect(resultText(cResults[1])).toContain("Release sync");

		// Pilot checks: board tool registered, mention arrived in prompt-taught envelope, read & post succeeded.
		const pTurns = toolTurns(pilotProvider.requests);
		expect(pTurns[0].tools!.map(t => t.name.replace(/^_/, ""))).toContain("board");
		const mention = userTexts(pTurns[0]).find(t => t.includes("on message board topic #1"));
		expect(mention).toMatch(/^\[from the controller on message board topic #1 \(message [0-9a-f]+\)\]\nTopic: Release sync\n\nCheck the lockfile\.\n\[end of message [0-9a-f]+\]$/);
		const pResults = pTurns.slice(1, 3).map(r => partsOf(r.messages.at(-1))[0]);
		expect(pResults.map(r => r?.is_error ?? false)).toEqual([false, false]);
		expect(resultText(pResults[0])).toContain("Check the lockfile.");

		const topic = await world.human.messageBoard.getTopic(1);
		expect(topic.posts.map(p => p.text)).toEqual(["Check the lockfile.", "Pilot reply on board."]);
	}, 120_000);

	test("the controller's SSE stream receives pushed unread counts from the server and flight updates shows them and moves the cursors", async () => {
		const world = await startWorld({ withFlight: false });
		const provider = standInProvider([
			{ tool: "flight", input: { op: "updates" } },
			"text",
		]);
		openProviders.push(provider);
		const controller = await spawnInteractive(world.repo, world.controllerEnv(provider.url));
		await until("controller SSE stream became live", async () => {
			const row = (await world.human.agents.listSessions(world.towerId, `controller:${world.towerId}`)).find(r => r.key === `controller:${world.towerId}`);
			return row?.presence === "live";
		});

		const beforeState = await world.human.agents.getControllerState(world.towerId);
		const filed = await world.pilot.tickets.create({ place_key: world.placeKey, place_label: TOWER_LABEL, title: "Follow-up work", body: "Spotted during build." });
		await until("controller pushed count triggered flight updates and completed turn", () => toolTurns(provider.requests).length >= 2);
		const afterState = await world.human.agents.getControllerState(world.towerId);
		const turnsAfterRead = toolTurns(provider.requests).length;
		await Bun.sleep(1_500);
		await controller.stop();

		const turns = toolTurns(provider.requests);
		expect(userTexts(turns[0]).some(t => t.startsWith("1 unread update from your flights."))).toBe(true);
		const updatesResult = partsOf(turns[1].messages.at(-1))[0];
		expect(updatesResult?.is_error ?? false).toBe(false);
		expect(resultText(updatesResult)).toContain(`#${filed.id}`);
		expect(afterState.log_cursor).toBeGreaterThan(beforeState.log_cursor);
		expect((await world.human.agents.getControllerInbox(world.towerId)).updates).toEqual([]);
		expect(turns.slice(turnsAfterRead).map(userTexts)).toEqual([]);
	}, 120_000);

	test("a pilot message arriving during the controller's reply after flight updates still delivers a count-only line once idle", async () => {
		const world = await startWorld({ withFlight: false });
		let turn = 0;
		const provider = standInProvider(async () => {
			turn++;
			if (turn === 1) return { tool: "flight", input: { op: "updates" } };
			if (turn === 2) {
				// flight updates has returned and marked message 1 read; controller is still mid-turn replying.
				await world.pilot.messageBoard.createTopic(world.towerId, { title: "Second", text: "secret-second-pilot-note" });
				return "text";
			}
			return "text";
		});
		openProviders.push(provider);
		const controller = await spawnInteractive(world.repo, world.controllerEnv(provider.url));
		await until("controller SSE stream became live", async () => {
			const row = (await world.human.agents.listSessions(world.towerId, `controller:${world.towerId}`)).find(r => r.key === `controller:${world.towerId}`);
			return row?.presence === "live";
		});

		await world.pilot.messageBoard.createTopic(world.towerId, { title: "First", text: "secret-first-pilot-note" });
		await until("controller received second unread count turn after reply", () => toolTurns(provider.requests).length >= 3);
		await controller.stop();

		const turns = toolTurns(provider.requests);
		const secondTurnTexts = turns[2].messages.flatMap(m =>
			typeof m.content === "string" ? [m.content] : partsOf(m).flatMap(p => (p.type === "text" && p.text ? [p.text] : [])),
		);
		const countLines = secondTurnTexts.filter(t => t.startsWith("1 unread update from your flights."));
		expect(countLines).toHaveLength(2);
		expect(countLines.every(t => !t.includes("secret-second-pilot-note"))).toBe(true);
	}, 120_000);

	test("a pilot message arriving mid-turn delivers as a custom aside at the next step boundary without interrupting the running tool", async () => {
		const world = await startWorld({ withFlight: false });
		let turn = 0;
		const provider = standInProvider(async () => {
			turn++;
			if (turn === 1) {
				// Controller is mid-turn waiting on this provider reply; post a board message so the SSE aside queues before the tool step boundary.
				await world.pilot.messageBoard.createTopic(world.towerId, { title: "Mid-turn", text: "secret-mid-turn-body" });
				await Bun.sleep(200);
				return { tool: "flight", input: { op: "status" } };
			}
			return "text";
		});
		openProviders.push(provider);
		const controller = await spawnInteractive(world.repo, world.controllerEnv(provider.url));
		await until("controller SSE stream became live", async () => {
			const row = (await world.human.agents.listSessions(world.towerId, `controller:${world.towerId}`)).find(r => r.key === `controller:${world.towerId}`);
			return row?.presence === "live";
		});

		// Start turn 1 with a user prompt (no unread window open yet).
		const proc = openProcs.at(-1)!;
		proc.terminal!.write("check status\r");
		await until("controller received mid-turn aside on second provider request", () => toolTurns(provider.requests).length >= 2);
		await controller.stop();

		const turns = toolTurns(provider.requests);
		const secondReq = turns[1];
		const toolResult = secondReq.messages.flatMap(m => partsOf(m)).find(p => p.type === "tool_result");
		expect(toolResult?.is_error ?? false).toBe(false);
		const asideMsg = secondReq.messages.find(m => m.role === "system");
		expect(asideMsg).toBeDefined();
		const asideTexts = typeof asideMsg!.content === "string"
			? [asideMsg!.content]
			: partsOf(asideMsg!).flatMap(p => (p.type === "text" && p.text ? [p.text] : []));
		expect(asideTexts).toEqual([
			"1 unread update from your flights. Reminder: as controller you think with the user and coordinate your flights. You need not read these updates at once, and you may tell the user to wait.",
		]);
		expect(asideTexts[0]).not.toContain("secret-mid-turn-body");
	}, 120_000);
	test("stopping and restarting the server under a live pilot reports the outage once in fixed words, reconnects, and delivers a post-restart message", async () => {
		const world = await startWorld();
		const provider = standInProvider(["text"]);
		openProviders.push(provider);

		const pilot = await spawnInteractive(world.worktree, world.pilotEnv(provider.url));
		await waitForPilotRegistered(world);
		// Give the SSE stream a moment to finish its initial open before stopping the server.
		await Bun.sleep(400);
		const beforeUrl = world.server.url;
		await world.server.stop();
		expect(fs.existsSync(world.server.urlFile)).toBe(false);
		await until("pilot outage notice shown on screen", () => pilot.screen().includes(OUTAGE_NOTICE));
		// Wait across several SSE retry backoffs (100ms, 200ms, 400ms) while still down: the notice must appear only once.
		await Bun.sleep(800);
		const outageCount = pilot.screen().split(OUTAGE_NOTICE).length - 1;
		// Hold the old port while restarting so the OS cannot hand the restarted server the same ephemeral port.
		const hold = Bun.listen({ hostname: "127.0.0.1", port: Number(new URL(beforeUrl).port), socket: { data() {} } });
		try {
			await world.restartServer();
		} finally {
			hold.stop(true);
		}
		expect(world.server.url).not.toBe(beforeUrl);
		const afterRestart = await world.controller.deliveries.create({
			tower_id: world.towerId,
			terminal_key: TERMINAL,
			kind: "direct",
			sender: "controller",
			payload: "Back online after restart.",
		});
		await until("post-restart delivery delivered", async () => (await world.human.deliveries.get(afterRestart.delivery.id)).state === "delivered");
		await until("provider turn with post-restart delivery", () => toolTurns(provider.requests).length >= 1);
		await pilot.stop();

		expect(outageCount).toBe(1);
		const settled = await world.human.deliveries.get(afterRestart.delivery.id);
		expect(settled.ack_mode).toBe("idle_started");
		const turns = toolTurns(provider.requests);
		const expected = `[from the controller (message ${afterRestart.delivery.nonce})]\nBack online after restart.\n[end of message ${afterRestart.delivery.nonce}]`;
		expect(userTexts(turns[0])).toContain(expected);
	}, 120_000);

	test("the ticket tool works across controller and pilot roles (file, claim with no text, block, done) and surfaces a server refusal's reason to the model", async () => {
		const world = await startWorld();

		// Controller files a ticket and promotes it to ready.
		const controllerProvider = standInProvider([
			{ tool: "ticket", input: { op: "file", title: "Ship feature", text: "Details here." } },
			{ tool: "ticket", input: { op: "ready", ticket: 1 } },
			"text",
		]);
		openProviders.push(controllerProvider);
		await runPrint(world.repo, world.controllerEnv(controllerProvider.url));

		const cTurns = toolTurns(controllerProvider.requests);
		const cAnswers = cTurns.slice(1, 3).map(r => partsOf(r.messages.at(-1))[0]);
		expect(cAnswers.map(a => a?.is_error ?? false)).toEqual([false, false]);
		expect(resultText(cAnswers[0])).toContain("#1");

		// Pilot claims with no text, blocks, re-claims with no text, reports done, and hits a server refusal on a done ticket.
		const pilotScript: Reply[] = [
			{ tool: "ticket", input: { op: "claim", ticket: 1 } },
			{ tool: "ticket", input: { op: "block", ticket: 1, text: "Waiting on API key" } },
			{ tool: "ticket", input: { op: "claim", ticket: 1 } },
			{ tool: "ticket", input: { op: "done", ticket: 1, text: "Implemented and tested" } },
			{ tool: "ticket", input: { op: "block", ticket: 1, text: "Too late" } },
			"text",
		];
		const pilotProvider = standInProvider(pilotScript);
		openProviders.push(pilotProvider);
		await runPrint(world.worktree, world.pilotEnv(pilotProvider.url));

		const pTurns = toolTurns(pilotProvider.requests);
		const pAnswers = pTurns.slice(1, 6).map(r => partsOf(r.messages.at(-1))[0]);
		expect(pAnswers.map(a => [a?.is_error ?? false, resultText(a)])).toEqual([
			[false, "claimed #1"],
			[false, "blocked #1"],
			[false, "claimed #1"],
			[false, "done: #1"],
			[true, "cannot transition ticket #1 from done to blocked"],
		]);

		const view = await world.human.tickets.get(1);
		expect(view.ticket.state).toBe("done");
		expect(view.updates.map(u => u.state)).toEqual(["new", "ready", "claimed", "blocked", "claimed", "done"]);
		expect(view.updates.filter(u => u.state === "claimed").map(u => u.text)).toEqual(["", ""]);
	}, 120_000);
});
