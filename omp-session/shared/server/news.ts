/** Server implementation of the `news` domain (stubbed until Part 5). */
import type { AirportClient } from "../../../client/index.ts";
import { TicketError } from "../../../core/store/tickets/types.ts";
import type { SessionStore } from "../store.ts";
import { notPorted } from "./index.ts";

export type NewsDomain = Pick<
	SessionStore,
	"news" | "readConditions" | "markRead" | "forgetConditions" | "watch" | "setWatch"
>;

export function serverNews(_client: AirportClient): NewsDomain {
	return {
		async news() {
			notPorted("news", TicketError);
		},
		async readConditions() {
			notPorted("news", TicketError);
		},
		async markRead() {
			notPorted("news", TicketError);
		},
		async forgetConditions() {
			notPorted("news", TicketError);
		},
		async watch() {
			notPorted("news", TicketError);
		},
		async setWatch() {
			notPorted("news", TicketError);
		},
	};
}
