/**
 * Live pinned-omp RPC test proving automatic compaction in a real omp process captures
 * a checkpoint on a real scratch `airport-server` through `omp-session/shared/extension.ts`.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient, readUrlFile } from "../../../client/index.ts";
import { folderPlaceKey } from "../../../core/host/run.ts";
import { SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import type { ProviderRequest } from "../../../testing/provider.ts";
import { cleanHostEnv, cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../../testing/server.ts";
import { git, gitSandbox } from "../../../testing/world.ts";

const EXTENSION_PATH = path.join(import.meta.dir, "..", "..", "shared", "extension.ts");
const SUMMARY_TEXT = "Live compaction checkpoint summary from stand-in summarizer.";
gitSandbox();

const openProcs: Bun.Subprocess[] = [];
const openServers: { stop: (close?: boolean) => void }[] = [];
const scratchDirs: string[] = [];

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
	while (openServers.length) openServers.pop()!.stop(true);
	await cleanupTestServers();
});

afterAll(() => {
	for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// Polls external airport-server HTTP state across process boundaries where fake timers do not apply.
async function until(what: string, holds: () => boolean | Promise<boolean>, timeoutMs = 30_000): Promise<void> {
	for (const end = Date.now() + timeoutMs; !(await holds()); await Bun.sleep(100)) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
	}
}

/** Local Anthropic SSE stand-in returning `input_tokens: 45000` on turn 2 and `SUMMARY_TEXT` on tool-less summarizer calls. */
function compactionProvider(): { url: string; requests: ProviderRequest[] } {
	const requests: ProviderRequest[] = [];
	let toolTurns = 0;
	const sse = (model: string, id: string, inputTokens: number, text: string): string =>
		(
			[
				["message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 1 } } }],
				["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
				["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
				["content_block_stop", { type: "content_block_stop", index: 0 }],
				["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 50 } }],
				["message_stop", { type: "message_stop" }],
			] as [string, object][]
		)
			.map(([event, body]) => `event: ${event}\ndata: ${JSON.stringify(body)}\n\n`)
			.join("");

	const server = Bun.serve({
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			if (!new URL(request.url).pathname.endsWith("/messages")) return Response.json({ input_tokens: 10, data: [] });
			const body: ProviderRequest = JSON.parse(await request.text());
			requests.push(body);
			if (!body.tools?.length) {
				return new Response(sse(body.model, `msg_sum_${requests.length}`, 200, SUMMARY_TEXT), { headers: { "content-type": "text/event-stream" } });
			}
			toolTurns++;
			const text = toolTurns === 1 ? `First turn response to compact: ${"context ".repeat(120)}` : "Second turn response crossing the compaction threshold.";
			return new Response(sse(body.model, `msg_turn_${requests.length}`, toolTurns >= 2 ? 45_000 : 1_000, text), { headers: { "content-type": "text/event-stream" } });
		},
	});
	openServers.push(server);
	return { url: `http://127.0.0.1:${server.port}`, requests };
}

function attachRpcReader(stdout: ReadableStream<Uint8Array>, provider: { requests: ProviderRequest[] }) {
	const frames: Record<string, unknown>[] = [];
	const waiters: { predicate: () => boolean; resolve: () => void }[] = [];
	const notify = () => {
		for (let i = waiters.length - 1; i >= 0; i--) {
			if (waiters[i]!.predicate()) waiters.splice(i, 1)[0]!.resolve();
		}
	};
	const waitForFrame = (what: string, predicate: () => boolean, timeoutMs = 20_000): Promise<void> => {
		if (predicate()) return Promise.resolve();
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const timer = setTimeout(() => {
			const seen = frames.map(f => f.type).join(", ");
			const notices = frames.filter(f => f.type === "notice").map(f => JSON.stringify(f)).join("; ");
			reject(new Error(`timed out waiting for ${what}; seen: [${seen}]; notices: [${notices}]; provider requests: ${provider.requests.length}`));
		}, timeoutMs);
		waiters.push({ predicate, resolve: () => { clearTimeout(timer); resolve(); } });
		return promise;
	};
	const done = (async () => {
		const reader = stdout.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			for (let next = await reader.read(); !next.done; next = await reader.read()) {
				buffer += decoder.decode(next.value, { stream: true });
				for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
					const line = buffer.slice(0, nl).trim();
					buffer = buffer.slice(nl + 1);
					if (!line) continue;
					try {
						frames.push(JSON.parse(line) as Record<string, unknown>);
						notify();
					} catch {
						// ignore non-JSON diagnostic lines
					}
				}
			}
		} finally {
			reader.releaseLock();
		}
	})();
	return { frames, waitForFrame, done };
}

describe("live pinned omp automatic compaction checkpoint capture", () => {
	test("automatic threshold compaction in RPC mode stores checkpoint C1 on the real airport-server", async () => {
		const omp = Bun.which("omp");
		if (!omp) throw new Error("`omp` not found on PATH");

		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-omp-compact-")));
		scratchDirs.push(root);
		const repo = path.join(root, "repo");
		const airportHome = path.join(root, "airport-home");
		const sessionDir = path.join(root, "sessions");
		const [homeDir, agentDir, cfgDir, xdgCfg, xdgData, xdgState, xdgCache] = ["home", "agent", "cfg", "xdg-cfg", "xdg-data", "xdg-state", "xdg-cache"].map(
			n => path.join(root, "omp", n),
		);
		for (const folder of [repo, airportHome, sessionDir, homeDir, agentDir, cfgDir, xdgCfg, xdgData, xdgState, xdgCache]) {
			fs.mkdirSync(folder, { recursive: true });
		}

		const placeKey = folderPlaceKey(repo);
		git(repo, "init", "-q", "-b", "main");
		fs.writeFileSync(path.join(repo, "README.md"), "hi\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "init");

		const server = await startServer(mkHome());
		const human = createClient({ baseUrl: readUrlFile(server.urlFile), tokenFile: server.humanTokenFile });
		const tower = await human.agents.createTower({ place_key: placeKey, label: "team" });
		await human.agents.updateTower(tower.id, { repo: { key: placeKey, label: "team", main: repo } });
		const controllerMint = await mintTokenFile(server, { role: "controller", tower_id: tower.id });

		fs.writeFileSync(
			path.join(agentDir, "config.yml"),
			[
				"setupVersion: 2",
				"startup:",
				"  setupWizard: false",
				"compaction:",
				"  enabled: true",
				"  methodOrder:",
				"    - soft",
				"  thresholdTokens: 40000",
				"  keepRecentTokens: 100",
				"  reserveTokens: 1000",
				"  asyncEnabled: false",
				"  autoContinue: false",
				"",
			].join("\n"),
		);

		const provider = compactionProvider();
		const proc = Bun.spawn(
			[omp, "--mode", "rpc", "--no-title", "--no-skills", "--no-rules", "--no-context-files", "--session-dir", sessionDir, "--extension", EXTENSION_PATH],
			{
				cwd: repo,
				env: cleanHostEnv({
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
					HOME: homeDir,
					PI_CODING_AGENT_DIR: agentDir,
					PI_CONFIG_DIR: cfgDir,
					XDG_CONFIG_HOME: xdgCfg,
					XDG_DATA_HOME: xdgData,
					XDG_STATE_HOME: xdgState,
					XDG_CACHE_HOME: xdgCache,
					ANTHROPIC_BASE_URL: provider.url,
					ANTHROPIC_API_KEY: "placeholder-no-requests-are-sent",
					AIRPORT_ROLE: "controller",
					AIRPORT_SPACE: tower.id,
					AIRPORT_HOME: airportHome,
					[SERVER_URL_FILE_ENV]: server.urlFile,
					[TOKEN_FILE_ENV]: controllerMint.tokenFile,
				}),
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		openProcs.push(proc);

		const rpc = attachRpcReader(proc.stdout, provider);
		const send = (cmd: object) => proc.stdin.write(`${JSON.stringify(cmd)}\n`);

		await rpc.waitForFrame("rpc ready frame", () => rpc.frames.some(f => f.type === "ready"));
		await until("controller session registered on server", async () =>
			(await human.agents.listSessions(tower.id, `controller:${tower.id}`)).some(row => row.key === `controller:${tower.id}`),
		);

		send({ id: "turn-1", type: "prompt", message: `First turn prompt with enough words to compact: ${"planning ".repeat(120)}` });
		await rpc.waitForFrame("turn 1 settled", () => rpc.frames.filter(f => f.type === "session_settled").length >= 1);

		send({ id: "turn-2", type: "prompt", message: "Second turn prompt triggering threshold auto-compaction." });
		await rpc.waitForFrame("auto_compaction_end frame", () => rpc.frames.some(f => f.type === "auto_compaction_end"));
		await until("checkpoint C1 stored on server", async () => (await human.checkpoints.list(tower.id)).checkpoints.length >= 1);

		const sessions = await human.agents.listSessions(tower.id, `controller:${tower.id}`);
		const controllerSession = sessions.find(row => row.key === `controller:${tower.id}`);
		expect((controllerSession?.omp_session_id ?? "").length).toBeGreaterThan(0);

		const listed = await human.checkpoints.list(tower.id);
		expect(listed.checkpoints).toHaveLength(1);
		expect(listed.more).toBe(0);
		const summary = listed.checkpoints[0]!;
		expect(summary).toMatchObject({ seq: 1, reason: "threshold", session_key: `controller:${tower.id}` });
		expect(summary.flight_id ?? null).toBeNull();
		expect(summary.callsign ?? null).toBeNull();
		expect(summary.compaction_entry_id.length).toBeGreaterThan(0);
		expect(summary.omp_session_id).toBe(controllerSession?.omp_session_id);

		const full = await human.checkpoints.get(tower.id, 1);
		expect(full.summary).toContain(SUMMARY_TEXT);
		expect(full).toMatchObject({ compaction_entry_id: summary.compaction_entry_id, reason: "threshold", omp_session_id: controllerSession?.omp_session_id });

		proc.kill();
		await proc.exited;
		await rpc.done;
	}, 120_000);
});
