import * as fs from "node:fs";
import * as path from "node:path";
import { createClient, type FetchLike } from "../../client/index.ts";
import { shortCommit } from "../../core/host/build.ts";
import type { Run } from "../../core/host/run.ts";
import { SERVER_HOME_ENV, SERVER_URL_FILE_ENV, serverHome } from "../../core/host/server-env.ts";
import { replace } from "./extras.ts";
import { AirportError } from "../../core/store/store.ts";

export const DEFAULT_AGENT_LABEL = "com.btimothy-har.airport.server";
export const AGENT_LABEL_ENV = "AIRPORT_SERVER_AGENT_LABEL";
export const AGENT_DIR_ENV = "AIRPORT_SERVER_AGENT_DIR";
export const AGENT_LAUNCHCTL_ENV = "AIRPORT_SERVER_AGENT_LAUNCHCTL";
export const SERVER_MANAGED_ENV = "AIRPORT_SERVER_MANAGED";
export const SERVER_RESTART_INTERVAL_ENV = "AIRPORT_RESTART_INTERVAL_SECS";

const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BOOTOUT_WAIT_ATTEMPTS = 20;
const BOOTOUT_WAIT_MS = 100;
const HEALTH_PROBE_MS = 2_000;

type ServerAgentAction = "on" | "off" | "restart" | "status";

function resolveAgentConfig(env: NodeJS.ProcessEnv, userHome: string): { label: string; agentDir: string; plistPath: string; launchctl: string } {
	const rawLabel = env[AGENT_LABEL_ENV]?.trim();
	const rawDir = env[AGENT_DIR_ENV]?.trim();
	const rawLaunchctl = env[AGENT_LAUNCHCTL_ENV]?.trim();
	const overrideCount = [rawLabel, rawDir, rawLaunchctl].filter(Boolean).length;
	if (overrideCount > 0 && overrideCount < 3) {
		throw new AirportError(`airport server-agent: ${AGENT_LABEL_ENV}, ${AGENT_DIR_ENV}, and ${AGENT_LAUNCHCTL_ENV} must all be set together`);
	}
	const label = rawLabel || DEFAULT_AGENT_LABEL;
	if (!LABEL_PATTERN.test(label)) {
		throw new AirportError(`airport server-agent: invalid label ${label}: use letters, digits, dots, underscores or hyphens starting with a letter or digit`);
	}
	const agentDir = path.resolve(rawDir || path.join(userHome, "Library", "LaunchAgents"));
	return { label, agentDir, plistPath: path.join(agentDir, `${label}.plist`), launchctl: rawLaunchctl || "launchctl" };
}

/** Path of the launchd agent plist for `env` and `userHome`. */
export function agentPlistPath(env: NodeJS.ProcessEnv, userHome: string): string {
	return resolveAgentConfig(env, userHome).plistPath;
}

const escapeXml = (value: string): string =>
	value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");

/** Renders a macOS launchd plist that runs `<binary> serve` with `env`, started at login and kept alive. */
function renderAgentPlist(opts: { label: string; binary: string; serverHome: string; env: Record<string, string> }): string {
	const logPath = path.join(opts.serverHome, "server.log");
	const envEntries = Object.entries(opts.env)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([key, value]) => `\t\t<key>${escapeXml(key)}</key>\n\t\t<string>${escapeXml(value)}</string>`)
		.join("\n");
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		"<dict>",
		"\t<key>Label</key>",
		`\t<string>${escapeXml(opts.label)}</string>`,
		"\t<key>ProgramArguments</key>",
		"\t<array>",
		`\t\t<string>${escapeXml(opts.binary)}</string>`,
		"\t\t<string>serve</string>",
		"\t</array>",
		"\t<key>EnvironmentVariables</key>",
		"\t<dict>",
		envEntries,
		"\t</dict>",
		"\t<key>RunAtLoad</key>",
		"\t<true/>",
		"\t<key>KeepAlive</key>",
		"\t<true/>",
		"\t<key>StandardOutPath</key>",
		`\t<string>${escapeXml(logPath)}</string>`,
		"\t<key>StandardErrorPath</key>",
		`\t<string>${escapeXml(logPath)}</string>`,
		"</dict>",
		"</plist>",
		"",
	].join("\n");
}

