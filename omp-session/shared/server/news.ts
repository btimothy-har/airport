/** Server implementation of the `news` and controller-watch domain over `client.agents`. */
import type { AirportClient } from "../../../client/index.ts";
import { toNewsEntry } from "../../../core/store/server-map.ts";
import { controllerName, sessionPrefix } from "../../../core/store/tickets/names.ts";
import type { SessionStore } from "../store.ts";
import { sessionAirportError } from "./index.ts";

type NewsDomain = Pick<
	SessionStore,
	"news" | "readConditions" | "markRead" | "forgetConditions" | "watch" | "setWatch"
>;

export function serverNews(client: AirportClient): NewsDomain {
	return {
		async news(space) {
			try {
				const res = await client.agents.getControllerNews(space);
				const prefix = sessionPrefix(space);
				const controller = controllerName(space);
				// Match local news: foreign towers in the same place only surface `new` (filed),
				// never done/blocked/ready worded as this tower's own flights.
				const entries = res.updates
					.filter(u => u.state === "new" || u.author.startsWith(prefix) || u.author === controller)
					.map(toNewsEntry);
				return {
					entries,
					posts: res.posts,
					cursor: res.cursor,
					post_cursor: res.post_cursor,
					conditions: res.conditions,
				};
			} catch (error) {
				sessionAirportError(error);
			}
		},

		async readConditions(space) {
			try {
				return (await client.agents.getControllerState(space)).conditions;
			} catch (error) {
				sessionAirportError(error);
			}
		},

		async markRead(space, input) {
			try {
				await client.agents.markControllerRead(space, input);
			} catch (error) {
				sessionAirportError(error);
			}
		},

		async forgetConditions(space, cleared) {
			try {
				await client.agents.markControllerRead(space, { cursor: 0, cleared_conditions: cleared });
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
