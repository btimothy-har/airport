import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient, type FetchLike, type MintTokenRequest } from "../index.ts";

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../server/target/debug/airport");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];

/** Kills every spawned test server and deletes temp homes; each test file registers `afterEach(cleanupTestServers)`. */
export async function cleanupTestServers(): Promise<void> {
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Process may already have exited before cleanup.
		}
	}
	while (temps.length) {
		fs.rmSync(temps.pop()!, { recursive: true, force: true });
	}
}
export function mkHome(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-client-"));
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

export async function startServer(home: string, extraEnv: Record<string, string> = {}): Promise<RunningServer> {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
	const proc = Bun.spawn([BIN, "serve"], {
		env: { ...process.env, AIRPORT_SERVER_HOME: home, AIRPORT_BIND: "127.0.0.1:0", ...extraEnv },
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
						const humanTokenFile = path.join(home, "human-token");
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
									// Process may already have exited.
								}
							},
						};
					}
				} catch {
					// Socket not ready yet; keep polling until deadline.
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20);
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

/** Wraps `fetch` so tests can verify exact method, URL, query, auth header, and JSON body even when the server answers 501. */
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
