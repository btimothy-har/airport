import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient, type FetchLike, type MintTokenRequest } from "../client/index.ts";

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];

/** Kills every spawned test server and removes temp homes; each test file registers `afterEach(cleanupTestServers)`. */
export async function cleanupTestServers(): Promise<void> {
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// already exited
		}
	}
	while (temps.length) {
		fs.rmSync(temps.pop()!, { recursive: true, force: true });
	}
}

export function mkHome(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-test-srv-"));
	temps.push(dir);
	return dir;
}

export interface RunningServer {
	home: string;
	url: string;
	urlFile: string;
	humanToken: string;
	humanTokenFile: string;
	proc: Bun.Subprocess;
	stop(signal?: NodeJS.Signals): Promise<void>;
}

const HOST_ENV_ALLOWLIST = [
	"PATH",
	"TERM",
	"LANG",
	"LC_ALL",
	"TZ",
	"SHELL",
	"USER",
	"LOGNAME",
	"TMPDIR",
	"NO_COLOR",
	"RUST_LOG",
	"RUST_BACKTRACE",
] as const;

/** Builds a closed child environment keeping only safe host tool variables (never AIRPORT_*, HERDR_*, HC_*, OMP*, PI_*, XDG_*, or HOME). */
export function cleanHostEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of HOST_ENV_ALLOWLIST) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	for (const [k, v] of Object.entries(extra)) {
		if (v === undefined) delete env[k];
		else env[k] = v;
	}
	return env;
}

/** Builds a closed environment for spawning `airport-server` in tests, pinning HOME, XDG, PI, and AIRPORT_HOME under `home`. */
export function testServerEnv(
	home: string,
	extraEnv: Record<string, string | undefined> = {},
): Record<string, string> {
	return cleanHostEnv({
		HOME: home,
		XDG_CONFIG_HOME: path.join(home, ".config"),
		XDG_STATE_HOME: path.join(home, ".local", "state"),
		XDG_DATA_HOME: path.join(home, ".local", "share"),
		XDG_CACHE_HOME: path.join(home, ".cache"),
		XDG_RUNTIME_DIR: path.join(home, ".run"),
		AIRPORT_HOME: path.join(home, ".local", "state", "airport"),
		AIRPORT_SERVER_HOME: home,
		AIRPORT_INSTALL_DIR: path.resolve(import.meta.dir, ".."),
		AIRPORT_ADMIN_TOKEN_FILE: path.join(home, "human-token"),
		AIRPORT_BIND: "127.0.0.1:0",
		PI_CODING_AGENT_DIR: path.join(home, ".omp", "agent"),
		PI_CONFIG_DIR: path.join(home, ".omp", "config"),
		...extraEnv,
	});
}

export async function startServer(home: string, extraEnv: Record<string, string> = {}): Promise<RunningServer> {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
	const env = testServerEnv(home, extraEnv);
	const humanTokenFile = env.AIRPORT_ADMIN_TOKEN_FILE ?? path.join(home, "human-token");
	const proc = Bun.spawn([BIN, "serve"], {
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	procs.push(proc);
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (url) {
				try {
					if ((await fetch(`${url}/api/v1/health`)).ok) {
						const humanToken = fs.readFileSync(humanTokenFile, "utf8").trim();
						return {
							home,
							url,
							urlFile,
							humanToken,
							humanTokenFile,
							proc,
							async stop(signal: NodeJS.Signals = "SIGTERM") {
								try {
									proc.kill(signal);
									await proc.exited;
								} catch {
									// ignore
								}
							},
						};
					}
				} catch {
					// retry until deadline
				}
			}
		}
		if (proc.exitCode !== null) break;
		// Subprocess startup wait until server.url and /api/v1/health respond.
		await Bun.sleep(20);
	}
	if (proc.exitCode === null) {
		try {
			proc.kill("SIGKILL");
			await proc.exited;
		} catch {
			// already exited
		}
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

export async function mintTokenFile(server: RunningServer, req: MintTokenRequest): Promise<{ tokenFile: string; token: string; tokenId: string }> {
	const client = createClient({ baseUrl: server.url, token: server.humanToken });
	const minted = await client.http.mintToken(req);
	const token = fs.readFileSync(minted.token_file, "utf8").trim();
	return { tokenFile: minted.token_file, token, tokenId: minted.token_id };
}

export interface RecordedCall {
	method: string;
	url: string;
	authorization: string | null;
	body: unknown;
}

/** Wraps `fetch` so tests can verify exact method, URL, query, auth header, and JSON body even when the server returns an error. */
export function recordFetch(): { calls: RecordedCall[]; fetch: FetchLike } {
	const calls: RecordedCall[] = [];
	const wrapped: FetchLike = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const headers = new Headers(init?.headers);
		const rawBody = typeof init?.body === "string" ? init.body : undefined;
		calls.push({
			method: init?.method ?? "GET",
			url,
			authorization: headers.get("authorization"),
			body: rawBody ? JSON.parse(rawBody) : undefined,
		});
		return globalThis.fetch(input, init);
	};
	return { calls, fetch: wrapped };
}

/** Marks a tower as ended by an earlier build in a test store (no runtime route can end a tower). */
export function markLegacyEndedTower(home: string, towerId: string, endedAt = 1): void {
	const db = new Database(path.join(home, "airport.db"));
	try {
		db.run("PRAGMA busy_timeout = 5000");
		db.run("UPDATE tower_state SET ended_at = ?, workspace_id = NULL WHERE tower_id = ?", [endedAt, towerId]);
	} finally {
		db.close(true);
	}
}
