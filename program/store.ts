import * as fs from "node:fs";
import * as path from "node:path";
import { type AirportClient, ClientError, createClient, type FlightRecord, readUrlFile, type Tower as ServerTower } from "../client/index.ts";
import type { Context } from "../core/host/run.ts";
import { openScratchpad, SCRATCHPAD_FILE } from "../core/store/scratchpad.ts";
import { AirportError, type Controller, type Flight, load, type Paths, paths, placeOf, stores, type Tower, update } from "../core/store/store.ts";
import { controllerName } from "../core/store/tickets/names.ts";
import { openTickets } from "../core/store/tickets/open.ts";
import { TICKET_FILE } from "../core/store/tickets/schema.ts";
import type { Tickets } from "../core/store/tickets/types.ts";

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

export interface ProgramStore {
	readonly mode: "local" | "server";
	serverEnvForLaunch(tokenFile: string): Record<string, string>;

	loadTower(space: string): Promise<Tower | undefined>;
	listTowers(): Promise<{ paths: Paths; tower?: Tower; error?: string }[]>;
	saveController(space: string, base: Tower, controller: Controller): Promise<Tower>;

	ensureControllerToken(space: string): Promise<string | undefined>;

	hasTicketStore(): boolean;
	hasScratchpadEntries(space: string): Promise<boolean>;
	takeUpTower(toSpace: string, fromSpace: string): Promise<void>;
	startNews(space: string): Promise<void>;

	dispose(): void;
}

function asAirportError(error: unknown): never {
	if (error instanceof ClientError) throw new AirportError(error.message, error.code);
	throw error;
}

function atomicSymlink(target: string, linkPath: string): void {
	fs.mkdirSync(path.dirname(linkPath), { recursive: true, mode: 0o700 });
	const tmp = `${linkPath}.tmp.${process.pid}.${Date.now()}`;
	fs.rmSync(tmp, { force: true });
	fs.symlinkSync(target, tmp);
	fs.renameSync(tmp, linkPath);
}

function toFlight(rec: FlightRecord): Flight {
	return {
		id: rec.id,
		title: rec.title,
		charter: rec.charter,
		repo: rec.repo.folder ? { key: rec.repo.key, label: rec.repo.label, main: rec.repo.main, folder: true } : { key: rec.repo.key, label: rec.repo.label, main: rec.repo.main },
		...(rec.effort ? { effort: rec.effort } : {}),
		terminal: rec.terminal,
		launched: rec.launched,
		copy: {
			path: rec.copy.path,
			branch: rec.copy.branch,
			base: rec.copy.base,
			...(rec.copy.custom ? { custom: rec.copy.custom } : {}),
		},
	};
}

function toTower(t: ServerTower, flights: FlightRecord[]): Tower {
	return {
		version: 2,
		space: t.id,
		label: t.label ?? t.repo_label ?? path.basename(t.place_path),
		folder: t.folder ?? t.place_path,
		spaceFolder: t.space_folder ?? t.place_path,
		...(t.repo ? { repo: t.repo.folder ? { key: t.repo.key, label: t.repo.label, main: t.repo.main, folder: true } : { key: t.repo.key, label: t.repo.label, main: t.repo.main } } : {}),
		...(t.controller ? { controller: { terminal: t.controller.terminal, tab: t.controller.tab, since: t.controller.since, launched: t.controller.launched } } : {}),
		flights: flights.map(toFlight),
	};
}

function localStore(home: string): ProgramStore {
	let ticketsHandle: Tickets | undefined;
	const tickets = (): Tickets => (ticketsHandle ??= openTickets(path.join(home, TICKET_FILE)));

	return {
		mode: "local",
		serverEnvForLaunch: () => ({}),

		async loadTower(space) {
			return load(paths(home, space));
		},

		async listTowers() {
			return stores(home);
		},

		async saveController(space, base, controller) {
			return update(paths(home, space), current => ({ ...(current ?? base), controller }));
		},

		async ensureControllerToken() {
			return undefined;
		},

		hasTicketStore() {
			return fs.existsSync(path.join(home, TICKET_FILE));
		},

		async hasScratchpadEntries(space) {
			const padFile = path.join(home, SCRATCHPAD_FILE);
			if (!fs.existsSync(padFile)) return false;
			const pad = openScratchpad(padFile);
			try {
				return pad.all(space).length > 0;
			} finally {
				pad.dispose();
			}
		},

		async takeUpTower(toSpace, fromSpace) {
			const ticketFile = path.join(home, TICKET_FILE);
			if (fs.existsSync(ticketFile)) {
				tickets().moveController(fromSpace, toSpace);
			}
			const padFile = path.join(home, SCRATCHPAD_FILE);
			if (fs.existsSync(padFile)) {
				const pad = openScratchpad(padFile);
				try {
					pad.move(fromSpace, toSpace);
				} finally {
					pad.dispose();
				}
			}
		},

		async startNews(space) {
			tickets().startNews(space);
		},

		dispose() {
			ticketsHandle?.dispose();
			ticketsHandle = undefined;
		},
	};
}

