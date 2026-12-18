/**
 * Server-backed `SessionStore` assembly: reads the server address and token file from `ServerConfig` and composes the
 * six per-domain modules (`towers`, `plans`, `scratchpad`, `deliveries`, `tickets`, `news`).
 */
import { type AirportClient, ClientError, createClient, readUrlFile } from "../../../client/index.ts";
import type { ServerConfig } from "../../../core/host/server-env.ts";
import { DeliveryError } from "../../../core/store/deliveries.ts";
import { PlanError, type Plans } from "../../../core/store/plan-store.ts";
import { ScratchpadError } from "../../../core/store/scratchpad.ts";
import { asAirportError } from "../../../core/store/server-map.ts";
import { TicketError } from "../../../core/store/tickets/types.ts";
import type { SessionStore } from "../store.ts";
import { serverDeliveries } from "./deliveries.ts";
import { serverNews } from "./news.ts";
import { serverPlans } from "./plans.ts";
import { serverScratchpad } from "./scratchpad.ts";
import { serverTickets } from "./tickets.ts";
import { serverTowers } from "./towers.ts";

export { asAirportError };

export function notPorted<E extends Error>(domain: string, ErrorClass: new (message: string) => E): never {
	throw new ErrorClass(`${domain} is not yet available in server mode`);
}

export function asTicketError(error: unknown): never {
	if (error instanceof ClientError) throw new TicketError(error.message);
	throw error;
}

export function asScratchpadError(error: unknown): never {
	if (error instanceof ClientError) throw new ScratchpadError(error.message);
	throw error;
}

export function asPlanError(error: unknown): never {
	if (error instanceof ClientError) throw new PlanError(error.message);
	throw error;
}

export function asDeliveryError(error: unknown): never {
	if (error instanceof ClientError) throw new DeliveryError(error.message);
	throw error;
}

function createSessionClient(config: ServerConfig): AirportClient {
	const baseUrl = config.url ?? (config.urlFile ? readUrlFile(config.urlFile) : () => {
		throw new ClientError("server URL is not configured", 0, "url_unavailable");
	});
	return createClient({
		baseUrl,
		tokenFile: config.tokenFile,
		fetch: config.tokenFile
			? undefined
			: async () => {
					throw new ClientError("AIRPORT_TOKEN_FILE is not set", 0, "token_unavailable");
				},
	});
}

const unportedPlans: Plans = {
	current() {
		notPorted("plans", PlanError);
	},
	file() {
		notPorted("plans", PlanError);
	},
	act() {
		notPorted("plans", PlanError);
	},
};

export function serverSessionStore(config: ServerConfig): SessionStore {
	const client = createSessionClient(config);
	return {
		mode: "server",
		...serverTowers(client),
		...serverPlans(client),
		...serverScratchpad(client),
		...serverDeliveries(client),
		...serverTickets(client),
		...serverNews(client),
		syncPlans() {
			return unportedPlans;
		},
		dispose() {},
	};
}
