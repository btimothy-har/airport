/**
 * Checker settings overlay in pinned omp: checker.yml overrides contrary personal settings so the
 * screenless checker receives only its four tools plus yield (no goal or report_issue) and confines
 * startup plan mode, advisor, memory, autolearn, goal, and Auto-QA.
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ompBinary, removeScratch, scratch } from "../../../testing/extension-rig.ts";
import { standInProvider } from "../../../testing/provider.ts";
import { cleanHostEnv } from "../../../testing/server.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const CHECKER_CONFIG = path.join(REPO_ROOT, "omp-session", "checker", "checker.yml");

afterAll(() => {
	removeScratch();
});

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

describe("checker host settings overlay on pinned omp", () => {
	test("checker.yml overrides contrary personal settings in a screenless checker run", async () => {
		const dir = scratch();
		const checkerAgent = path.join(dir, "checker-agent");
		const cfgDir = path.join(dir, "cfg");
		for (const d of [checkerAgent, cfgDir]) fs.mkdirSync(d, { recursive: true });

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
						PI_CONFIG_DIR: cfgDir,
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
