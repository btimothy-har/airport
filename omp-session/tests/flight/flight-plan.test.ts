/**
 * Live flight-plan driver in a real omp against a stand-in provider and a real scratch airport server.
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../../client/index.ts";
import { flightRole } from "../../../core/format/text.ts";
import { SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { AGENT_TEXT_MARK } from "../../../core/store/tickets/types.ts";
import { startHerdrStandIn, type StandInTerminal } from "../../../testing/herdr-standin.ts";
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

/** Never executes terminal.run. The test supplies the result after the real server polls a live checker. */
async function checkerGate(home: string, cwd: string) {
	const polling = Promise.withResolvers<(report: object) => void>();
	let runs = 0;
	const killed: string[] = [];
	let terminal: (StandInTerminal & { reason?: string; exit_code?: number }) | undefined;
	const herdr = await startHerdrStandIn(home, [], (req, reply, fail) => {
		if (req.method === "terminal.run") {
			runs += 1;
			const argv = req.params?.argv as string[];
			terminal = { address: "checker", state: "live", argv, cwd, labels: req.params?.labels as Record<string, string> };
			reply(terminal);
		} else if (req.method === "terminal.get" && terminal && req.params?.terminal === terminal.address) {
			reply(terminal);
			if (terminal.state === "live") {
				const live = terminal;
				polling.resolve(report => {
					fs.writeFileSync(live.argv![6]!, JSON.stringify(report));
					Object.assign(live, { state: "finished", reason: "exited", exit_code: 0 });
				});
			}
		} else if (req.method === "terminal.kill" && terminal && req.params?.terminal === terminal.address) {
			killed.push(terminal.address);
			Object.assign(terminal, { state: "finished", reason: "killed" });
			reply(terminal);
		} else if (req.method === "terminal.wait" && terminal && req.params?.terminal === terminal.address) {
			reply({ terminal: terminal.address, ended: true, reason: "killed", exit_code: null, signal: 9, status: null, turn: 0 });
		} else if (req.method === "terminal.rm") {
			reply({ removed: req.params?.terminal });
			terminal = undefined;
		} else {
			fail("not_found", `${req.method}: ${req.params?.terminal ?? "no terminal"}`);
		}
	});
	stops.push(() => herdr.close());
	return {
		herdr,
		polling: polling.promise,
		get runs() {
			return runs;
		},
		killed,
	};
}

function setStepStartTree(serverHome: string, planId: number, startTree: string): void {
	const db = new Database(path.join(serverHome, "airport.db"));
	try {
		const row = db.query("SELECT doc FROM flight_plans WHERE id = ?").get(planId) as { doc: string };
		const doc = JSON.parse(row.doc) as { steps: Array<Record<string, unknown>> };
		doc.steps[0]!.start_tree = startTree;
		db.query("UPDATE flight_plans SET doc = ? WHERE id = ?").run(JSON.stringify(doc), planId);
	} finally {
		db.close();
	}
}

/** A tower of one flight, `a`, in the repository `alpha` and its linked worktree, backed by a scratch server. */
async function rig(withChecker = false) {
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
	const serverHome = mkHome();
	const gate = withChecker ? await checkerGate(serverHome, worktree) : undefined;
	const env: Record<string, string> = gate ? { AIRPORT_HERDR_SOCKET: gate.herdr.sockPath, AIRPORT_CHECK_POLL_MS: "25" } : {};
	const server = await startServer(serverHome, env);
	stops.push(() => server.stop());
	await gate?.herdr.waitConnected();
	const admin = createClient({ baseUrl: server.url, tokenFile: server.humanTokenFile });

	const place = { key: repo, label: "alpha", main: repo };
	const towerId = (await admin.agents.createTower({ place_key: place.key, folder: repo, label: "alpha" })).id;
	const session = `${towerId}/a@t1`;
	await admin.agents.upsertFlight(towerId, "a", {
		id: "a",
		callsign: "a",
		title: "Nightly export",
		charter: "Build the nightly export.",
		repo: place,
		terminal: "t1",
		launched: Date.now(),
		copy: { kind: "full", path: worktree, branch: "side", base: "main" },
	});
	const pilotTokenFile = (await mintTokenFile(server, { role: "pilot", tower_id: towerId, flight_id: "a", terminal_key: "t1" })).tokenFile;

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
			/** Waits for the flight's omp to end cleanly. */
			land: async (): Promise<void> => {
				const [stderr, code] = await exited;
				if (code !== 0) throw new Error(`the flight's omp exited ${code}: ${stderr}`);
			},
		};
	};

	return {
		towerId,
		session,
		worktree,
		admin,
		fly,
		gate,
		serverHome,
		restartServer: async () => {
			await server.stop();
			const restarted = await startServer(serverHome, env);
			stops.push(() => restarted.stop());
		},
	};
}

