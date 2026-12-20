import { describe, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AirportClient } from "../client/index.ts";
import { ADMIN_TOKEN_FILE_ENV, SERVER_URL_FILE_ENV } from "../core/host/server-env.ts";
import { cleanupTestServers, mkHome, type RunningServer, startServer } from "./server.ts";
import { World } from "./world.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const SHIM_PATH = path.resolve(import.meta.dir, "herdr-shim.ts");
const DEFAULT_RUST_BIN = path.resolve(REPO_ROOT, "target/debug/airport");
const ENV_ALLOWLIST = ["TERM", "LANG", "LC_ALL", "TZ"] as const;

export const RUST_CLI_BIN_ENV = "AIRPORT_RUST_CLI_BIN";
export const CLI_TARGETS_ENV = "AIRPORT_CLI_TARGETS";

/** Resolves the built Rust `airport` binary path (`AIRPORT_RUST_CLI_BIN`, defaulting to `target/debug/airport`). */
export function resolveRustCliBin(env: NodeJS.ProcessEnv = process.env): string {
	return path.resolve(env[RUST_CLI_BIN_ENV]?.trim() || DEFAULT_RUST_BIN);
}

export interface CliTarget {
	name: string;
	cmd: string[];
}

export interface CliResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface RunOptions {
	env?: Record<string, string>;
	stdin?: string;
}

export interface CliFixture {
	/** Scripted Herdr window/core state; its call log records `hc` and `herdr-app` invocations made through the shims. */
	world: World;
	repo: string;
	placeKey: string;
	server?: RunningServer;
	unexpected: string[];
	run(target: CliTarget, argv: string[], opts?: RunOptions): Promise<CliResult>;
}

const cleanups = new Set<() => void>();

/** Disposes every active CLI fixture and any scratch server it started; each spec file registers `afterEach(cleanupCliFixtures)`. */
export async function cleanupCliFixtures(): Promise<void> {
	for (const cleanup of [...cleanups]) cleanup();
	cleanups.clear();
	await cleanupTestServers();
}

export function resolveCliTargets(
	env: NodeJS.ProcessEnv = process.env,
	defaultRustBin: string = DEFAULT_RUST_BIN,
	tsCliPath: string = path.resolve(REPO_ROOT, "program/cli/cli.ts"),
): { targets: CliTarget[]; skippedRust?: string } {
	const mode = (env[CLI_TARGETS_ENV] ?? "").trim().toLowerCase();
	const targets: CliTarget[] = [];
	if (mode !== "rust" && fs.existsSync(tsCliPath)) {
		targets.push({ name: "ts", cmd: [process.execPath, tsCliPath] });
	}
	const explicit = env[RUST_CLI_BIN_ENV];
	if (explicit !== undefined) {
		const trimmed = explicit.trim();
		if (!trimmed) {
			if (mode === "rust") {
				throw new Error(`${CLI_TARGETS_ENV}=rust requires a Rust binary (${RUST_CLI_BIN_ENV} is empty)`);
			}
			return { targets, skippedRust: `rust binary skipped (${RUST_CLI_BIN_ENV} is empty)` };
		}
		const bin = path.resolve(trimmed);
		if (!fs.existsSync(bin)) {
			throw new Error(`${RUST_CLI_BIN_ENV} points to missing binary: ${bin}`);
		}
		targets.push({ name: "rust", cmd: [bin] });
		return { targets };
	}
	if (fs.existsSync(defaultRustBin)) {
		targets.push({ name: "rust", cmd: [defaultRustBin] });
		return { targets };
	}
	if (mode === "rust") {
		throw new Error(`${CLI_TARGETS_ENV}=rust requires a Rust binary, absent at ${defaultRustBin}`);
	}
	return { targets, skippedRust: `rust binary absent at ${defaultRustBin} (set ${RUST_CLI_BIN_ENV} to test it)` };
}

let loggedSkip = false;

/**
 * Runs a black-box CLI spec suite as a table over every active binary target.
 * Skips the Rust leg with a clear line when the default binary is absent (or `AIRPORT_RUST_CLI_BIN` is empty),
 * and fails immediately when `AIRPORT_RUST_CLI_BIN` names a missing file.
 */
