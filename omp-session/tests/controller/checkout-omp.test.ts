/**
 * Real pinned omp (as controller) against a real scratch Rust server with a thin SSE/reset proxy,
 * verifying live moved-branch custom-aside delivery and `flight { op: "reset" }` end to end.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient, type ControllerCheckoutUpdatedData } from "../../../client/index.ts";
import { folderPlaceKey } from "../../../core/host/run.ts";
import { SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { isolatedOmpEnv, mkScratchDir, spawnInteractiveOmp, toolTurns, until, userTexts } from "../../../testing/live-omp.ts";
import { partsOf, resultText, standInProvider } from "../../../testing/provider.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../../testing/server.ts";
import { git, gitSandbox } from "../../../testing/world.ts";

gitSandbox();

const openProcs: Bun.Subprocess[] = [];
const openProviders: { stop: () => void }[] = [];
const openProxies: { stop: () => void }[] = [];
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
	while (openProxies.length) openProxies.pop()!.stop();
	await cleanupTestServers();
});

afterAll(() => {
	for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("real pinned omp controller checkout notice and reset", () => {
	test("delivers a moved-branch custom aside notice to the model, runs flight reset, and deduplicates repeat events", async () => {
		const dir = mkScratchDir("airport-checkout-omp-", scratchDirs);
		const repo = path.join(dir, "repo");
		const airportHome = path.join(dir, "airport-home");
		for (const folder of [repo, airportHome]) fs.mkdirSync(folder, { recursive: true });
		const placeKey = folderPlaceKey(repo);
		git(repo, "init", "-q", "-b", "main");
		fs.writeFileSync(path.join(repo, "README.md"), "hi\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "init");

		const server = await startServer(mkHome());
		const human = createClient({ baseUrl: server.url, tokenFile: server.humanTokenFile });
		const tower = await human.agents.createTower({ place_key: placeKey, label: "team" });
		await human.agents.updateTower(tower.id, { repo: { key: placeKey, label: "team", main: repo } });
		const controllerMint = await mintTokenFile(server, { role: "controller", tower_id: tower.id });

		const encoder = new TextEncoder();
		const resetCalls: string[] = [];
		const sseReady = Promise.withResolvers<void>();
		let sseCtrl: ReadableStreamDefaultController<Uint8Array> | undefined;
		const resetPath = `/api/v1/machine/towers/${encodeURIComponent(tower.id)}/checkout/reset`;

		const proxy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 255,
			async fetch(req) {
				const url = new URL(req.url);
				if (req.method === "POST" && url.pathname === resetPath) {
					resetCalls.push(url.pathname);
					return new Response(
						JSON.stringify({
							checkout_path: repo,
							launch_dir: repo,
							branch: "main",
							previous_head: "aaaa111",
							head: "bbbb222",
							discarded_tracked: 1,
							discarded_untracked: 0,
							text: "reset controller checkout to main (bbbb222); discarded 1 tracked, 0 untracked",
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				const upstream = await fetch(`${server.url}${url.pathname}${url.search}`, {
					method: req.method,
					headers: req.headers,
					body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
				});
				if (url.pathname === "/api/v1/events" && upstream.ok && upstream.body) {
					const reader = upstream.body.getReader();
					const stream = new ReadableStream<Uint8Array>({
						start(ctrl) {
							sseCtrl = ctrl;
							sseReady.resolve();
							void (async () => {
								try {
									for (let r = await reader.read(); !r.done; r = await reader.read()) ctrl.enqueue(r.value);
								} catch {
									// closed
								} finally {
									try { ctrl.close(); } catch { /* closed */ }
								}
							})();
						},
						cancel() { void reader.cancel(); },
					});
					return new Response(stream, { status: upstream.status, headers: upstream.headers });
				}
				return upstream;
			},
		});
		openProxies.push({ stop: () => proxy.stop(true) });

		const proxyUrlFile = path.join(dir, "proxy.url");
		fs.writeFileSync(proxyUrlFile, `http://127.0.0.1:${proxy.port}\n`);

		const provider = standInProvider([{ tool: "flight", input: { op: "reset" } }, "text"]);
		openProviders.push(provider);
		const live = await spawnInteractiveOmp(
			repo,
			{
				...isolatedOmpEnv(dir, "controller", provider.url),
				AIRPORT_ROLE: "controller",
				AIRPORT_SPACE: tower.id,
				AIRPORT_HOME: airportHome,
				[SERVER_URL_FILE_ENV]: proxyUrlFile,
				[TOKEN_FILE_ENV]: controllerMint.tokenFile,
			},
			openProcs,
		);
		await sseReady.promise;
		await until("controller SSE stream live", async () => {
			const row = (await human.agents.listSessions(tower.id, `controller:${tower.id}`)).find(r => r.key === `controller:${tower.id}`);
			return row?.presence === "live";
		});

		const data: ControllerCheckoutUpdatedData = {
			tower_id: tower.id,
			checkout_path: repo,
			branch: "main",
			head: "aaaa111",
			target: "bbbb222",
			behind: 2,
			error: null,
		};
		const frame = encoder.encode(
			`data: ${JSON.stringify({ id: 0, type: "controller_checkout_updated", tower_id: tower.id, at: Date.now(), data })}\n\n`,
		);
		sseCtrl!.enqueue(frame);
		sseCtrl!.enqueue(frame);
		await until("controller saw notice and ran flight reset", () => toolTurns(provider.requests).length >= 2);
		await live.stop();
		const turns = toolTurns(provider.requests);
		expect(turns).toHaveLength(2);
		const expectedNotice =
			'Your checkout is 2 commits behind main; run `flight { op: "reset" }` when no subagent tasks are running to update it.';
		const noticeHits = userTexts(turns.at(-1)!).filter(t => t.includes(expectedNotice));
		expect(noticeHits).toHaveLength(1);
		const resetResult = partsOf(turns[1].messages.at(-1))[0];
		expect(resetResult?.is_error ?? false).toBe(false);
		expect(resultText(resetResult)).toBe("reset controller checkout to main (bbbb222); discarded 1 tracked, 0 untracked");
		expect(resetCalls).toHaveLength(1);
	}, 120_000);
});
