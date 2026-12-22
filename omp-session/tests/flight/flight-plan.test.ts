/**
 * Live flight-plan driver in a real omp against a stand-in provider and a real scratch airport server.
 * Joined server tests for awaited checks and broken waits plug straight into `rig().fly(...)`.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../../client/index.ts";
import { flightRole } from "../../../core/format/text.ts";
import { SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { type ProviderRequest, partsOf, type Reply, resultText, standInProvider } from "../../../testing/provider.ts";
import { cleanHostEnv, cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../../testing/server.ts";
import { builtTemplates } from "../../../testing/templates.ts";
import { git, gitSandbox } from "../../../testing/world.ts";

gitSandbox();

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");

const tempDirs: string[] = [];
/** What a test started and must stop: the flight, its provider, the server. Run newest first when the test ends. */
const stops: (() => void | Promise<void>)[] = [];

afterEach(async () => {
	for (const stop of stops.splice(0).reverse()) await stop();
	await cleanupTestServers();
});
afterAll(() => {
	for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** One turn of the pilot: a reply or a reply made when the turn comes. */
type Turn = Reply | ((request: ProviderRequest) => Reply | Promise<Reply>);
type Gate = { reached: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };

function toolResultsOf(requests: ProviderRequest[]): { isError: boolean; text: string }[] {
	const last = requests.findLast(request => Boolean(request.tools?.length));
	if (!last) return [];
	return last.messages
		.flatMap(message => partsOf(message))
		.filter(part => part.type === "tool_result")
		.map(part => ({ isError: part.is_error === true, text: resultText(part) }));
}

/** What the stub `hc` is told: `ls` answers `ls.json`, `get` the controller's workspace label; a `send` is refused, as no message is typed. */
const HC = `#!/bin/sh
case "$1" in
	ls) cat "$E2E_HC/ls.json" ;;
	get) printf '{"labels":{"herdr.space":"%s"}}' "$AIRPORT_SPACE" ;;
	*) echo "unexpected hc $*" >&2; exit 1 ;;
esac
`;

/** A tower of one flight, `a`, in the repository `alpha` and its linked worktree, backed by a scratch server. */
async function rig() {
	const server = await startServer(mkHome());
	const admin = createClient({ baseUrl: server.url, tokenFile: server.humanTokenFile });
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-plan-")));
	tempDirs.push(root);
	const [state, hc, repo, worktree, home, agentDir, cfgDir] = ["state", "hc", "alpha", "alpha-wt", "home", "omp", "cfg"].map(name => path.join(root, name));
	for (const dir of [state, hc, repo, home, agentDir, cfgDir]) fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "config.yml"), 'setupVersion: 2\nstartup:\n  setupWizard: false\nworktree:\n  onStart: "off"\n');
	fs.writeFileSync(path.join(hc, "hc"), HC, { mode: 0o755 });
	fs.writeFileSync(path.join(hc, "ls.json"), JSON.stringify({ terminals: [{ address: "t0", state: "live", status: "idle" }, { address: "t1", state: "live", status: "idle" }] }));
	git(repo, "init", "-q", "-b", "main");
	git(repo, "commit", "-q", "--allow-empty", "-m", "init");
	git(repo, "worktree", "add", "-q", "-b", "side", worktree);

	const place = { key: repo, label: "alpha", main: repo };
	const towerId = (await admin.agents.createTower({ place_key: place.key, place_path: repo, repo_label: "alpha" })).id;
	const session = `${towerId}/a@t1`;
	await admin.agents.upsertFlight(towerId, "a", {
		id: "a",
		title: "Nightly export",
		charter: "Build the nightly export.",
		repo: place,
		terminal: "t1",
		launched: Date.now(),
		copy: { kind: "full", path: worktree, branch: "side", base: "main" },
	});
	const pilotTokenFile = (await mintTokenFile(server, { role: "pilot", tower_id: towerId, flight_id: "a", terminal_key: "t1" })).tokenFile;
	const ctrlTokenFile = (await mintTokenFile(server, { role: "controller", tower_id: towerId, flight_id: null, terminal_key: `controller:${towerId}` })).tokenFile;

	const baseEnv: Record<string, string> = cleanHostEnv({
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		PATH: `${hc}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: home,
		PI_CODING_AGENT_DIR: agentDir,
		PI_CONFIG_DIR: cfgDir,
		E2E_HC: hc,
	});
	const ompBinary = Bun.which("omp");
	if (!ompBinary) throw new Error("`omp` not found on PATH");
	const overlay = path.join(REPO_ROOT, "omp-session", "flight", "flight.yml");
	const rolePath = path.join(state, "flight-a.md");
	fs.writeFileSync(
		rolePath,
		flightRole(
			builtTemplates().flight,
			{ id: "a", title: "Nightly export", charter: "Build the nightly export.", repo: place, terminal: "t1", launched: Date.now(), copy: { path: worktree, branch: "side", base: "main" } },
			{ tower: "alpha", main: repo },
		),
	);

	/** The flight, started with the flags its launch line gives it, in its worktree, flown by `turns`. */
	const fly = (turns: Turn[]) => {
		let turn = 0;
		const provider = standInProvider(request => {
			const next = turns[Math.min(turn, turns.length - 1)]!;
			turn++;
			return typeof next === "function" ? next(request) : next;
		});
		const proc = Bun.spawn(
			[ompBinary, "-p", "--no-session", "--no-title", "--config", overlay, "--system-prompt-template", rolePath, "--extension", path.join(REPO_ROOT, "omp-session", "shared", "extension.ts"), "--extension", path.join(REPO_ROOT, "omp-session", "flight", "index.ts"), "--plugin-dir", path.join(REPO_ROOT, "prompts"), "Build the nightly export."],
			{
				cwd: worktree,
				env: { ...baseEnv, ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: provider.url, AIRPORT_ROLE: "flight", AIRPORT_HOME: state, AIRPORT_SPACE: towerId, AIRPORT_FLIGHT: "a", AIRPORT_REPO: place.key, AIRPORT_REPO_LABEL: "alpha", AIRPORT_MAIN: repo, HC_TERMINAL_ID: "t1", [SERVER_URL_FILE_ENV]: server.urlFile, [TOKEN_FILE_ENV]: pilotTokenFile },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const exited = Promise.all([new Response(proc.stderr).text(), proc.exited]);
		stops.push(async () => {
			proc.kill();
			await exited;
			provider.stop();
		});
		return {
			provider,
			/** Waits until the pilot's script is at `point`; an omp that ends first fails the test with its error. */
			reach: (point: Gate): Promise<void> =>
				Promise.race([
					point.reached.promise,
					exited.then(([stderr, code]) => {
						throw new Error(`the flight's omp ended (${code}) before the point: ${stderr}`);
					}),
				]),
			/** Waits for the flight's omp to end cleanly. */
			land: async (): Promise<void> => {
				const [stderr, code] = await exited;
				if (code !== 0) throw new Error(`the flight's omp exited ${code}: ${stderr}`);
			},
		};
	};

	const currentPlan = () => admin.plans.getByFlight("a");
	// Print-mode (`omp -p`) skips the TUI mailbox SSE stream, so open the pilot's event stream while status checks live presence.
	const connectLive = async () => {
		const sessions = await admin.agents.listSessions(towerId);
		const row = sessions.find(s => s.key === session);
		const pilot = createClient({ baseUrl: server.url, tokenFile: pilotTokenFile });
		const stream = pilot.events({ towerId, sessionKey: session, runId: row?.run_id ?? undefined, onEvent: () => {}, onError: () => {} });
		stops.push(() => stream.close());
		await stream.ready;
		return stream;
	};

	return {
		towerId,
		session,
		worktree,
		admin,
		currentPlan,
		connectLive,
		fly,
		ctrl: createClient({ baseUrl: server.url, tokenFile: ctrlTokenFile }),
	};
}

