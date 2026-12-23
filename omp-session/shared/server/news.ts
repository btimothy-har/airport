/** Server implementation of the `inbox` and controller-watch domain over `client.agents`. */
import type { AirportClient } from "../../../client/index.ts";
import { toNewsEntry } from "../../../core/store/server-map.ts";
import type { SessionStore } from "../store.ts";
import { sessionAirportError } from "./index.ts";

type NewsDomain = Pick<SessionStore, "inbox" | "markInboxRead" | "watch" | "setWatch">;

export function serverNews(client: AirportClient): NewsDomain {
	return {
		async inbox(space, opts) {
			try {
				const res = await client.agents.getControllerInbox(space, opts);
				return {
					counts: res.counts,
					entries: res.updates.map(toNewsEntry),
					messages: res.messages,
					conditions: res.conditions,
					cursor: res.cursor,
					message_cursor: res.message_cursor,
					status: res.status ?? undefined,
				};
			} catch (error) {
				sessionAirportError(error);
			}
		},

		async markInboxRead(space, input) {
			try {
				return await client.agents.markInboxRead(space, input);
			} catch (error) {
				sessionAirportError(error);
			}
		},

		async watch(space) {
			try {
				return (await client.agents.getControllerState(space)).watch_seconds;
			} catch (error) {
				sessionAirportError(error);
			}
		},

		async setWatch(space, seconds) {
			try {
				await client.agents.updateControllerState(space, { watch_seconds: seconds });
			} catch (error) {
				sessionAirportError(error);
			}
		},
	};
}
