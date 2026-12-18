/**
 * Server-backed `SessionStore` assembly: reads the server address and token file from `ServerConfig` and composes the
 * six per-domain modules (`towers`, `plans`, `scratchpad`, `deliveries`, `tickets`, `news`).
 */
import { createClient, readUrlFile } from "../../../client/index.ts";
import type { ServerConfig } from "../../../core/host/server-env.ts";
import { PlanError, type Plans } from "../../../core/store/plan-store.ts";
import type { SessionStore } from "../store.ts";
import { serverDeliveries } from "./deliveries.ts";
import { serverNews } from "./news.ts";
import { serverPlans } from "./plans.ts";
import { serverScratchpad } from "./scratchpad.ts";
import { serverTickets } from "./tickets.ts";
import { serverTowers } from "./towers.ts";

export function notPorted<E extends Error>(domain: string, ErrorClass: new (message: string) => E): never {
	throw new ErrorClass(`${domain} is not yet available in server mode`);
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
	const client = createClient({
		baseUrl: config.url ?? readUrlFile(config.urlFile!),
		tokenFile: config.tokenFile,
	});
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