describe("a flight plan, end to end", () => {
	test("a real flight omp registers on the server, exposes the item/answers flightplan schema without commits, and refuses removed review steps", async () => {
		const { towerId, session, worktree, admin, fly } = await rig();
		const flight = fly([
			{ tool: "flight", input: { op: "status" } },
			{ tool: "flightplan", input: { op: "file", objectives: ["Export the nightly report"], steps: [{ step: "review", goal: "Review the export" }] } },
			"text",
		]);

		await flight.land();

		const registered = (await admin.agents.listSessions(towerId, session)).find(row => row.key === session);
		expect(registered?.omp_session_id).toBeTruthy();
		expect(registered?.worktree).toBe(worktree);

		const first = flight.provider.requests.find(request => request.tools?.length);
		const fpSchema = first?.tools?.find(tool => tool.name.replace(/^_/, "") === "flightplan")?.input_schema?.properties;
		expect(fpSchema).toBeDefined();
		expect(Object.keys(fpSchema!)).toEqual(expect.arrayContaining(["op", "objectives", "steps", "id", "item", "result", "answers"]));
		expect("commits" in fpSchema!).toBe(false);

		const results = toolResultsOf(flight.provider.requests);
		expect(results).toHaveLength(2);
		expect(results[0]!.isError).toBe(false);
		expect(results[0]!.text).toContain("Nightly export");
		expect(results[1]!.isError).toBe(true);
		expect(results[1]!.text).toContain("review");
		expect(results[1]!.text).toContain("research, design, spec, build");
		expect(flight.provider.requests.some(request => (request.tools ?? []).some(tool => tool.name.replace(/^_/, "") === "yield"))).toBe(false);
	}, 180_000);
});
