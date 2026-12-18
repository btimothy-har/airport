/** Server implementation of the `news` and controller-watch domain over `client.agents`. */
import type { AirportClient, TicketUpdate } from "../../../client/index.ts";
import type { LogEntry, LogKind } from "../../../core/store/tickets/types.ts";
import type { SessionStore } from "../store.ts";
import { sessionAirportError } from "./index.ts";

type NewsDomain = Pick<
	SessionStore,
	"news" | "readConditions" | "markRead" | "forgetConditions" | "watch" | "setWatch"
>;

function newsKindOf(u: TicketUpdate): LogKind {
	if (u.state === "new") return "filed";
	if (u.state === "blocked") return "blocked";
	if (u.state === "done") return "done";
	if (u.state === "ready") return u.author.startsWith("controller:") ? "released" : "let go";
	return "filed";
}

export function serverNews(client: AirportClient): NewsDomain {
	return {
		async news(space) {
			try {
				const res = await client.agents.getControllerNews(space);
				const entries: (LogEntry & { id: number })[] = res.updates.map(u => ({
					type: "log",
					id: u.id,
					ticket: u.ticket_id,
					kind: newsKindOf(u),
					author: u.author,
					text: u.text,
					at: u.at,
				}));
				const posts = res.posts.map(p => ({
					id: p.id,
					author: p.author,
					text: p.text,
					at: p.at,
				}));
				return {
					entries,
					posts,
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
				await client.agents.markControllerRead(space, {
					cursor: input.cursor,
					post_cursor: input.post_cursor,
					conditions: input.conditions,
					cleared_conditions: [],
				});
			} catch (error) {
				sessionAirportError(error);
			}
		},

		async forgetConditions(space, cleared) {
			if (cleared.length === 0) return;
			try {
				await client.agents.markControllerRead(space, {
					cursor: 0,
					conditions: [],
					cleared_conditions: [...cleared],
				});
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
