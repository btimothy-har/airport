import * as fs from "node:fs";
import * as path from "node:path";
import type { Run } from "../../core/host/run.ts";
import { SERVER_HOME_ENV, SERVER_URL_FILE_ENV, serverHome } from "../../core/host/server-env.ts";
import { replace } from "./extras.ts";
import { AirportError } from "../../core/store/store.ts";

export const DEFAULT_AGENT_LABEL = "com.btimothy-har.airport.server";
export const AGENT_LABEL_ENV = "AIRPORT_SERVER_AGENT_LABEL";
export const AGENT_DIR_ENV = "AIRPORT_SERVER_AGENT_DIR";

type ServerAgentAction = "on" | "off" | "status";

/** Path of the launchd agent plist for `env` and `userHome`. */
export function agentPlistPath(env: NodeJS.ProcessEnv, userHome: string): string {
	const label = env[AGENT_LABEL_ENV]?.trim() || DEFAULT_AGENT_LABEL;
	const agentDir = path.resolve(env[AGENT_DIR_ENV]?.trim() || path.join(userHome, "Library", "LaunchAgents"));
	return path.join(agentDir, `${label}.plist`);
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

/** Manages the per-user macOS launchd agent for the laid `airport-server` binary (`on`, `off`, or `status`). */
export async function serverAgent(
	action: ServerAgentAction,
	opts: { install: string; userHome: string; env: NodeJS.ProcessEnv; run: Run; platform?: NodeJS.Platform; uid?: number },
): Promise<string> {
	if ((opts.platform ?? process.platform) !== "darwin") {
		throw new AirportError("airport server-agent: only supported on macOS");
	}
	const uid = opts.uid ?? (process.getuid as () => number)();
	const label = opts.env[AGENT_LABEL_ENV]?.trim() || DEFAULT_AGENT_LABEL;
	const agentDir = path.resolve(opts.env[AGENT_DIR_ENV]?.trim() || path.join(opts.userHome, "Library", "LaunchAgents"));
	const plistPath = path.join(agentDir, `${label}.plist`);
	const domain = `gui/${uid}`;
	const service = `${domain}/${label}`;
	const serverBin = path.join(opts.install, "bin", "airport-server");
	const urlFile = opts.env[SERVER_URL_FILE_ENV]?.trim();
	const resolvedServerHome = path.resolve(urlFile ? path.dirname(urlFile) : serverHome(opts.env));

	if (action === "on") {
		if (!fs.statSync(serverBin, { throwIfNoEntry: false })?.isFile()) {
			throw new AirportError(`airport server-agent: server binary not installed at ${serverBin}: install with SERVER=1 first`);
		}
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(resolvedServerHome, { recursive: true, mode: 0o700 });
		const plistEnv: Record<string, string> = { [SERVER_HOME_ENV]: resolvedServerHome };
		const bind = opts.env.AIRPORT_BIND?.trim();
		if (bind) plistEnv.AIRPORT_BIND = bind;
		const plist = renderAgentPlist({ label, binary: serverBin, serverHome: resolvedServerHome, env: plistEnv });
		replace(plistPath, plist);
		fs.chmodSync(plistPath, 0o644);
		// Unload any prior instance so re-running `on` reloads the updated plist cleanly.
		await opts.run(["launchctl", "bootout", service]);
		const loaded = await opts.run(["launchctl", "bootstrap", domain, plistPath]);
		if (loaded.code !== 0) {
			fs.rmSync(plistPath, { force: true });
			const detail = (loaded.stderr || loaded.stdout).trim() || `exit ${loaded.code}`;
			throw new AirportError(`airport server-agent: launchctl bootstrap failed: ${detail}`);
		}
		return `Server agent on: ${label} (${plistPath}).`;
	}

	if (action === "off") {
		await opts.run(["launchctl", "bootout", service]);
		fs.rmSync(plistPath, { force: true });
		return `Server agent off: ${label}.`;
	}

	const plistState = fs.existsSync(plistPath) ? `installed (${plistPath})` : `absent (${plistPath})`;
	const printed = await opts.run(["launchctl", "print", service]);
	const agentState = printed.code === 0 ? "loaded" : "not loaded";
	let serverState: string;
	if (fs.statSync(serverBin, { throwIfNoEntry: false })?.isFile()) {
		const statusRes = await opts.run([serverBin, "status"], { env: { [SERVER_HOME_ENV]: resolvedServerHome } });
		if (statusRes.code === 0) {
			serverState = `up (${statusRes.stdout.trim()})`;
		} else {
			serverState = `down (${(statusRes.stderr || statusRes.stdout).trim() || "not running"})`;
		}
	} else {
		serverState = `not installed (${serverBin})`;
	}
	return [`label: ${label}`, `plist: ${plistState}`, `agent: ${agentState}`, `server: ${serverState}`].join("\n");
}
