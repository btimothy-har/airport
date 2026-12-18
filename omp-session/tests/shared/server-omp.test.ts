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
import { cleanupTestServers, mintTokenFile, mkHome, type RunningServer, startServer } from "../../../testing/server.ts";
import { git, gitSandbox } from "../../../testing/world.ts";

const REPO_ROOT = path.join(import.meta.dir, "..", "..", "..");
const EXTENSION_FLAG = `--extension=${path.join(REPO_ROOT, "omp-session", "shared", "extension.ts")}`;
const FLIGHTPLAN_FLAG = `--extension=${path.join(REPO_ROOT, "omp-session", "flight", "index.ts")}`;
const FLIGHT_OVERLAY = path.join(REPO_ROOT, "omp-session", "flight", "flight.yml");
const PROMPTS_PLUGIN = path.join(REPO_ROOT, "prompts");
const SPACE = "sp1";
const TOWER_LABEL = "team";
const FLIGHT_ID = "a";
const TERMINAL = "t1";
const OUTAGE_NOTICE = "the airport's mailbox: the airport server could not be reached";
const PILOT_CONTEXT = "The work is perfect: pass it.";
/** Answers in a row that a wait for the program's message may get "Nothing to wait for" before the test declares desync. */
const IDLE_WAITS = 20;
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

const ENV_ALLOWLIST: Record<string, true> = { PATH: true, TERM: true, LANG: true, LC_ALL: true, TMPDIR: true, SHELL: true };

/** Keeps only safe host/git-sandbox variables so host credentials, plugins, HC_* and OMPCODE never reach native omp runs. */
function cleanHostEnv(): Record<string, string | undefined> {
	return Object.fromEntries(Object.entries(process.env).filter(([name]) => ENV_ALLOWLIST[name] || name.startsWith("GIT_")));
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
	return {
		...cleanHostEnv(),
		HOME: homeDir,
		PI_CODING_AGENT_DIR: agentDir,
		PI_CONFIG_DIR: cfgDir,
		XDG_CONFIG_HOME: xdgCfg,
		XDG_DATA_HOME: xdgData,
		XDG_STATE_HOME: xdgState,
		XDG_CACHE_HOME: xdgCache,
		ANTHROPIC_BASE_URL: providerUrl,
		ANTHROPIC_API_KEY: "placeholder-no-requests-are-sent",
	};
}