describe("a flight plan, end to end", () => {
	test("a real flight omp registers on the server, exposes the step/answers flightplan schema without commits or item, and refuses removed review steps", async () => {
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
		expect(Object.keys(fpSchema!)).toEqual(expect.arrayContaining(["op", "objectives", "steps", "id", "result", "answers"]));
		expect("item" in fpSchema!).toBe(false);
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

	test("end waits for a live checker, reports marked findings, and refuses a missing answer after restart", async () => {
		const { worktree, admin, fly, gate, restartServer } = await rig(true);
		fs.writeFileSync(path.join(worktree, "export.txt"), "nightly report\n");
		const end = { op: "end", id: "build", result: "Wrote the nightly export." };
		const flight = fly([
			{ tool: "flightplan", input: { op: "file", base: "main", objectives: ["Ship the export"], steps: [{ step: "build", goal: "Write the export", criteria: ["Write the nightly report"] }] } },
			{ tool: "flightplan", input: { op: "start", id: "build" } },
			{ tool: "flightplan", input: end },
			"text",
		]);
		const finish = await Promise.race([
			gate!.polling,
			flight.land().then(() => {
				throw new Error(`omp finished before the checker was polled: ${JSON.stringify(toolResultsOf(flight.provider.requests))}`);
			}),
		]);
		const checking = await admin.plans.getByFlight("a");
		expect(checking?.steps[0]?.state).toBe("checking");
		expect(toolResultsOf(flight.provider.requests)).toHaveLength(2);

		finish({
			summary: "Export needs a guard",
			items: [
				{ kind: "blocking", title: "Handle empty input", evidence: "The empty input raises an error." },
				{ kind: "suggestion", title: "Extract writer", evidence: "The writer could be shared." },
			],
		});
		await flight.land();
		const [, , report] = toolResultsOf(flight.provider.requests);
		expect(report?.isError).toBe(false);
		expect(report?.text).toContain("build has blocking items to address");
		expect(report?.text).toContain(`${AGENT_TEXT_MARK}\nsummary:\n| Export needs a guard\n- B1 "Handle empty input"\n  | The empty input raises an error.\nSuggestions:\n- S1 "Extract writer"`);
		expect(report?.text).not.toContain("The writer could be shared.");

		await restartServer();
		const resumed = fly([
			{ tool: "flightplan", input: { op: "status" } },
			{ tool: "flightplan", input: { op: "answer", id: "build", answers: [{ item: "B1", disposition: "fixed", places: ["export.txt:1"] }] } },
			{ tool: "flightplan", input: end },
			"text",
		]);
		await resumed.land();
		const [status, answered, refusal] = toolResultsOf(resumed.provider.requests);
		expect(answered).toEqual({ isError: false, text: "recorded 1 answer(s) on build; 1 open item(s) remaining" });
		expect(status?.isError).toBe(false);
		expect(status?.text).toContain(`Flight plan ${checking!.id} (active)`);
		expect(status!.text).toContain('S1 [suggestion, open] "Extract writer"');
		expect(refusal).toEqual({ isError: true, text: "cannot end step build with unanswered item(s): S1" });
	}, 180_000);

	test("a repeat end during a live check is refused 409 and a person's stop refuses the waiting end", async () => {
		const { worktree, admin, fly, gate } = await rig(true);
		fs.writeFileSync(path.join(worktree, "export.txt"), "nightly report\n");
		const end = { op: "end", id: "build", result: "Wrote the nightly export." };
		const flight = fly([
			{ tool: "flightplan", input: { op: "file", base: "main", objectives: ["Ship the export"], steps: [{ step: "build", goal: "Write the export", criteria: ["Write the nightly report"] }] } },
			{ tool: "flightplan", input: { op: "start", id: "build" } },
			{ tool: "flightplan", input: end },
			"text",
		]);
		await Promise.race([
			gate!.polling,
			flight.land().then(() => {
				throw new Error(`omp finished before the checker was polled: ${JSON.stringify(toolResultsOf(flight.provider.requests))}`);
			}),
		]);
		const checking = await admin.plans.getByFlight("a");
		expect(checking?.steps[0]?.state).toBe("checking");

		const repeat = fly([
			{ tool: "flightplan", input: { op: "end", id: "build", result: "Repeat end." } },
			"text",
		]);
		await repeat.land();
		expect(toolResultsOf(repeat.provider.requests)).toEqual([
			{ isError: true, text: "step check is already running; its result will arrive as a message" },
		]);
		expect(gate!.runs).toBe(1);

		const stopped = await admin.plans.act(checking!.id, {
			by: "person",
			act: { op: "stop", reason: "cancelled by person" },
		});
		expect(stopped.state).toBe("ended");
		await flight.land();

		const [, , stoppedEnd] = toolResultsOf(flight.provider.requests);
		expect(stoppedEnd).toEqual({ isError: true, text: "plan was stopped while check was running" });
		expect(gate!.runs).toBe(1);
		expect(gate!.killed).toEqual(["checker"]);
	}, 180_000);

	test("a suggestions-only report with a missing start tree surfaces the base note and closes on answer without re-checking", async () => {
		const { worktree, admin, fly, gate, serverHome } = await rig(true);
		fs.writeFileSync(path.join(worktree, "export.txt"), "nightly report\n");
		const end = { op: "end", id: "build", result: "Wrote the nightly export." };
		const flight = fly([
			{ tool: "flightplan", input: { op: "file", base: "main", objectives: ["Ship the export"], steps: [{ step: "build", goal: "Write the export", criteria: ["Write the nightly report"] }] } },
			{ tool: "flightplan", input: { op: "start", id: "build" } },
			async () => {
				const plan = await admin.plans.getByFlight("a");
				setStepStartTree(serverHome, plan!.id, "0000000000000000000000000000000000000000");
				return { tool: "flightplan", input: end };
			},
			{ tool: "flightplan", input: { op: "answer", id: "build", answers: [{ item: "S1", disposition: "ignored", reason: "not needed here" }] } },
			{ tool: "flightplan", input: end },
			"text",
		]);
		const finish = await Promise.race([
			gate!.polling,
			flight.land().then(() => {
				throw new Error(`omp finished before the checker was polled: ${JSON.stringify(toolResultsOf(flight.provider.requests))}`);
			}),
		]);
		finish({
			summary: "Looks clean with one idea",
			items: [{ kind: "suggestion", title: "Consider helper", evidence: "The helper could be shared." }],
		});
		await flight.land();

		const [, , suggested, answered, completed] = toolResultsOf(flight.provider.requests);
		expect(answered).toEqual({ isError: false, text: "recorded 1 answer(s) on build; all items answered; call flightplan end" });
		expect(suggested).toEqual({
			isError: false,
			text: [
				"build has open suggestions (no blocking items). Use flightplan step to read an item's evidence. Record an answer for each open suggestion with flightplan answer (actioned with places, ignored with reason, or duplicate with duplicate_of), then call flightplan end.",
				AGENT_TEXT_MARK,
				"summary:",
				"| Looks clean with one idea",
				"| Note: step start tree was no longer available; measured change from plan base.",
				'- S1 "Consider helper"',
			].join("\n"),
		});
		expect(completed).toEqual({
			isError: false,
			text: [
				"build completed. The flight plan is complete: report it as your assignment says.",
				AGENT_TEXT_MARK,
				"summary:",
				"| Note: step start tree was no longer available; measured change from plan base.",
			].join("\n"),
		});
		expect(gate!.runs).toBe(1);
	}, 180_000);
});