export function describeCli(name: string, define: (target: CliTarget) => void): void {
	const { targets, skippedRust } = resolveCliTargets();
	describe(name, () => {
		describe.each(targets.map(target => [target.name, target] as const))("%s", (_label, target) => {
			define(target);
		});
		if (skippedRust) {
			if (!loggedSkip) {
				loggedSkip = true;
				console.log(`[cli-spec] ${skippedRust}`);
			}
			describe("rust", () => {
				test.skip(skippedRust, () => {});
			});
		}
	});
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function writeShim(binDir: string, tool: "hc" | "herdr-app", url: string): void {
	const script = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(SHIM_PATH)} ${shellQuote(url)} ${tool} "$@"\n`;
	fs.writeFileSync(path.join(binDir, tool), script, { mode: 0o755 });
}

function initGitRepo(repo: string, gitconfig: string): void {
	const env = { ...process.env, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" };
	for (const args of [["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "init"]]) {
		const res = Bun.spawnSync(["git", ...args], { cwd: repo, env, stdin: "ignore" });
		if (res.exitCode !== 0) {
			throw new Error(`git ${args.join(" ")} failed (${res.exitCode}): ${res.stderr.toString()}`);
		}
	}
}

export async function createCliFixture(options: { server?: boolean } = {}): Promise<CliFixture> {
	const server = options.server ? await startServer(mkHome()) : undefined;
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-cli-spec-")));
	const repo = path.join(root, "alpha");
	const home = path.join(root, "home");
	const state = path.join(root, "state");
	const tmp = path.join(root, "tmp");
	const bin = path.join(root, "bin");
	for (const dir of [repo, home, state, tmp, bin]) fs.mkdirSync(dir, { recursive: true });

	const gitconfig = path.join(root, "gitconfig");
	fs.writeFileSync(gitconfig, "[user]\n\tname = Test\n\temail = test@example.com\n");
	initGitRepo(repo, gitconfig);

	const world = new World();
	const unexpected: string[] = [];
	const bridge = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const { tool, argv } = (await req.json()) as { tool: string; argv: string[] };
			try {
				return Response.json(await world.run([tool, ...argv]));
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				unexpected.push(message);
				return Response.json({ code: 126, stdout: "", stderr: `${message}\n` });
			}
		},
	});
	const bridgeUrl = `http://127.0.0.1:${bridge.port}`;
	writeShim(bin, "hc", bridgeUrl);
	writeShim(bin, "herdr-app", bridgeUrl);

	cleanups.add(() => {
		bridge.stop(true);
		fs.rmSync(root, { recursive: true, force: true });
	});

	return {
		world,
		repo,
		placeKey: fs.realpathSync.native(repo),
		server,
		unexpected,
		async run(target, argv, opts = {}) {
			const env: Record<string, string> = {
				PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
				HOME: home,
				TMPDIR: tmp,
				SHELL: "/bin/sh",
				XDG_STATE_HOME: path.join(root, "xdg-state"),
				XDG_CONFIG_HOME: path.join(root, "xdg-config"),
				XDG_DATA_HOME: path.join(root, "xdg-data"),
				XDG_CACHE_HOME: path.join(root, "xdg-cache"),
				XDG_BIN_HOME: path.join(root, "xdg-bin"),
				XDG_RUNTIME_DIR: path.join(root, "xdg-run"),
				AIRPORT_HOME: state,
				GIT_CONFIG_GLOBAL: gitconfig,
				GIT_CONFIG_NOSYSTEM: "1",
			};
			for (const key of ENV_ALLOWLIST) {
				const value = process.env[key];
				if (value !== undefined) env[key] = value;
			}
			if (server) {
				env[SERVER_URL_FILE_ENV] = server.urlFile;
				env[ADMIN_TOKEN_FILE_ENV] = server.humanTokenFile;
			}
			if (opts.env) Object.assign(env, opts.env);
			const beforeUnexpected = unexpected.length;
			const child = Bun.spawn([...target.cmd, ...argv], {
				cwd: repo,
				env,
				stdin: opts.stdin !== undefined ? new Blob([opts.stdin]) : "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			if (unexpected.length > beforeUnexpected) {
				throw new Error(`unexpected stand-in command(s): ${unexpected.slice(beforeUnexpected).join("; ")}`);
			}
			return { code, stdout, stderr };
		},
	};
}

export function startAckStream(
	client: AirportClient,
	terminalKey: string,
	mode: "idle_started" | "queued_aside" | "failed" = "idle_started",
	towerId = "sp1",
) {
	const acked: Array<{ kind: string; sender: string; payload: unknown }> = [];
	const stream = client.events({
		towerId,
		scope: ["delivery_created"],
		onEvent: async () => {
			const list = await client.deliveries.list(terminalKey);
			for (const d of list) {
				if (d.state !== "pending") continue;
				const claimed = await client.deliveries.claim(d.id);
				acked.push({ kind: claimed.kind, sender: claimed.sender, payload: claimed.payload });
				await client.deliveries.ack(d.id, mode);
			}
		},
	});
	return { acked, ready: stream.ready, stop: () => stream.close() };
}
