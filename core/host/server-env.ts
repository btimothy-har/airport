export const SERVER_URL_ENV = "AIRPORT_SERVER_URL";
export const SERVER_URL_FILE_ENV = "AIRPORT_SERVER_URL_FILE";
export const TOKEN_FILE_ENV = "AIRPORT_TOKEN_FILE";
export const ADMIN_TOKEN_FILE_ENV = "AIRPORT_ADMIN_TOKEN_FILE";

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
