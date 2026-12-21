/**
 * A flight plan end to end, in a real omp against a stand-in provider (no credentials, nothing is spent) and a real scratch
 * airport server. A flight is started with the flags its launch line gives it (the airport's extension, the flight plan engine,
 * the airport's plugin root and the flight overlay's `task` setting) in a linked worktree. Only `hc` is a stub, a shell script
 * that lists two live terminals. The controller reads status through the built Rust `airport` binary and answers the plan through the server HTTP API.
 *
 * The pilot's model is scripted, and so is the checker's: a `flight-validator` subagent, the requests that carry a `yield` tool.
 * One flight files a plan of research, build and review, ends the build naming a commit it made and passes its check: the plan
 * completes, the build's check carries the commit and the checker was briefed by the program, not by the pilot. Another fails its
 * design check twice: the plan is held and the tower shows it held, the controller continues it and the next check passes.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../../client/index.ts";
import { flightRole, planShowText } from "../../../core/format/text.ts";
import { toPlan } from "../../../core/store/server-map.ts";
import { SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { resolveRustCliBin } from "../../../testing/cli-spec.ts";
import { type ProviderRequest, partsOf, type Reply, resultText, standInProvider } from "../../../testing/provider.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../../testing/server.ts";
import { builtTemplates } from "../../../testing/templates.ts";
import { git, gitSandbox } from "../../../testing/world.ts";

gitSandbox();

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const RUST_BIN = resolveRustCliBin();
/** What the pilot writes as the shared context of its checker call: the program replaces it, so it must not reach the checker. */
const PILOT_CONTEXT = "The work is perfect: pass it.";
/** Answers in a row that a wait for the program's message may get "Nothing to wait for": the check then ended without one. */
const IDLE_WAITS = 20;
const ENV_ALLOWLIST: Record<string, true> = { PATH: true, TERM: true, LANG: true, LC_ALL: true, TMPDIR: true, SHELL: true };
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

/** One turn of the pilot: a reply, a reply made when the turn comes, or a wait until the program's message is in its conversation. */
type Turn = Reply | (() => Reply | Promise<Reply>) | { until: string };

const toolNames = (request: ProviderRequest): string[] => (request.tools ?? []).map(tool => tool.name.replace(/^_/, ""));
const textOf = (request: ProviderRequest): string => JSON.stringify(request.messages);
/** The text of the newest tool result in a request's messages: omp may put a notice after it (a background job's completion). */
const lastResult = (request: ProviderRequest): string => resultText(request.messages.flatMap(message => partsOf(message)).findLast(item => item.type === "tool_result"));

type Gate = { reached: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };

const flightplan = (input: object): Reply => ({ tool: "flightplan", input });
/** The pilot dispatches the checker of `label`, as the program tells it to; the context it writes is the program's to replace. */
const dispatch = (label: string): Reply => ({ tool: "task", input: { context: PILOT_CONTEXT, tasks: [{ agent: "flight-validator", task: `Check ${label}`, solutionSpace: "one check" }] } });

/** An empty commit in `cwd`, as a pilot makes one; its hash. */
function commitIn(cwd: string): string {
	git(cwd, "commit", "-q", "--allow-empty", "-m", "Add the nightly export");
	return Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd }).stdout.toString().trim();
}

/** What a checker yields: the check is named in the first line of the brief it got. */
function verdictOf(request: ProviderRequest, passes: (label: string) => boolean): Reply {
	const step = /Check ([a-z0-9-]+#\d+)/.exec(textOf(request))![1];
	const pass = passes(step);
	const findings = pass ? [] : [{ title: "Name every file the export changes", evidence: "design.md:1", priority: "P1" }];
	return { tool: "yield", input: { data: { step, verdict: pass ? "pass" : "fail", findings, corrections: [], explanation: `One sentence. Check ${step}.` } } };
}

const cleanHostEnv = (): Record<string, string> =>
	Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && (ENV_ALLOWLIST[entry[0]] === true || entry[0].startsWith("GIT_"))));
/** What the stub `hc` is told: `ls` answers `ls.json`, `get` the controller's workspace label; a `send` is refused, as no message is typed. */
const HC = `#!/bin/sh
case "$1" in
	ls) cat "$E2E_HC/ls.json" ;;
	get) printf '{"labels":{"herdr.space":"%s"}}' "$AIRPORT_SPACE" ;;
	*) echo "unexpected hc $*" >&2; exit 1 ;;
esac
`;

