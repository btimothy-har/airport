import { describe, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type AirportClient, createClient } from "../client/index.ts";
import { ADMIN_TOKEN_FILE_ENV, SERVER_URL_FILE_ENV } from "../core/host/server-env.ts";
import { type HerdrStandIn, startHerdrStandIn } from "./herdr-standin.ts";
import { cleanupTestServers, mkHome, type RunningServer, startServer } from "./server.ts";
import { World } from "./world.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const SHIM_PATH = path.resolve(import.meta.dir, "herdr-shim.ts");
const DEFAULT_RUST_BIN = path.resolve(REPO_ROOT, "target/debug/airport");
const ENV_ALLOWLIST = ["TERM", "LANG", "LC_ALL", "TZ"] as const;

export const RUST_CLI_BIN_ENV = "AIRPORT_RUST_CLI_BIN";

/** Resolves the built Rust `airport` binary path (`AIRPORT_RUST_CLI_BIN`, defaulting to `target/debug/airport`). */
export function resolveRustCliBin(
	env: NodeJS.ProcessEnv = process.env,
	defaultRustBin: string = DEFAULT_RUST_BIN,
): string {
	const explicit = env[RUST_CLI_BIN_ENV];
	if (explicit !== undefined) {
		const trimmed = explicit.trim();
		if (!trimmed) {
			throw new Error(`${RUST_CLI_BIN_ENV} is empty`);
		}
		const bin = path.resolve(trimmed);
		if (!fs.existsSync(bin)) {
			throw new Error(`${RUST_CLI_BIN_ENV} points to missing binary: ${bin}`);
		}
		return bin;
	}
	if (fs.existsSync(defaultRustBin)) return defaultRustBin;
	throw new Error(`rust binary absent at ${defaultRustBin} (set ${RUST_CLI_BIN_ENV} to test it)`);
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
	herdr?: HerdrStandIn;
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

/** Runs a black-box CLI test suite against the built Rust `airport` binary. */
export function describeCli(name: string, define: (target: CliTarget) => void): void {
	const target: CliTarget = { name: "rust", cmd: [resolveRustCliBin()] };
	describe(name, () => {
		define(target);
	});
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function writeShim(binDir: string, tool: "hc" | "herdr-app", url: string): void {
	const script = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(SHIM_PATH)} ${shellQuote(url)} ${tool} "$@"\n`;
	fs.writeFileSync(path.join(binDir, tool), script, { mode: 0o755 });
}

export function initGitRepo(repo: string, gitconfig?: string): string {
	fs.mkdirSync(repo, { recursive: true });
	if (!gitconfig) {
		const res = Bun.spawnSync(["git", "init", "-q"], { cwd: repo, stdin: "ignore" });
		if (res.exitCode !== 0) {
			throw new Error(`git init failed (${res.exitCode}): ${res.stderr.toString()}`);
		}
		return fs.realpathSync(repo);
	}
	const env = { ...process.env, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" };
	for (const args of [["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "init"]]) {
		const res = Bun.spawnSync(["git", ...args], { cwd: repo, env, stdin: "ignore" });
		if (res.exitCode !== 0) {
			throw new Error(`git ${args.join(" ")} failed (${res.exitCode}): ${res.stderr.toString()}`);
		}
	}
	return fs.realpathSync(repo);
}

export async function createCliFixture(options: { server?: boolean; herdr?: boolean } = {}): Promise<CliFixture> {
	const srvHome = options.server ? mkHome() : undefined;
	const herdr = options.server && options.herdr ? await startHerdrStandIn(srvHome!, []) : undefined;
	const server = options.server ? await startServer(srvHome!, herdr ? { AIRPORT_HERDR_SOCKET: herdr.sockPath } : {}) : undefined;
	if (herdr) await herdr.waitConnected(1);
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
		if (herdr) void herdr.close();
		bridge.stop(true);
		fs.rmSync(root, { recursive: true, force: true });
	});
	const ctrlTokens = new Map<string, string>();

	return {
		world,
		repo,
		placeKey: fs.realpathSync.native(repo),
		server,
		herdr,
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
			const isSession = ["AIRPORT_ROLE", "AIRPORT_SPACE", "AIRPORT_FLIGHT", "OMPCODE"].some(
				k => typeof env[k] === "string" && env[k].trim().length > 0,
			);
			if (server && isSession && !(opts.env && "AIRPORT_TOKEN_FILE" in opts.env)) {
				const space = env.AIRPORT_SPACE?.trim();
				if (env.AIRPORT_ROLE === "controller" && space) {
					let tok = ctrlTokens.get(space);
					if (!tok) {
						try {
							const admin = createClient({ baseUrl: server.url, tokenFile: server.humanTokenFile });
							const minted = await admin.http.mintToken({
								role: "controller",
								tower_id: space,
								flight_id: null,
								terminal_key: env.HC_TERMINAL_ID ?? `controller:${space}`,
							});
							tok = minted.token_file;
							ctrlTokens.set(space, tok);
						} catch {
							tok = server.humanTokenFile;
						}
					}
					env.AIRPORT_TOKEN_FILE = tok;
				} else {
					env.AIRPORT_TOKEN_FILE = server.humanTokenFile;
				}
			}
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