/** Manages the per-user macOS launchd agent for the laid `airport-server` binary (`on`, `off`, `restart`, or `status`). */
export async function serverAgent(
	action: ServerAgentAction,
	opts: { install: string; userHome: string; env: NodeJS.ProcessEnv; run: Run; fetch?: FetchLike; sleep?: (ms: number) => Promise<void>; platform?: NodeJS.Platform; uid?: number },
): Promise<string> {
	if ((opts.platform ?? process.platform) !== "darwin") {
		throw new AirportError("airport server-agent: only supported on macOS");
	}
	const uid = opts.uid ?? (process.getuid as () => number)();
	const { label, agentDir, plistPath, launchctl } = resolveAgentConfig(opts.env, opts.userHome);
	const domain = `gui/${uid}`;
	const service = `${domain}/${label}`;
	const serverBin = path.join(opts.install, "bin", "airport-server");
	const urlFile = opts.env[SERVER_URL_FILE_ENV]?.trim();
	const resolvedServerHome = path.resolve(urlFile ? path.dirname(urlFile) : serverHome(opts.env));

	if (action === "on") {
		const restartInterval = opts.env[SERVER_RESTART_INTERVAL_ENV]?.trim();
		if (restartInterval && (!/^\d+$/.test(restartInterval) || BigInt(restartInterval) > 18446744073709551615n)) {
			throw new AirportError(`airport server-agent: invalid ${SERVER_RESTART_INTERVAL_ENV} ${restartInterval}: use a non-negative integer number of seconds`);
		}
		if (!fs.statSync(serverBin, { throwIfNoEntry: false })?.isFile()) {
			throw new AirportError(`airport server-agent: server binary not installed at ${serverBin}: install with SERVER=1 first`);
		}
		const loadedBefore = (await opts.run([launchctl, "print", service])).code === 0;
		if (!loadedBefore) {
			const existing = await opts.run([serverBin, "status"], { env: { [SERVER_HOME_ENV]: resolvedServerHome } });
			if (existing.code === 0) {
				throw new AirportError(`airport server-agent: a server is already running for ${resolvedServerHome} (${existing.stdout.trim()}) outside launchd: stop it first`);
			}
		}
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(resolvedServerHome, { recursive: true, mode: 0o700 });
		const plistEnv: Record<string, string> = { [SERVER_HOME_ENV]: resolvedServerHome, [SERVER_MANAGED_ENV]: "1" };
		const bind = opts.env.AIRPORT_BIND?.trim();
		if (bind) plistEnv.AIRPORT_BIND = bind;
		if (restartInterval) plistEnv[SERVER_RESTART_INTERVAL_ENV] = restartInterval;
		const plist = renderAgentPlist({ label, binary: serverBin, serverHome: resolvedServerHome, env: plistEnv });
		replace(plistPath, plist);
		fs.chmodSync(plistPath, 0o644);
		if (loadedBefore) {
			const bootout = await opts.run([launchctl, "bootout", service]);
			const sleep = opts.sleep ?? Bun.sleep;
			let gone = false;
			for (let attempt = 0; attempt < BOOTOUT_WAIT_ATTEMPTS; attempt++) {
				if ((await opts.run([launchctl, "print", service])).code !== 0) {
					gone = true;
					break;
				}
				await sleep(BOOTOUT_WAIT_MS);
			}
			if (!gone) {
				const detail = bootout.code !== 0 ? ` (${(bootout.stderr || bootout.stdout).trim() || `exit ${bootout.code}`})` : "";
				throw new AirportError(`airport server-agent: ${label} did not unload after bootout${detail} (it is still loaded); plist kept at ${plistPath}: run \`airport server-agent off\`, then \`on\``);
			}
		}
		const loaded = await opts.run([launchctl, "bootstrap", domain, plistPath]);
		if (loaded.code !== 0) {
			const detail = (loaded.stderr || loaded.stdout).trim() || `exit ${loaded.code}`;
			throw new AirportError(`airport server-agent: launchctl bootstrap failed (${detail}); plist kept at ${plistPath} and the agent is off`);
		}
		return `Server agent on: ${label} (${plistPath}).`;
	}

	if (action === "off") {
		const out = await opts.run([launchctl, "bootout", service]);
		if (out.code !== 0 && out.code !== 3 && out.code !== 113) {
			const detail = (out.stderr || out.stdout).trim();
			throw new AirportError(`airport server-agent: launchctl bootout failed: ${detail || `exit ${out.code}`}`);
		}
		fs.rmSync(plistPath, { force: true });
		return `Server agent off: ${label}.`;
	}

	if (action === "restart") {
		const printed = await opts.run([launchctl, "print", service]);
		if (printed.code === 3 || printed.code === 113) {
			throw new AirportError(`airport server-agent: ${label} is not loaded: run \`airport server-agent on\` to start it`);
		}
		if (printed.code !== 0) {
			const detail = (printed.stderr || printed.stdout).trim();
			throw new AirportError(`airport server-agent: launchctl print failed: ${detail || `exit ${printed.code}`}`);
		}
		const out = await opts.run([launchctl, "kickstart", "-k", service]);
		if (out.code !== 0) {
			const detail = (out.stderr || out.stdout).trim();
			throw new AirportError(`airport server-agent: launchctl kickstart failed: ${detail || `exit ${out.code}`}`);
		}
		return `Server agent restarted: ${label}.`;
	}

	const plistState = fs.existsSync(plistPath) ? `installed (${plistPath})` : `absent (${plistPath})`;
	const printed = await opts.run([launchctl, "print", service]);
	const agentState = printed.code === 0 ? "loaded" : "not loaded";
	let serverState: string;
	if (fs.statSync(serverBin, { throwIfNoEntry: false })?.isFile()) {
		const statusRes = await opts.run([serverBin, "status"], { env: { [SERVER_HOME_ENV]: resolvedServerHome } });
		if (statusRes.code === 0) {
			const url = statusRes.stdout.trim();
			const baseFetch = opts.fetch ?? globalThis.fetch;
			const probeFetch: FetchLike = (input, init) => baseFetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(HEALTH_PROBE_MS) });
			let commit = "";
			try {
				const health = await createClient({ baseUrl: url, fetch: probeFetch }).http.health();
				commit = health.commit.trim();
			} catch {
				// Health probe is best-effort: keep `up (<url>)` on any error.
			}
			serverState = commit ? `up (${url}, build ${shortCommit(commit)})` : `up (${url})`;
		} else {
			serverState = `down (${(statusRes.stderr || statusRes.stdout).trim() || "not running"})`;
		}
	} else {
		serverState = `not installed (${serverBin})`;
	}
	return [`label: ${label}`, `plist: ${plistState}`, `agent: ${agentState}`, `server: ${serverState}`].join("\n");
}
