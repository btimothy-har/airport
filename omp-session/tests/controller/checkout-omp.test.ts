/**
 * Real pinned omp (as controller) against a real scratch Rust server, verifying the
 * running-task guard live (running background task -> refused -> cancelled -> settled -> allowed)
 * and `flight { op: "reset" }` end to end against the real reset endpoint.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { ompBinary } from "../../../testing/extension-rig.ts";
import { EXTENSION_FLAG, isolatedOmpEnv, mkScratchDir, toolTurns, until } from "../../../testing/live-omp.ts";
import { makeHerdrAppShim, makeInstallDir, postJson, readJson, startStandIn } from "../../../testing/open-tower-standin.ts";
import { partsOf, type ProviderRequest, resultText } from "../../../testing/provider.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../../testing/server.ts";
import { git, gitSandbox } from "../../../testing/world.ts";

const gitHead = (dir: string): string =>
	Bun.spawnSync(["git", "-C", dir, "rev-parse", "HEAD"], { stdout: "pipe" }).stdout.toString().trim();

const sse = (chunks: Array<{ type: string; [key: string]: unknown }>): Response =>
	new Response(chunks.map(c => `event: ${c.type}\ndata: ${JSON.stringify(c)}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});

const toolReply = (name: string, input: object, id: string): Response =>
	sse([
		{ type: "message_start", message: { id: `m-${id}`, type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input } },
		{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	]);

const textReply = (text: string): Response =>
	sse([
		{ type: "message_start", message: { id: "m-text", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	]);

gitSandbox();

const openProcs: Bun.Subprocess[] = [];
const openProviders: { stop: () => void }[] = [];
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
	while (openProviders.length) openProviders.pop()!.stop();
	await cleanupTestServers();
});

afterAll(() => {
	for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("real pinned omp controller flight reset", () => {
	test("refuses reset while a background task is running and after cancel until settled, then resets end to end", async () => {
		const dir = mkScratchDir("airport-reset-omp-", scratchDirs);
		const origin = path.join(dir, "origin.git");
		const seed = path.join(dir, "seed");
		const main = path.join(dir, "app");
		const userHome = path.join(dir, "user-home");
		for (const folder of [origin, seed, userHome]) fs.mkdirSync(folder, { recursive: true });
		git(origin, "init", "-q", "--bare", "-b", "main");
		git(seed, "init", "-q", "-b", "main");
		fs.writeFileSync(path.join(seed, ".gitignore"), "cache/\n");
		fs.writeFileSync(path.join(seed, "README.md"), "v1\n");
		git(seed, "add", ".");
		git(seed, "commit", "-q", "-m", "v1");
		git(seed, "remote", "add", "origin", origin);
		git(seed, "push", "-q", "-u", "origin", "main");
		git(dir, "clone", "-q", origin, main);

		const home = mkHome();
		const realHome = fs.realpathSync(home);
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: main, machine: null, active: true, tabs: [] }], {
			newTabTerminal: "t10",
		});
		const server = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(realHome, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			HOME: userHome,
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const openedRes = await postJson(`${server.url}/api/v1/machine/towers/open`, server.humanToken, {});
		expect(openedRes.status).toBe(200);
		const { tower_id: towerId } = await readJson<{ tower_id: string }>(openedRes);
		const tower = await readJson<{ controller_checkout_path: string }>(
			await fetch(`${server.url}/api/v1/towers/${encodeURIComponent(towerId)}`, {
				headers: { authorization: `Bearer ${server.humanToken}` },
			}),
		);
		const checkout = tower.controller_checkout_path;
		fs.writeFileSync(path.join(checkout, "README.md"), "dirty\n");
		fs.writeFileSync(path.join(checkout, "stray.txt"), "untracked\n");
		fs.mkdirSync(path.join(checkout, "cache"), { recursive: true });
		fs.writeFileSync(path.join(checkout, "cache", "warm"), "keep\n");

		fs.writeFileSync(path.join(seed, "README.md"), "v2\n");
		git(seed, "add", "README.md");
		git(seed, "commit", "-q", "-m", "v2");
		git(seed, "push", "-q", "origin", "main");
		const v2Sha = gitHead(seed);

		// Tiny test-only driver extension: cancels the running task after the first reset refusal,
		// verifies the synchronous cancelled-without-endTime snapshot, and wakes the final reset turn once settled.
		const cancelSnapPath = path.join(dir, "cancel-snap.json");
		const settledPath = path.join(dir, "cancel-settled.json");
		const driverExt = path.join(dir, "driver.ts");
		fs.writeFileSync(
			driverExt,
			`import * as fs from "node:fs";
export default function (pi: { on: (ev: string, fn: (e: Record<string, unknown>, ctx: Record<string, unknown>) => void) => void; sendUserMessage: (t: string) => void }) {
	let cancelled = false;
	pi.on("tool_result", (e, ctx) => {
		if ((ctx.agent as { kind: string }).kind !== "main" || e.toolName !== "flight" || !e.isError || cancelled) return;
		const getSnap = ctx.getAsyncJobSnapshot as () => { running: { id: string; type: string }[]; recent: { id: string; endTime?: number }[] } | null;
		const job = getSnap()?.running.find(j => j.type === "task");
		if (!job) return;
		cancelled = true;
		(ctx.cancelAsyncJob as (id: string) => boolean)(job.id);
		fs.writeFileSync(${JSON.stringify(cancelSnapPath)}, JSON.stringify(getSnap()));
		const poll = setInterval(() => {
			const settled = getSnap()?.recent.find(j => j.id === job.id);
			if (settled && settled.endTime !== undefined) {
				clearInterval(poll);
				fs.writeFileSync(${JSON.stringify(settledPath)}, JSON.stringify(settled));
			}
		}, 20);
		poll.unref?.();
	});
}
`,
		);

		const mainRequests: ProviderRequest[] = [];
		const subArrived = Promise.withResolvers<void>();
		let step = 0;
		const provider = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 255,
			async fetch(req) {
				const body = (await req.json()) as ProviderRequest;
				const isMain = (body.tools ?? []).some(t => t.name === "flight");
				if (!isMain) {
					subArrived.resolve();
					await new Promise<void>(resolve => {
						req.signal.addEventListener("abort", () => resolve());
						setTimeout(resolve, 10_000);
					});
					return new Response("aborted", { status: 499 });
				}
				mainRequests.push(body);
				step++;
				if (step === 1) {
					return toolReply(
						"task",
						{ context: "live guard check", i: "Running waiting scout", tasks: [{ agent: "scout", task: "wait", solutionSpace: "probe" }] },
						"call_task",
					);
				}
				if (step === 2) return toolReply("flight", { op: "reset" }, "call_reset_refused");
				if (step === 3) {
					await until("cancelled task settled", () => fs.existsSync(settledPath));
					return toolReply("flight", { op: "reset" }, "call_reset_ok");
				}
				return textReply("done");
			},
		});
		openProviders.push({ stop: () => provider.stop(true) });

		const controllerMint = await mintTokenFile(server, { role: "controller", tower_id: towerId });
		const proc = Bun.spawn(
			[ompBinary(), "-p", "--no-session", "--no-title", EXTENSION_FLAG, `--extension=${driverExt}`, "Run guard check."],
			{
				cwd: checkout,
				env: {
					...isolatedOmpEnv(dir, "controller", `http://127.0.0.1:${provider.port}`),
					AIRPORT_ROLE: "controller",
					AIRPORT_SPACE: towerId,
					AIRPORT_HOME: path.join(realHome, "ap"),
					[SERVER_URL_FILE_ENV]: server.urlFile,
					[TOKEN_FILE_ENV]: controllerMint.tokenFile,
				},
				stdout: "ignore",
				stderr: "ignore",
			},
		);
		openProcs.push(proc);
		const code = await proc.exited;
		expect(code).toBe(0);

		const turns = toolTurns(mainRequests);
		expect(turns).toHaveLength(4);
		const refusedResult = partsOf(turns[2].messages.at(-1))[0];
		expect(refusedResult?.is_error).toBe(true);
		expect(resultText(refusedResult)).toContain("cannot reset the controller checkout while a subagent task is running");

		const snapAfterCancel = JSON.parse(fs.readFileSync(cancelSnapPath, "utf8")) as {
			running: unknown[];
			recent: { type: string; status: string; endTime?: number }[];
		};
		expect(snapAfterCancel.running).toEqual([]);
		expect(snapAfterCancel.recent[0]).toMatchObject({ type: "task", status: "cancelled" });
		expect(snapAfterCancel.recent[0].endTime).toBeUndefined();

		const okResult = partsOf(turns[3].messages.at(-1))[0];
		expect(okResult?.is_error ?? false).toBe(false);
		expect(resultText(okResult)).toBe(
			`reset controller checkout to main (${v2Sha.slice(0, 7)}); discarded 1 tracked, 1 untracked`,
		);
		expect(gitHead(checkout)).toBe(v2Sha);
		expect(fs.readFileSync(path.join(checkout, "README.md"), "utf8")).toBe("v2\n");
		expect(fs.existsSync(path.join(checkout, "stray.txt"))).toBe(false);
		expect(fs.readFileSync(path.join(checkout, "cache", "warm"), "utf8")).toBe("keep\n");
	}, 60_000);
});