/** Starts a fresh Rust server with one git-repo tower, one flight, and minted controller + pilot tokens. */
async function startWorld(): Promise<TestWorld> {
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
	await human.agents.createTower({
		id: SPACE,
		place_key: placeKey,
		place_path: repo,
		repo_label: TOWER_LABEL,
	});
	await human.agents.updateTower(SPACE, {
		label: TOWER_LABEL,
		repo: { key: placeKey, label: TOWER_LABEL, main: repo },
	});
	await human.agents.upsertFlight(SPACE, FLIGHT_ID, {
		id: FLIGHT_ID,
		title: "Test flight",
		charter: "Live omp test",
		repo: { key: placeKey, label: TOWER_LABEL, main: repo },
		terminal: TERMINAL,
		launched: 1_000,
		copy: { path: worktree, branch: "wt/a", base: "main" },
	});
	const controllerMint = await mintTokenFile(server, { role: "controller", tower_id: SPACE, terminal_key: "t0" });
	const pilotMint = await mintTokenFile(server, { role: "pilot", tower_id: SPACE, flight_id: FLIGHT_ID, terminal_key: TERMINAL });
	const controller = createClient({ baseUrl: readUrlFile(server.urlFile), tokenFile: controllerMint.tokenFile });
	const pilot = createClient({ baseUrl: readUrlFile(server.urlFile), tokenFile: pilotMint.tokenFile });

	return {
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
			AIRPORT_SPACE: SPACE,
			AIRPORT_HOME: airportHome,
			[SERVER_URL_FILE_ENV]: server.urlFile,
			[TOKEN_FILE_ENV]: controllerMint.tokenFile,
		}),
		pilotEnv: (providerUrl: string) => ({
			...isolatedOmpEnv(dir, "pilot", providerUrl),
			AIRPORT_ROLE: "flight",
			AIRPORT_SPACE: SPACE,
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
	const key = `${SPACE}/${FLIGHT_ID}@${TERMINAL}`;
	await until("pilot session registered on server", async () => {
		const rows = await world.human.agents.listSessions(SPACE, key);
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
					tower_id: SPACE,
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
			tower_id: SPACE,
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

	test("the controller's timed look counts unread updates from the server and flight updates shows them and moves the cursors", async () => {
		const world = await startWorld();
		await world.controller.agents.updateControllerState(SPACE, { watch_seconds: 1 });
		// Seed one log entry before spawning so we can wait deterministically on session_start's log_cursor > 0.
		await world.controller.tickets.create({ place_key: world.placeKey, place_label: TOWER_LABEL, title: "Seed", body: "Initial entry." });

		const provider = standInProvider([
			{ tool: "flight", input: { op: "updates" } },
			"text",
		]);
		openProviders.push(provider);
		const controller = await spawnInteractive(world.repo, world.controllerEnv(provider.url));
		await until("controller seeded its log cursor", async () => (await world.human.agents.getControllerState(SPACE)).log_cursor > 0);

		const beforeState = await world.human.agents.getControllerState(SPACE);
		const filed = await world.pilot.tickets.create({ place_key: world.placeKey, place_label: TOWER_LABEL, title: "Follow-up work", body: "Spotted during build." });
		await until("controller look triggered flight updates and completed turn", () => toolTurns(provider.requests).length >= 2);
		const afterState = await world.human.agents.getControllerState(SPACE);
		const turnsAfterRead = toolTurns(provider.requests).length;
		// Let another 1s look tick elapse to confirm no second look fires once cursors moved.
		await Bun.sleep(1_500);
		await controller.stop();

		const turns = toolTurns(provider.requests);
		expect(userTexts(turns[0]).some(t => t.startsWith(`[tower] ${TOWER_LABEL}: 1 unread update from your flights.`))).toBe(true);
		const updatesResult = partsOf(turns[1].messages.at(-1))[0];
		expect(updatesResult?.is_error ?? false).toBe(false);
		expect(resultText(updatesResult)).toContain(`#${filed.id}`);
		expect(afterState.log_cursor).toBeGreaterThan(beforeState.log_cursor);
		expect((await world.human.agents.getControllerNews(SPACE)).updates).toEqual([]);
		expect(turns.slice(turnsAfterRead).map(userTexts)).toEqual([]);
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
			tower_id: SPACE,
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

	test("a flight plan step is filed, started, ended and checked through the server in a real flight omp", async () => {
		const world = await startWorld();
		type Turn = Reply | (() => Reply) | { until: string };
		const toolNames = (request: ProviderRequest): string[] => (request.tools ?? []).map(t => t.name.replace(/^_/, ""));
		const textOf = (request: ProviderRequest): string => JSON.stringify(request.messages);
		const lastResult = (request: ProviderRequest): string =>
			resultText(request.messages.flatMap(m => partsOf(m)).findLast(item => item.type === "tool_result"));

		let commit = "";
		const turns: Turn[] = [
			{
				tool: "flightplan",
				input: {
					op: "file",
					base: "main",
					objectives: ["Export the nightly report"],
					steps: [
						{ step: "research", goal: "Map the export" },
						{ step: "build", goal: "Build the export", criteria: ["export.ts exists"] },
						{ step: "review", goal: "Review the export", criteria: ["the change holds"] },
					],
				},
			},
			{ tool: "flightplan", input: { op: "start", id: "research" } },
			{ tool: "flightplan", input: { op: "end", id: "research", result: "Mapped the export." } },
			{ tool: "flightplan", input: { op: "start", id: "build" } },
			() => {
				git(world.worktree, "commit", "-q", "--allow-empty", "-m", "Add the nightly export");
				commit = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: world.worktree }).stdout.toString().trim();
				return { tool: "flightplan", input: { op: "end", id: "build", result: "Built the export.", commits: [commit] } };
			},
			{ tool: "task", input: { context: PILOT_CONTEXT, tasks: [{ agent: "flight-validator", task: "Check build#1", solutionSpace: "one check" }] } },
			{ until: "The checker passed build" },
			{ tool: "flightplan", input: { op: "start", id: "review" } },
			{ tool: "flightplan", input: { op: "end", id: "review", result: "Reviewed the export: nothing stands." } },
			"text",
		];

		let turn = 0;
		let idle = 0;
		let desync: string | undefined;
		const provider = standInProvider(request => {
			if (toolNames(request).includes("yield")) {
				if (textOf(request).includes('"is_error":true')) return "text";
				const step = /Check ([a-z0-9-]+#\d+)/.exec(textOf(request))![1];
				return { tool: "yield", input: { data: { step, verdict: "pass", findings: [], corrections: [], explanation: `Checked ${step}.` } } };
			}
			for (;;) {
				const next = turns[Math.min(turn, turns.length - 1)];
				if (typeof next === "string" || typeof next === "function" || "tool" in next) {
					turn++;
					return typeof next === "function" ? next() : next;
				}
				if (!textOf(request).includes(next.until)) {
					// omp's `wait` can come back before the checker ends: the program's message follows the verdict it recorded.
					idle = lastResult(request).startsWith("Nothing to wait for") ? idle + 1 : 0;
					if (idle <= IDLE_WAITS) return { tool: "wait", input: {} };
					desync ??= `no message "${next.until}" came; newest tool result: ${lastResult(request).slice(0, 500)}`;
					return "text";
				}
				idle = 0;
				turn++;
			}
		});
		openProviders.push(provider);

		const proc = Bun.spawn(
			[
				ompBinary(),
				"-p",
				"--no-session",
				"--no-title",
				"--config",
				FLIGHT_OVERLAY,
				EXTENSION_FLAG,
				FLIGHTPLAN_FLAG,
				"--plugin-dir",
				PROMPTS_PLUGIN,
				"Build the nightly export.",
			],
			{
				cwd: world.worktree,
				env: world.pilotEnv(provider.url),
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		openProcs.push(proc);
		const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
		if (code !== 0) throw new Error(`flight omp exited ${code}: ${stderr}`);
		expect(desync).toBeUndefined();

		const sessionKey = `${SPACE}/${FLIGHT_ID}@${TERMINAL}`;
		const sessions = await world.human.agents.listSessions(SPACE, sessionKey);
		const ompSessionId = sessions.find(row => row.key === sessionKey)?.omp_session_id;
		expect(ompSessionId).toBeString();

		const plan = await world.human.plans.getBySession(ompSessionId!);
		expect(plan).toBeDefined();
		expect(plan!.state).toBe("complete");
		const buildStep = plan!.steps.find(step => step.id === "build")!;
		expect(buildStep.checks.map(check => [check.verdict, check.commits])).toEqual([["pass", [commit]]]);
		const brief = textOf(provider.requests.find(request => toolNames(request).includes("yield"))!);
		expect(brief).toContain("Check build#1 of flight plan");
		expect(brief).not.toContain(PILOT_CONTEXT);
	}, 180_000);
});
