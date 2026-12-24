import { expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import {
	type AppSpaceFixture,
	type StandInTerm,
	makeHerdrAppShim,
	makeInstallDir,
	readJson,
	startStandIn,
} from "../../testing/open-tower-standin.ts";
import { mkHome, startServer } from "../../testing/server.ts";

export type OpenTowerResponse = components["schemas"]["OpenTowerResponse"];
export type TowerView = components["schemas"]["TowerView"];

export function runGit(cwd: string, args: string[]): { code: number; stdout: string; stderr: string } {
	const res = Bun.spawnSync(["git", ...args], {
		cwd,
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
		},
		stdin: "ignore",
	});
	return { code: res.exitCode, stdout: res.stdout.toString().trim(), stderr: res.stderr.toString().trim() };
}

export function gitOrThrow(cwd: string, args: string[]): string {
	const res = runGit(cwd, args);
	if (res.code !== 0) throw new Error(`git ${args.join(" ")} failed (${res.code}): ${res.stderr}`);
	return res.stdout;
}

export function makeOriginRepo(
	baseDir: string,
	name: string,
	files: Record<string, string> = { "README.md": "hello\n" },
): { origin: string; main: string; headSha: string } {
	const originDir = path.join(baseDir, `${name}-origin.git`);
	const seedDir = path.join(baseDir, `${name}-seed`);
	const mainDir = path.join(baseDir, name);
	fs.mkdirSync(originDir, { recursive: true });
	fs.mkdirSync(seedDir, { recursive: true });
	gitOrThrow(originDir, ["init", "-q", "--bare", "-b", "main"]);
	gitOrThrow(seedDir, ["init", "-q", "-b", "main"]);
	for (const [rel, content] of Object.entries(files)) {
		const full = path.join(seedDir, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content);
	}
	gitOrThrow(seedDir, ["add", "."]);
	gitOrThrow(seedDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "initial"]);
	gitOrThrow(seedDir, ["remote", "add", "origin", originDir]);
	gitOrThrow(seedDir, ["push", "-q", "-u", "origin", "main"]);
	gitOrThrow(baseDir, ["clone", "-q", originDir, mainDir]);
	const realOrigin = fs.realpathSync(originDir);
	const realMain = fs.realpathSync(mainDir);
	const headSha = gitOrThrow(realMain, ["rev-parse", "HEAD"]);
	return { origin: realOrigin, main: realMain, headSha };
}

export async function putPlace(
	srvUrl: string,
	token: string,
	body: { folder: string; worktree_folder?: string | null; extra_paths?: string[]; setup_command?: string | null },
) {
	const res = await fetch(`${srvUrl}/api/v1/places`, {
		method: "PUT",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(res.status, await res.clone().text()).toBe(200);
}

export async function getTower(srvUrl: string, token: string, towerId: string): Promise<TowerView> {
	const res = await fetch(`${srvUrl}/api/v1/towers/${towerId}`, {
		headers: { authorization: `Bearer ${token}` },
	});
	expect(res.status).toBe(200);
	return readJson<TowerView>(res);
}

export function parseTabNew(line: string): { space: string; folder: string; argv: string[] } {
	const parsed: unknown = JSON.parse(line.slice("do tab.new ".length));
	if (!parsed || typeof parsed !== "object") {
		throw new Error(`unexpected tab.new payload: ${line}`);
	}
	const record = parsed as Record<string, unknown>;
	return {
		space: String(record.space ?? ""),
		folder: String(record.folder ?? ""),
		argv: Array.isArray(record.argv) ? record.argv.map(String) : [],
	};
}

export function lastTabNew(log: string[]): { space: string; folder: string; argv: string[] } {
	const line = log.filter(l => l.startsWith("do tab.new ")).at(-1);
	expect(line).toBeDefined();
	return parseTabNew(line!);
}

export function waitForFsCondition(watchDir: string, predicate: () => boolean, label: string): Promise<void> {
	if (predicate()) return Promise.resolve();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	let settled = false;
	const finish = (err?: unknown) => {
		if (settled) return;
		settled = true;
		watcher.close();
		if (err !== undefined) reject(err);
		else resolve();
	};
	const check = () => {
		try {
			if (predicate()) finish();
		} catch (err) {
			finish(err);
		}
	};
	const watcher = fs.watch(watchDir, check);
	watcher.on("error", err => finish(new Error(`watch failed waiting for ${label}: ${String(err)}`)));
	check();
	return promise;
}

export async function startCheckoutRig(
	spaces: AppSpaceFixture[],
	opts?: {
		home?: string;
		terms?: StandInTerm[];
		newTabTerminal?: string;
		newSpaceId?: string;
		extraBinDir?: string;
	},
) {
	const home = opts?.home ?? mkHome();
	const realHome = fs.realpathSync(home);
	const standIn = await startStandIn(home, opts?.terms ?? []);
	const shim = makeHerdrAppShim(home, spaces, {
		newTabTerminal: opts?.newTabTerminal ?? "t10",
		newSpaceId: opts?.newSpaceId,
	});
	const pathPrefix = opts?.extraBinDir ? `${opts.extraBinDir}:${shim.binDir}` : shim.binDir;
	const srv = await startServer(home, {
		AIRPORT_HERDR_SOCKET: standIn.sockPath,
		AIRPORT_HOME: path.join(realHome, "ap"),
		AIRPORT_INSTALL_DIR: makeInstallDir(home),
		HOME: realHome,
		PATH: `${pathPrefix}:${process.env.PATH ?? ""}`,
	});
	await standIn.waitConnected();
	return { home, realHome, standIn, shim, srv };
}