function serverStore(config: ServerConfig, home: string, env: NodeJS.ProcessEnv): ProgramStore {
	const baseUrl = config.url ?? readUrlFile(config.urlFile!);
	const clientFor = (tokenFile: string): AirportClient => createClient({ baseUrl, tokenFile });

	const adminClient = (): AirportClient => {
		if (!config.adminTokenFile) {
			throw new AirportError(`${ADMIN_TOKEN_FILE_ENV} is required for server-mode admin operations`);
		}
		return clientFor(config.adminTokenFile);
	};

	const controllerTokenLink = (space: string): string => path.join(paths(home, space).dir, "controller.token");
	const controllerTokenIdFile = (space: string): string => path.join(paths(home, space).dir, "controller.token-id");

	const ensureControllerTokenFile = async (space: string): Promise<string> => {
		const link = controllerTokenLink(space);
		if (fs.existsSync(link)) return link;
		if (config.tokenFile && !env.AIRPORT_FLIGHT && env.AIRPORT_SPACE === space) return config.tokenFile;
		try {
			const minted = await adminClient().http.mintToken({
				role: "controller",
				tower_id: space,
				flight_id: null,
				terminal_key: controllerName(space),
			});
			atomicSymlink(minted.token_file, link);
			fs.writeFileSync(controllerTokenIdFile(space), `${minted.token_id}\n`, { mode: 0o600 });
			return link;
		} catch (error) {
			asAirportError(error);
		}
	};

	const controllerClient = async (space: string): Promise<AirportClient> => {
		if (config.tokenFile && !env.AIRPORT_FLIGHT && env.AIRPORT_SPACE === space) {
			return clientFor(config.tokenFile);
		}
		return clientFor(await ensureControllerTokenFile(space));
	};

	const callerClient = async (space: string): Promise<AirportClient> => {
		if (env.AIRPORT_FLIGHT) {
			if (!config.tokenFile) throw new AirportError(`${TOKEN_FILE_ENV} is required for flight commands in server mode`);
			return clientFor(config.tokenFile);
		}
		if (config.tokenFile && env.AIRPORT_SPACE === space) return clientFor(config.tokenFile);
		if (config.adminTokenFile) return adminClient();
		if (config.tokenFile) return clientFor(config.tokenFile);
		throw new AirportError(`${TOKEN_FILE_ENV} or ${ADMIN_TOKEN_FILE_ENV} is required in server mode`);
	};

	const ensureTowerExists = async (base: Tower): Promise<void> => {
		const admin = adminClient();
		const place = placeOf(base);
		try {
			await admin.agents.createTower({
				id: base.space,
				place_key: place.key,
				place_path: place.main,
				repo_label: base.label,
				controller_terminal_key: controllerName(base.space),
			});
		} catch (error) {
			if (!(error instanceof ClientError && error.status === 409)) asAirportError(error);
		}
	};

	return {
		mode: "server",

		serverEnvForLaunch(tokenFile) {
			return {
				...(config.urlFile ? { [SERVER_URL_FILE_ENV]: config.urlFile } : { [SERVER_URL_ENV]: config.url! }),
				[TOKEN_FILE_ENV]: tokenFile,
			};
		},

		async loadTower(space) {
			const c = await callerClient(space);
			try {
				const tower = await c.agents.getTower(space);
				const flights = await c.agents.listFlights(space);
				return toTower(tower, flights);
			} catch (error) {
				if (error instanceof ClientError && error.status === 404) return undefined;
				asAirportError(error);
			}
		},

		async listTowers() {
			const c = config.adminTokenFile ? adminClient() : config.tokenFile ? clientFor(config.tokenFile) : adminClient();
			try {
				const listed = await c.agents.listTowers();
				const out: { paths: Paths; tower?: Tower; error?: string }[] = [];
				for (const t of listed) {
					const flights = await c.agents.listFlights(t.id);
					out.push({ paths: paths(home, t.id), tower: toTower(t, flights) });
				}
				return out;
			} catch (error) {
				asAirportError(error);
			}
		},

		async saveController(space, base, controller) {
			try {
				await ensureTowerExists(base);
				const admin = adminClient();
				const updated = await admin.agents.updateTower(space, {
					label: base.label,
					folder: base.folder,
					space_folder: base.spaceFolder,
					repo: base.repo ? { key: base.repo.key, label: base.repo.label, main: base.repo.main, folder: base.repo.folder ? true : undefined } : null,
					controller,
				});
				const flights = await admin.agents.listFlights(space);
				return toTower(updated, flights);
			} catch (error) {
				asAirportError(error);
			}
		},

		async ensureControllerToken(space) {
			return ensureControllerTokenFile(space);
		},

		hasTicketStore() {
			return true;
		},

		async hasScratchpadEntries(space) {
			try {
				const ctrl = await controllerClient(space);
				const res = await ctrl.scratchpad.list(space, { all: true, limit: 1 });
				return res.entries.length > 0;
			} catch (error) {
				asAirportError(error);
			}
		},

		async takeUpTower(toSpace, fromSpace) {
			try {
				const ctrl = await controllerClient(toSpace);
				await ctrl.agents.takeUpController(toSpace, fromSpace);
				await ctrl.scratchpad.takeUp(toSpace, fromSpace);
			} catch (error) {
				asAirportError(error);
			}
		},

		async startNews(space) {
			try {
				const ctrl = await controllerClient(space);
				await ctrl.agents.updateControllerState(space, { start_news: true });
			} catch (error) {
				asAirportError(error);
			}
		},

		dispose() {},
	};
}

export function openProgramStore(ctx: Pick<Context, "home" | "env">): ProgramStore {
	const config = serverConfigOf(ctx.env);
	return config ? serverStore(config, ctx.home, ctx.env) : localStore(ctx.home);
}
