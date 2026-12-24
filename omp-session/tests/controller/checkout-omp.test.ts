/**
 * Real pinned omp (as controller) against a real scratch Rust server, verifying
 * `flight { op: "reset" }` end to end from tool call through the real reset endpoint.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { ompBinary } from "../../../testing/extension-rig.ts";
import { EXTENSION_FLAG, isolatedOmpEnv, mkScratchDir, toolTurns } from "../../../testing/live-omp.ts";
import { makeHerdrAppShim, makeInstallDir, postJson, readJson, startStandIn } from "../../../testing/open-tower-standin.ts";
import { partsOf, resultText, standInProvider } from "../../../testing/provider.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../../testing/server.ts";
import { git, gitSandbox } from "../../../testing/world.ts";

const gitHead = (dir: string): string =>
	Bun.spawnSync(["git", "-C", dir, "rev-parse", "HEAD"], { stdout: "pipe" }).stdout.toString().trim();

gitSandbox();

const openProviders: { stop: () => void }[] = [];
const scratchDirs: string[] = [];

afterEach(async () => {
	while (openProviders.length) openProviders.pop()!.stop();
	await cleanupTestServers();
});

afterAll(() => {
	for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("real pinned omp controller flight reset", () => {
	test("runs flight reset end to end against the real server and hard-resets the controller checkout", async () => {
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
		const opened = await readJson<{ tower_id: string }>(openedRes);
		const towerId = opened.tower_id;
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

		const controllerMint = await mintTokenFile(server, { role: "controller", tower_id: towerId });
		const provider = standInProvider([{ tool: "flight", input: { op: "reset" } }, "text"]);
		openProviders.push(provider);

		const proc = Bun.spawn([ompBinary(), "-p", "--no-session", "--no-title", EXTENSION_FLAG, "Reset the checkout."], {
			cwd: checkout,
			env: {
				...isolatedOmpEnv(dir, "controller", provider.url),
				AIRPORT_ROLE: "controller",
				AIRPORT_SPACE: towerId,
				AIRPORT_HOME: path.join(realHome, "ap"),
				[SERVER_URL_FILE_ENV]: server.urlFile,
				[TOKEN_FILE_ENV]: controllerMint.tokenFile,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const code = await proc.exited;
		expect(code).toBe(0);

		const turns = toolTurns(provider.requests);
		expect(turns).toHaveLength(2);
		const resetResult = partsOf(turns[1].messages.at(-1))[0];
		expect(resetResult?.is_error ?? false).toBe(false);
		expect(resultText(resetResult)).toBe(
			`reset controller checkout to main (${v2Sha.slice(0, 7)}); discarded 1 tracked, 1 untracked`,
		);
		expect(gitHead(checkout)).toBe(v2Sha);
		expect(fs.readFileSync(path.join(checkout, "README.md"), "utf8")).toBe("v2\n");
		expect(fs.existsSync(path.join(checkout, "stray.txt"))).toBe(false);
		expect(fs.readFileSync(path.join(checkout, "cache", "warm"), "utf8")).toBe("keep\n");
	}, 120_000);
});
