/**
 * Shared helpers for live pinned-omp tests against a real scratch Rust server.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { partsOf, type ProviderRequest } from "./provider.ts";
import { cleanHostEnv } from "./server.ts";

export const REPO_ROOT = path.join(import.meta.dir, "..");
export const EXTENSION_FLAG = `--extension=${path.join(REPO_ROOT, "omp-session", "shared", "extension.ts")}`;

export function ompBinary(): string {
	const omp = Bun.which("omp");
	if (!omp) throw new Error("`omp` not found on PATH");
	return omp;
}

/** Removes ANSI CSI and OSC escape sequences so terminal output can be matched as plain text. */
export const stripAnsi = (raw: string): string =>
	raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");

/** Polls `holds` until true or 30 s elapses (real PTY/SSE startup requires wall-clock polling). */
export async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
	for (const end = Date.now() + 30_000; !(await holds()); await Bun.sleep(100)) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
	}
}

/** Extracts all plain-text blocks from user messages of a provider request. */
export const userTexts = (request: ProviderRequest): string[] =>
	request.messages
		.filter(m => m.role === "user")
		.flatMap(m => (typeof m.content === "string" ? [m.content] : partsOf(m).flatMap(p => (p.type === "text" && p.text ? [p.text] : []))));

export const toolTurns = (requests: ProviderRequest[]): ProviderRequest[] =>
	requests.filter(r => r.tools?.length && !userTexts(r).some(t => t.includes("<composer-prediction>")));

/** Builds an isolated scratch agent/XDG environment so host omp settings and plugins never leak into native runs. */
export function isolatedOmpEnv(root: string, roleTag: string, providerUrl: string): Record<string, string | undefined> {
	const base = path.join(root, `omp-${roleTag}`);
	const [homeDir, agentDir, cfgDir, xdgCfg, xdgData, xdgState, xdgCache] = [
		"home",
		"agent",
		"cfg",
		"xdg-cfg",
		"xdg-data",
		"xdg-state",
		"xdg-cache",
	].map(name => path.join(base, name));
	for (const folder of [homeDir, agentDir, cfgDir, xdgCfg, xdgData, xdgState, xdgCache]) fs.mkdirSync(folder, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "config.yml"), "setupVersion: 2\nstartup:\n  setupWizard: false\n");
	return cleanHostEnv({
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		HOME: homeDir,
		PI_CODING_AGENT_DIR: agentDir,
		PI_CONFIG_DIR: cfgDir,
		XDG_CONFIG_HOME: xdgCfg,
		XDG_DATA_HOME: xdgData,
		XDG_STATE_HOME: xdgState,
		XDG_CACHE_HOME: xdgCache,
		ANTHROPIC_BASE_URL: providerUrl,
		ANTHROPIC_API_KEY: "placeholder-no-requests-are-sent",
	});
}

export function mkScratchDir(prefix: string, registry: string[]): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	registry.push(dir);
	return dir;
}

/** Spawns a real interactive omp in a PTY and waits for its first terminal title draw. */
export async function spawnInteractiveOmp(
	cwd: string,
	env: Record<string, string | undefined>,
	openProcs: Bun.Subprocess[],
) {
	let output = "";
	const decoder = new TextDecoder();
	const proc = Bun.spawn([ompBinary(), "--no-session", "--no-title", EXTENSION_FLAG], {
		cwd,
		env,
		terminal: { cols: 160, rows: 40, data: (_terminal, chunk) => void (output += decoder.decode(chunk, { stream: true })) },
	});
	openProcs.push(proc);
	await until("omp's first terminal title", () => output.includes("\x1b]0;π"));
	return {
		screen: () => stripAnsi(output),
		stop: async () => {
			proc.kill();
			await proc.exited;
		},
	};
}
