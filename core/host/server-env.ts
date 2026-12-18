import * as os from "node:os";
import * as path from "node:path";

export const SERVER_URL_ENV = "AIRPORT_SERVER_URL";
export const SERVER_URL_FILE_ENV = "AIRPORT_SERVER_URL_FILE";
export const TOKEN_FILE_ENV = "AIRPORT_TOKEN_FILE";
export const ADMIN_TOKEN_FILE_ENV = "AIRPORT_ADMIN_TOKEN_FILE";
export const SERVER_HOME_ENV = "AIRPORT_SERVER_HOME";

export interface ServerConfig {
	url?: string;
	urlFile?: string;
	tokenFile?: string;
	adminTokenFile?: string;
}

/** Reads explicit server-mode environment variables; returns undefined when server mode is not configured. Never reads AIRPORT_HOME. */
export function serverConfigOf(env: NodeJS.ProcessEnv): ServerConfig | undefined {
	const url = env[SERVER_URL_ENV]?.trim() || undefined;
	const urlFile = env[SERVER_URL_FILE_ENV]?.trim() || undefined;
	if (!url && !urlFile) return undefined;
	return {
		url,
		urlFile,
		tokenFile: env[TOKEN_FILE_ENV]?.trim() || undefined,
		adminTokenFile: env[ADMIN_TOKEN_FILE_ENV]?.trim() || undefined,
	};
}

/** The server's default home folder under `HOME` (ignoring `AIRPORT_SERVER_HOME` and `XDG_STATE_HOME`). */
export function defaultServerHome(env: NodeJS.ProcessEnv = process.env): string {
	return path.join(env.HOME || os.homedir(), ".local", "state", "airport-server");
}

/** Resolves the server home the same way `airport-server` does: `AIRPORT_SERVER_HOME`, else `$XDG_STATE_HOME/airport-server`, else `$HOME/.local/state/airport-server`. */
export function serverHome(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env[SERVER_HOME_ENV]?.trim();
	if (explicit) return explicit;
	const xdg = env.XDG_STATE_HOME?.trim();
	if (xdg) return path.join(xdg, "airport-server");
	return defaultServerHome(env);
}