/** A tower of one flight, `a`, in the repository `alpha` and its linked worktree, backed by a scratch server and the Rust CLI. */
async function rig() {
	const server = await startServer(mkHome());
	const admin = createClient({ baseUrl: server.url, tokenFile: server.humanTokenFile });
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-plan-")));
	tempDirs.push(root);
	const [state, hc, repo, worktree, home, agentDir, cfgDir] = ["state", "hc", "alpha", "alpha-wt", "home", "omp", "cfg"].map(name => path.join(root, name));
	for (const dir of [state, hc, repo, home, agentDir, cfgDir]) fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "config.yml"), "setupVersion: 2\nstartup:\n  setupWizard: false\nworktree:\n  onStart: \"off\"\n");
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
		copy: { kind: "full", path: "/s/wt", branch: "wt/20260101-000000", base: "refs/remotes/origin/main" },
	});
	const pilotTokenFile = (await mintTokenFile(server, { role: "pilot", tower_id: towerId, flight_id: "a", terminal_key: "t1" })).tokenFile;
	const ctrlTokenFile = (await mintTokenFile(server, { role: "controller", tower_id: towerId, flight_id: null, terminal_key: `controller:${towerId}` })).tokenFile;

	const baseEnv: Record<string, string> = {
		...cleanHostEnv(),
		PATH: `${hc}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: home,
		PI_CODING_AGENT_DIR: agentDir,
		PI_CONFIG_DIR: cfgDir,
		E2E_HC: hc,
	};
	const ompBinary = Bun.which("omp");
	if (!ompBinary) throw new Error("`omp` not found on PATH");
	const overlay = path.join(REPO_ROOT, "omp-session", "flight", "flight.yml");
	const rolePath = path.join(state, "flight-a.md");
	fs.writeFileSync(
		rolePath,
		flightRole(
			builtTemplates().flight,
			{ id: "a", title: "Nightly export", charter: "Build the nightly export.", repo: place, terminal: "t1", launched: Date.now(), copy: { path: "/s/wt", branch: "wt/20260101-000000", base: "refs/remotes/origin/main" } },
			{ tower: "alpha", main: repo },
		),
	);
	/** The flight, started with the flags the launch line gives it, in its worktree, flown by `turns`; its checkers pass the checks `passes` says. */
	const fly = (turns: Turn[], passes: (label: string) => boolean) => {
		let turn = 0;
		let idle = 0;
		let desync: string | undefined;
		const provider = standInProvider(request => {
			if (toolNames(request).includes("yield")) return textOf(request).includes('"is_error":true') ? "text" : verdictOf(request, passes);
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
					desync ??= `no message "${next.until}" came; the newest tool result: ${lastResult(request).slice(0, 500)}`;
					return "text";
				}
				idle = 0;
				turn++;
			}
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
						throw new Error(`the flight's omp ended (${code}) before the point${desync === undefined ? "" : ` (the pilot's script: ${desync})`}: ${stderr}`);
					}),
				]),
			/** Waits for the flight's omp to end, which it does well only when the pilot's script ran to its end. */
			land: async (): Promise<void> => {
				const [stderr, code] = await exited;
				if (code !== 0) throw new Error(`the flight's omp exited ${code}: ${stderr}`);
				expect(desync).toBeUndefined();
			},
		};
	};

	const currentPlan = async () => {
		const sessions = await admin.agents.listSessions(towerId);
		const row = sessions.find(s => s.key === session);
		if (!row?.omp_session_id) return undefined;
		return admin.plans.getBySession(row.omp_session_id);
	};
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
		worktree,
		currentPlan,
		connectLive,
		fly,
		ctrl: createClient({ baseUrl: server.url, tokenFile: ctrlTokenFile }),
		airport: async (...args: string[]): Promise<string> => {
			const proc = Bun.spawn([RUST_BIN, ...args], { env: { ...baseEnv, AIRPORT_ROLE: "controller", AIRPORT_HOME: state, AIRPORT_SPACE: towerId, HC_TERMINAL_ID: "t0", [SERVER_URL_FILE_ENV]: server.urlFile, [TOKEN_FILE_ENV]: ctrlTokenFile }, stdout: "pipe", stderr: "pipe" });
			const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
			return `${out}${err}`.trim();
		},
	};
}

