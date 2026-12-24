/**
 * Live pinned-omp controller subagent test against a scratch server: with controller.yml
 * (`task.isolation.enabled: true`, `task.isolation.apply: false`), a controller can dispatch an
 * isolated working `task` subagent whose file write stays out of the controller's checkout.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../../client/index.ts";
import { SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { ALPHA, TOWER, closeRigs, ompBinary, removeScratch, scratch } from "../../../testing/extension-rig.ts";
import { standInProvider } from "../../../testing/provider.ts";
import { cleanHostEnv, cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../../testing/server.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const EXTENSION_FLAG = `--extension=${path.join(REPO_ROOT, "omp-session", "shared", "extension.ts")}`;
const CONTROLLER_CONFIG = path.join(REPO_ROOT, "omp-session", "controller", "controller.yml");

afterEach(async () => {
	closeRigs();
	await cleanupTestServers();
});
afterAll(async () => {
	closeRigs();
	await cleanupTestServers();
	removeScratch();
});

describe("controller isolated working subagent on pinned omp", () => {
	test("a controller with controller.yml dispatches an isolated working subagent whose write stays out of the controller's checkout", async () => {
		const dir = scratch();
		const repo = path.join(dir, "app");
		const home = path.join(dir, "home");
		const agent = path.join(dir, "agent");
		const cfgDir = path.join(dir, "cfg");
		for (const folder of [repo, home, agent, cfgDir]) fs.mkdirSync(folder, { recursive: true });

		fs.writeFileSync(
			path.join(agent, "config.yml"),
			[
				"setupVersion: 2",
				"startup:",
				"  setupWizard: false",
				"task:",
				"  isolation:",
				"    enabled: false",
				"    apply: true",
				"",
			].join("\n"),
		);

		fs.writeFileSync(path.join(repo, "seed.txt"), "seed\n");
		const gitEnv = cleanHostEnv({ HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
		for (const args of [
			["init", "-b", "main"],
			["config", "user.name", "Test"],
			["config", "user.email", "test@example.com"],
			["add", "seed.txt"],
			["commit", "-m", "init"],
		]) {
			const res = Bun.spawnSync(["git", ...args], { cwd: repo, env: gitEnv });
			if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
		}

		const running = await startServer(mkHome());
		const admin = createClient({ baseUrl: running.url, token: running.humanToken });
		const towerId = (await admin.agents.createTower({ place_key: ALPHA.main, label: TOWER.label })).id;
		const ctrlMint = await mintTokenFile(running, { role: "controller", tower_id: towerId });

		let workerStep = 0;
		const provider = standInProvider(request => {
			const names = (request.tools ?? []).map(tool => tool.name.replace(/^_/, ""));
			const seen = JSON.stringify(request.messages);
			if (names.includes("yield")) return "text";
			if (names.includes("task")) {
				if (!seen.includes("Spawned agent")) {
					return {
						tool: "task",
						input: {
							context: "Create a small file in your isolated copy.",
							tasks: [{ agent: "task", name: "Work", task: "Write probe.txt and confirm its path and content.", solutionSpace: "none", isolated: true }],
						},
					};
				}
				return "text";
			}
			if (names.includes("write")) {
				if (workerStep === 0) {
					workerStep = 1;
					return { tool: "write", input: { path: "probe.txt", content: "from isolated subagent\n" } };
				}
				if (workerStep === 1) {
					workerStep = 2;
					return { tool: "bash", input: { command: "pwd -P && cat probe.txt" } };
				}
			}
			return "text";
		});

		try {
			const proc = Bun.spawn(
				[ompBinary(), "-p", "--no-session", "--no-title", `--config=${CONTROLLER_CONFIG}`, EXTENSION_FLAG, "hi"],
				{
					cwd: repo,
					env: cleanHostEnv({
						HOME: dir,
						PI_CODING_AGENT_DIR: agent,
						PI_CONFIG_DIR: cfgDir,
						GIT_CONFIG_NOSYSTEM: "1",
						GIT_CONFIG_GLOBAL: "/dev/null",
						ANTHROPIC_API_KEY: "placeholder-no-requests-are-sent",
						ANTHROPIC_BASE_URL: provider.url,
						AIRPORT_ROLE: "controller",
						AIRPORT_HOME: home,
						AIRPORT_SPACE: towerId,
						[SERVER_URL_FILE_ENV]: running.urlFile,
						[TOKEN_FILE_ENV]: ctrlMint.tokenFile,
					}),
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
			if (code !== 0) throw new Error(`omp exited ${code}: ${stderr}`);

			const workerToolResults = provider.requests
				.filter(request => {
					const names = (request.tools ?? []).map(tool => tool.name.replace(/^_/, ""));
					return !names.includes("task") && names.includes("write");
				})
				.flatMap(request => request.messages as Array<{ role?: string; content?: unknown }>)
				.filter(message => message.role === "user" && Array.isArray(message.content))
				.flatMap(message => message.content as Array<{ type?: string; is_error?: boolean; content?: unknown }>)
				.filter(block => block.type === "tool_result")
				.map(block => ({
					isError: Boolean(block.is_error),
					text: typeof block.content === "string" ? block.content : JSON.stringify(block.content),
				}));
			const verified = workerToolResults.find(result => !result.isError && result.text.includes("from isolated subagent"));
			expect(workerStep).toBe(2);
			expect(verified).toBeDefined();
			expect(verified!.text).not.toContain(fs.realpathSync(repo));
			expect(fs.existsSync(path.join(repo, "probe.txt"))).toBe(false);
		} finally {
			provider.stop();
		}
	}, 120_000);
});
