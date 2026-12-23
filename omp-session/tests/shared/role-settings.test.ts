/**
 * Role settings overlays in pinned omp against a scratch server: controller.yml and flight.yml override
 * contrary personal settings in the live session's tool schemas, prompt, and resolved config.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../../client/index.ts";
import { controllerRole, flightRole } from "../../../core/format/text.ts";
import { SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import {
	ALPHA,
	CAPTURE_EXTENSION,
	CONTROLLER_MD,
	SERVER_FLIGHT_ENV,
	TOWER,
	type Payload,
	closeRigs,
	ompBinary,
	removeScratch,
	scratch,
} from "../../../testing/extension-rig.ts";
import { cleanHostEnv, cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../../testing/server.ts";
import { standInProvider } from "../../../testing/provider.ts";
import { builtTemplates } from "../../../testing/templates.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const CHECKER_CONFIG = path.join(REPO_ROOT, "omp-session", "checker", "checker.yml");
const EXTENSION_FLAG = `--extension=${path.join(REPO_ROOT, "omp-session", "shared", "extension.ts")}`;
const CONTROLLER_CONFIG = path.join(REPO_ROOT, "omp-session", "controller", "controller.yml");
const FLIGHT_CONFIG = path.join(REPO_ROOT, "omp-session", "flight", "flight.yml");

afterEach(async () => {
	closeRigs();
	await cleanupTestServers();
});
afterAll(async () => {
	closeRigs();
	await cleanupTestServers();
	removeScratch();
});

function captureFirstRequest(
	cwd: string,
	agentDir: string,
	env: Record<string, string>,
	flags: string[],
): { names: string[]; tools: Payload["tools"]; system: string } {
	const capture = path.join(cwd, "capture.ts");
	const out = path.join(cwd, "payload.json");
	fs.writeFileSync(capture, CAPTURE_EXTENSION);
	fs.rmSync(out, { force: true });
	const cfgDir = path.join(cwd, "cfg");
	fs.mkdirSync(cfgDir, { recursive: true });
	const proc = Bun.spawnSync([ompBinary(), "-p", "--no-session", "--no-title", ...flags, "-e", capture, "hi"], {
		cwd,
		env: cleanHostEnv({
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			HOME: cwd,
			PI_CODING_AGENT_DIR: agentDir,
			PI_CONFIG_DIR: cfgDir,
			ANTHROPIC_API_KEY: "placeholder-no-requests-are-sent",
			CAPTURE_OUT: out,
			...env,
		}),
	});
	if (proc.exitCode !== 0) throw new Error(`omp exited ${proc.exitCode}: ${proc.stderr.toString()}`);
	const payload: Payload = JSON.parse(fs.readFileSync(out, "utf8"));
	const tools = payload.tools.map(t => ({ ...t, name: t.name.replace(/^_/, "") }));
	return { names: tools.map(t => t.name), tools, system: payload.system.map(b => b.text).join("\n") };
}

function configGet(cwd: string, agentDir: string, key: string, overlay?: string): string {
	const args = ["config", "get", key];
	if (overlay) args.push(`--config=${overlay}`);
	const proc = Bun.spawnSync([ompBinary(), ...args], {
		cwd,
		env: cleanHostEnv({
			HOME: cwd,
			PI_CODING_AGENT_DIR: agentDir,
			PI_CONFIG_DIR: path.join(cwd, "cfg"),
		}),
	});
	if (proc.exitCode !== 0) throw new Error(`omp config get ${key} exited ${proc.exitCode}: ${proc.stderr.toString()}`);
	return proc.stdout.toString().trim();
}

function taskItemProps(tools: Payload["tools"]): string[] {
	const taskTool = tools.find(t => t.name === "task");
	const items = (taskTool?.input_schema?.properties?.tasks as { items?: { properties?: Record<string, unknown> } } | undefined)?.items;
	return Object.keys(items?.properties ?? {}).sort();
}

describe("per-role host settings overlays on pinned omp", () => {
	test("controller.yml and flight.yml override contrary personal settings in live sessions against a scratch server", async () => {
		const dir = scratch();
		const home = path.join(dir, "home");
		const ctrlAgent = path.join(dir, "ctrl-agent");
		const flightAgent = path.join(dir, "flight-agent");
		const checkerAgent = path.join(dir, "checker-agent");
		for (const d of [home, ctrlAgent, flightAgent, checkerAgent]) fs.mkdirSync(d, { recursive: true });

		// Contrary personal settings: every airport-managed setting flipped the wrong way.
		fs.writeFileSync(
			path.join(ctrlAgent, "config.yml"),
			[
				"setupVersion: 2",
				"startup:",
				"  setupWizard: false",
				"worktree:",
				"  onStart: create",
				"task:",
				"  isolation:",
				"    enabled: false",
				"    apply: true",
				"  enableEffort: false",
				"  crossInstance: true",
				"skills:",
				"  enabled: false",
				"bash:",
				"  enabled: false",
				"plan:",
				"  defaultOnStartup: true",
				"",
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(flightAgent, "config.yml"),
			[
				"setupVersion: 2",
				"startup:",
				"  setupWizard: false",
				"worktree:",
				"  onStart: create",
				"terminal:",
				"  programStatus: false",
				"task:",
				"  isolation:",
				"    enabled: false",
				"    apply: false",
				"  enableEffort: false",
				"  crossInstance: true",
				"skills:",
				"  enabled: false",
				"bash:",
				"  enabled: false",
				"plan:",
				"  defaultOnStartup: true",
				"",
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(checkerAgent, "config.yml"),
			[
				"setupVersion: 2",
				"startup:",
				"  setupWizard: false",
				"bash:",
				"  enabled: false",
				"grep:",
				"  enabled: false",
				"glob:",
				"  enabled: false",
				"plan:",
				"  defaultOnStartup: true",
				"advisor:",
				"  enabled: true",
				"memory:",
				"  backend: mnemopi",
				"autolearn:",
				"  enabled: true",
				"goal:",
				"  enabled: true",
				"dev:",
				"  autoqa: true",
				"",
			].join("\n"),
		);

		const running = await startServer(mkHome());
		const admin = createClient({ baseUrl: running.url, token: running.humanToken });
		const towerId = (await admin.agents.createTower({ place_key: ALPHA.main, folder: ALPHA.main, label: TOWER.label })).id;
		const ctrlMint = await mintTokenFile(running, { role: "controller", tower_id: towerId, terminal_key: "t1" });
		const pilotMint = await mintTokenFile(running, { role: "pilot", tower_id: towerId, flight_id: "a", terminal_key: "t7" });

		const ctrlEnv = {
			AIRPORT_ROLE: "controller",
			AIRPORT_HOME: home,
			AIRPORT_SPACE: towerId,
			[SERVER_URL_FILE_ENV]: running.urlFile,
			[TOKEN_FILE_ENV]: ctrlMint.tokenFile,
		};
		const flightEnv = {
			...SERVER_FLIGHT_ENV,
			AIRPORT_SPACE: towerId,
			AIRPORT_HOME: home,
			AIRPORT_MAIN: ALPHA.main,
			[SERVER_URL_FILE_ENV]: running.urlFile,
			[TOKEN_FILE_ENV]: pilotMint.tokenFile,
		};

		const ctrlRoleFile = path.join(dir, "controller.md");
		fs.writeFileSync(ctrlRoleFile, controllerRole(CONTROLLER_MD, { label: TOWER.label, inRepo: true }));
		const flightRoleFile = path.join(dir, "flight-a.md");
		fs.writeFileSync(
			flightRoleFile,
			flightRole(
				builtTemplates().flight,
				{
					id: "a",
					title: "T",
					charter: "C",
					repo: ALPHA,
					terminal: "t7",
					launched: 0,
					copy: { path: "/s/wt", branch: "wt/20260101-000000", base: "refs/remotes/origin/main" },
				},
				{ tower: TOWER.label, main: ALPHA.main },
			),
		);

		const ctrlBaseFlags = [
			`--system-prompt-template=${ctrlRoleFile}`,
			EXTENSION_FLAG,
			`--plugin-dir=${path.join(REPO_ROOT, "prompts", "commands")}`,
			`--plugin-dir=${path.join(REPO_ROOT, "prompts")}`,
		];
		const flightBaseFlags = [
			`--system-prompt-template=${flightRoleFile}`,
			EXTENSION_FLAG,
			`--plugin-dir=${path.join(REPO_ROOT, "prompts")}`,
		];

		// Baselines without overlays: contrary personal settings take effect.
		const bareCtrl = captureFirstRequest(dir, ctrlAgent, ctrlEnv, ctrlBaseFlags);
		expect(bareCtrl.names).not.toContain("bash");
		expect(taskItemProps(bareCtrl.tools)).not.toContain("isolated");
		expect(taskItemProps(bareCtrl.tools)).not.toContain("effort");
		expect(bareCtrl.system).not.toContain("<skills>");

		const bareFlight = captureFirstRequest(dir, flightAgent, flightEnv, flightBaseFlags);
		expect(bareFlight.names).not.toContain("bash");
		expect(taskItemProps(bareFlight.tools)).not.toContain("isolated");
		expect(taskItemProps(bareFlight.tools)).not.toContain("effort");
		expect(bareFlight.system).not.toContain("<skills>");
		expect(bareFlight.system).toContain("agent://peers");

		// Controller with controller.yml: overrides every contrary personal setting, with isolation.apply off.
		const ctrl = captureFirstRequest(dir, ctrlAgent, ctrlEnv, [...ctrlBaseFlags, `--config=${CONTROLLER_CONFIG}`]);
		expect(ctrl.names).toContain("bash");
		expect(taskItemProps(ctrl.tools)).toContain("isolated");
		expect(taskItemProps(ctrl.tools)).toContain("effort");
		expect(ctrl.tools.find(t => t.name === "task")?.description).toContain("changes retained, not applied");
		expect(ctrl.system).toContain("<skills>");
		expect(ctrl.system).toContain("- coordinating-flights:");

		// Flight with flight.yml: overrides every contrary personal setting, with isolation.apply on.
		const flight = captureFirstRequest(dir, flightAgent, flightEnv, [...flightBaseFlags, `--config=${FLIGHT_CONFIG}`]);
		expect(flight.names).toContain("bash");
		expect(taskItemProps(flight.tools)).toContain("isolated");
		expect(taskItemProps(flight.tools)).toContain("effort");
		expect(flight.tools.find(t => t.name === "task")?.description).toContain("successful changes apply to parent");
		expect(flight.system).toContain("<skills>");
		expect(flight.system).not.toContain("agent://peers");

		// Checker with checker.yml: exact checker flags against standInProvider so --no-tools and --output-schema run without a test extension.
		const checkerSchema = path.join(dir, "checker-schema.json");
		fs.writeFileSync(
			checkerSchema,
			JSON.stringify({
				type: "object",
				properties: { ok: { type: "boolean" } },
				required: ["ok"],
				additionalProperties: false,
			}),
		);
		const runChecker = async (overlay?: string): Promise<{ exitCode: number; stderr: string; tools: string[] }> => {
			const provider = standInProvider([{ tool: "yield", input: { data: { ok: true } } }]);
			try {
				const args = [
					"-p",
					"--no-extensions",
					"--no-skills",
					"--no-rules",
					"--no-context-files",
					"--no-title",
					"--no-session",
					"--no-tools",
					...(overlay ? [`--config=${overlay}`] : []),
					"--tools=read,grep,glob,bash",
					"--output-schema",
					checkerSchema,
					"--output-schema-mode=strict",
					"check",
				];
				const proc = Bun.spawn([ompBinary(), ...args], {
					cwd: dir,
					env: cleanHostEnv({
						HOME: dir,
						PI_CODING_AGENT_DIR: checkerAgent,
						PI_CONFIG_DIR: path.join(dir, "cfg"),
						ANTHROPIC_API_KEY: "placeholder-no-requests-are-sent",
						ANTHROPIC_BASE_URL: provider.url,
					}),
					stdout: "pipe",
					stderr: "pipe",
				});
				const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
				const first = provider.requests.find(r => r.tools?.length);
				return {
					exitCode,
					stderr,
					tools: (first?.tools ?? []).map(t => t.name.replace(/^_/, "")).sort(),
				};
			} finally {
				provider.stop();
			}
		};
		const bareChecker = await runChecker();
		expect(bareChecker.exitCode).not.toBe(0);
		expect(bareChecker.stderr).toContain("grep, glob, bash");
		const withCheckerConfig = await runChecker(CHECKER_CONFIG);
		expect(withCheckerConfig.exitCode).toBe(0);
		expect(withCheckerConfig.tools).toEqual(["bash", "glob", "grep", "read", "yield"]);
		// Resolved config checks for interactive-only / non-prompt settings across all three roles.
		expect(configGet(dir, ctrlAgent, "task.crossInstance")).toBe("true");
		expect(configGet(dir, ctrlAgent, "task.crossInstance", CONTROLLER_CONFIG)).toBe("false");
		expect(configGet(dir, ctrlAgent, "plan.defaultOnStartup")).toBe("true");
		expect(configGet(dir, ctrlAgent, "plan.defaultOnStartup", CONTROLLER_CONFIG)).toBe("false");
		expect(configGet(dir, ctrlAgent, "worktree.onStart", CONTROLLER_CONFIG)).toBe("off");

		expect(configGet(dir, flightAgent, "worktree.onStart")).toBe("create");
		expect(configGet(dir, flightAgent, "worktree.onStart", FLIGHT_CONFIG)).toBe("off");
		expect(configGet(dir, flightAgent, "plan.defaultOnStartup", FLIGHT_CONFIG)).toBe("false");
		expect(configGet(dir, flightAgent, "terminal.programStatus")).toBe("false");
		expect(configGet(dir, flightAgent, "terminal.programStatus", FLIGHT_CONFIG)).toBe("true");

		for (const [key, contrary, expected] of [
			["plan.defaultOnStartup", "true", "false"],
			["advisor.enabled", "true", "false"],
			["memory.backend", "mnemopi", "off"],
			["autolearn.enabled", "true", "false"],
			["goal.enabled", "true", "false"],
			["dev.autoqa", "true", "false"],
		] as const) {
			expect(configGet(dir, checkerAgent, key)).toBe(contrary);
			expect(configGet(dir, checkerAgent, key, CHECKER_CONFIG)).toBe(expected);
		}
	}, 120_000);
});