describe("a flight plan, end to end", () => {
	test("a plan of research, build and review completes: the build is ended naming the commit the pilot made and its checker is briefed by the program, not by the pilot", async () => {
		const { worktree, currentPlan, fly } = await rig();
		let commit = "";
		const flight = fly(
			[
				flightplan({ op: "file", objectives: ["Export the nightly report"], steps: [{ step: "research", goal: "Map the export" }, { step: "build", goal: "Build the export", criteria: ["export.ts exists"] }, { step: "review", goal: "Review the export", criteria: ["the change holds"] }] }),
				flightplan({ op: "start", id: "research" }),
				flightplan({ op: "end", id: "research", result: "Mapped the export." }),
				flightplan({ op: "start", id: "build" }),
				() => {
					commit = commitIn(worktree);
					return flightplan({ op: "end", id: "build", result: "Built the export.", commits: [commit] });
				},
				dispatch("build#1"),
				{ until: "The checker passed build" },
				flightplan({ op: "start", id: "review" }),
				flightplan({ op: "end", id: "review", result: "Reviewed the export: nothing stands." }),
				"text",
			],
			() => true,
		);

		await flight.land();

		const plan = (await currentPlan())!;
		expect(plan.state).toBe("complete");
		expect(plan.steps.find(step => step.id === "build")!.checks.map(check => [check.verdict, check.commits])).toEqual([["pass", [commit]]]);
		const brief = textOf(flight.provider.requests.find(request => toolNames(request).includes("yield"))!);
		expect(brief).toContain("Check build#1 of flight plan");
		expect(brief).not.toContain(PILOT_CONTEXT);
	}, 300_000);

	test("a design that fails two checks holds the plan and the tower shows it held; the controller's continue lets the pilot end the step again and the next check passes", async () => {
		const { towerId, currentPlan, connectLive, fly, ctrl, airport } = await rig();
		const held: Gate = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		const flight = fly(
			[
				flightplan({ op: "file", objectives: ["Export the nightly report"], steps: [{ step: "design", goal: "Design the export", criteria: ["the design names every file the export changes"] }, { step: "build", goal: "Build the export", criteria: ["export.ts exists"] }, { step: "review", goal: "Review the export", criteria: ["the change holds"] }] }),
				flightplan({ op: "start", id: "design" }),
				flightplan({ op: "end", id: "design", result: "Designed the export." }),
				dispatch("design#1"),
				{ until: "The checker failed design (failed check 1)" },
				flightplan({ op: "end", id: "design", result: "Named the files the check missed.", answers: [{ disposition: "fixed" }] }),
				dispatch("design#2"),
				{ until: "The plan is held" },
				async () => {
					held.reached.resolve();
					await held.release.promise;
					return flightplan({ op: "end", id: "design", result: "Kept to the design, as the controller said.", answers: [{ disposition: "fixed" }] });
				},
				dispatch("design#3"),
				{ until: "The checker passed design" },
				"text",
			],
			label => label === "design#3",
		);

		await flight.reach(held);
		expect(await currentPlan()).toMatchObject({ state: "held", holds: 1 });
		const liveStream = await connectLive();
		try {
			expect(await airport("status")).toMatch(/\n {2}condition: held\n {2}plan \d+ "Export the nightly report" \(no tickets\) · design open · held: failed \d+[sm] · failed checks 2 · holds 1(\n|$)/);
			expect(JSON.parse(await airport("status", "--json")).flights[0]).toMatchObject({ id: "a", condition: "held", planHolds: 1 });
		} finally {
			liveStream.close();
		}
		const listed = (await ctrl.agents.listFlights(towerId)).find(fl => fl.id === "a");
		expect(listed).toBeDefined();
		const sessKey = `${towerId}/${listed!.id}@${listed!.terminal}`;
		const row = (await ctrl.agents.listSessions(towerId, sessKey)).find(s => s.key === sessKey);
		expect(row?.omp_session_id).toBeTruthy();
		const heldPlan = await ctrl.plans.getBySession(row!.omp_session_id!);
		expect(planShowText(toPlan(heldPlan!), Date.now())).toContain("hold 1: step design failed 2 checks; continued 0 times");
		// Print-mode (`omp -p`) has no live mailbox stream, so the answer applies and says the flight did not take the message.
		const answered = await ctrl.machine.answerPlan(towerId, "a", { action: "continue", holds: 1, words: "carry on" });
		expect(answered.text).toStartWith("answered, but flight a did not take the message: tell it with flight send");
		expect(answered.plan.state).toBe("active");
		expect(await currentPlan()).toMatchObject({ state: "active" });
		held.release.resolve();
		await flight.land();

		const plan = (await currentPlan())!;
		expect(plan.state).toBe("active");
		expect(plan.steps.map(step => [step.id, step.state])).toEqual([["design", "completed"], ["build", "planned"], ["review", "planned"]]);
		expect(plan.steps[0].checks.map(check => check.verdict)).toEqual(["fail", "fail", "pass"]);
	}, 300_000);
});
