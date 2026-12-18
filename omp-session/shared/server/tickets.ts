/** Server implementation of the `tickets` domain over `client.tickets`. */
import { type AirportClient, ClientError } from "../../../client/index.ts";
import { scrub } from "../../../core/format/text.ts";
import { toListedTicket, toTicket, toTicketView } from "../../../core/store/server-map.ts";
import { type LabelInUse, TicketError } from "../../../core/store/tickets/types.ts";
import type { SessionStore } from "../store.ts";
import { fixedServerErrorMessage } from "./index.ts";
type TicketsDomain = Pick<
	SessionStore,
	| "listTickets"
	| "getTicket"
	| "fileTicket"
	| "claimTicket"
	| "blockTicket"
	| "noteTicket"
	| "doneTickets"
	| "releaseTicket"
	| "readyTickets"
	| "underTickets"
	| "afterTicket"
	| "labelTicket"
	| "colourLabel"
	| "closeTicket"
	| "labelsInUse"
	| "placesFiledBy"
>;

/** Rule refusals from a ticket route (400, 403, 409) carry the server's own scrubbed reason; transport, token, 404, and 5xx errors stay fixed words. */
function ticketErrorMessage(error: ClientError): string {
	if ((error.status === 400 || error.status === 403 || error.status === 409) && error.message.trim() !== "") {
		return scrub(error.message.trim());
	}
	return fixedServerErrorMessage(error);
}

function sessionTicketError(error: unknown): never {
	if (error instanceof ClientError) throw new TicketError(ticketErrorMessage(error));
	throw error;
}
/** Runs one server call per ticket in order; when a later ticket fails, names which earlier ones succeeded. */
async function runBatch<T>(ids: readonly number[], act: (id: number, index: number) => Promise<T>): Promise<T[]> {
	const results: T[] = [];
	for (let i = 0; i < ids.length; i++) {
		const id = ids[i];
		try {
			results.push(await act(id, i));
		} catch (error) {
			if (error instanceof ClientError && i > 0) {
				throw new TicketError(`${ticketErrorMessage(error)} (succeeded: ${ids.slice(0, i).map(n => `#${n}`).join(", ")}; failed at #${id})`);
			}
			sessionTicketError(error);
		}
	}
	return results;
}

export function serverTickets(client: AirportClient): TicketsDomain {
	return {
		async listTickets(_space, repos, states) {
			if (repos.length === 0) return [];
			try {
				const listed = await client.tickets.list({
					place: repos,
					...(states ? { state: [...states] } : {}),
				});
				return listed.map(toListedTicket);
			} catch (error) {
				sessionTicketError(error);
			}
		},

		async getTicket(_space, id) {
			try {
				return toTicketView(await client.tickets.get(id));
			} catch (error) {
				sessionTicketError(error);
			}
		},

		async fileTicket(_space, input) {
			try {
				const created = await client.tickets.create({
					place_key: input.repo,
					place_label: input.repoLabel,
					title: input.title,
					body: input.body,
					...(input.parent !== undefined ? { parent: input.parent } : {}),
					...(input.after?.length ? { waits_for: input.after } : {}),
					...(input.labels?.length ? { labels: input.labels } : {}),
				});
				return toTicket(created);
			} catch (error) {
				sessionTicketError(error);
			}
		},

		async claimTicket(_space, id, _by, _now, text) {
			try {
				const res = await client.tickets.postUpdate(id, {
					state: "claimed",
					text: text?.trim() ? text : "claimed",
				});
				return toTicket(res.ticket);
			} catch (error) {
				sessionTicketError(error);
			}
		},

		async blockTicket(_space, id, _by, text, branch) {
			try {
				const res = await client.tickets.postUpdate(id, {
					state: "blocked",
					text,
					...(branch !== undefined ? { branch } : {}),
				});
				return toTicket(res.ticket);
			} catch (error) {
				sessionTicketError(error);
			}
		},

		async noteTicket(_space, id, by, text, _now, branch, explicitBranch) {
			try {
				const current = await client.tickets.get(id);
				let lastClaimIdx = -1;
				let prevState: string | undefined;
				let holder: string | undefined;
				for (let i = 0; i < current.updates.length; i++) {
					const u = current.updates[i];
					const admin = u.author === "human" || u.author.startsWith("controller:");
					if (u.state === "claimed" && (prevState !== "claimed" || (!admin && holder !== u.author))) {
						lastClaimIdx = i;
						holder = u.author;
					}
					prevState = u.state;
				}
				const firstNoteAfterClaim =
					lastClaimIdx >= 0 &&
					current.updates[lastClaimIdx].author === by &&
					!current.updates.slice(lastClaimIdx + 1).some(u => u.author === by);
				const sendBranch = explicitBranch || firstNoteAfterClaim || !current.ticket.branch ? branch : undefined;
				const res = await client.tickets.postUpdate(id, {
					state: current.ticket.state,
					text,
					...(sendBranch !== undefined ? { branch: sendBranch } : {}),
				});
				return {
					type: "note",
					id: res.update.id,
					ticket: res.update.ticket_id,
					author: res.update.author,
					body: res.update.text,
					at: res.update.at,
				};
			} catch (error) {
				sessionTicketError(error);
			}
		},

		async doneTickets(_space, ids, _by, text, opts) {
			const unique = [...new Set(ids)];
			return runBatch(unique, async id => {
				const res = await client.tickets.postUpdate(id, {
					state: "done",
					text,
					...(opts.branch !== undefined ? { branch: opts.branch } : {}),
					...(opts.pull !== undefined ? { pull: opts.pull } : {}),
				});
				return toTicket(res.ticket);
			});
		},

		async releaseTicket(_space, id, _by, text, branch, _now, explicitBranch) {
			try {
				let sendBranch = branch;
				if (!explicitBranch && branch !== undefined) {
					const current = await client.tickets.get(id);
					if (current.ticket.branch) sendBranch = undefined;
				}
				const res = await client.tickets.postUpdate(id, {
					state: "ready",
					text,
					...(sendBranch !== undefined ? { branch: sendBranch } : {}),
				});
				return toTicket(res.ticket);
			} catch (error) {
				sessionTicketError(error);
			}
		},

		async readyTickets(_space, _repo, ids, _by, _now, text) {
			const unique = [...new Set(ids)];
			const body = text?.trim() ? text : "ready";
			return runBatch(unique, async (id, idx) => {
				const res = await client.tickets.postUpdate(id, {
					state: "ready",
					text: body,
					rank: idx + 1,
				});
				return toTicket(res.ticket);
			});
		},

		async underTickets(_space, ids, parent) {
			const unique = [...new Set(ids)];
			return runBatch(unique, async id => {
				const view = await client.tickets.updateMetadata(
					id,
					parent === null ? { clear_parent: true } : { parent },
				);
				return toTicket(view.ticket);
			});
		},

		async afterTicket(_space, id, after) {
			try {
				return toTicketView(await client.tickets.updateMetadata(id, { waits_for: after })).after;
			} catch (error) {
				sessionTicketError(error);
			}
		},

		async labelTicket(_space, id, labels) {
			try {
				const view = await client.tickets.updateMetadata(id, { labels });
				return view.labels;
			} catch (error) {
				sessionTicketError(error);
			}
		},

		async colourLabel(_space, name, colour) {
			try {
				return await client.tickets.updateLabelColour(name, colour);
			} catch (error) {
				sessionTicketError(error);
			}
		},

		async closeTicket(_space, id, _by, as, _now, text) {
			try {
				const res = await client.tickets.postUpdate(id, {
					state: "closed",
					closed_as: as,
					text: text?.trim() ? text : `closed as ${as}`,
				});
				return toTicket(res.ticket);
			} catch (error) {
				sessionTicketError(error);
			}
		},

		async labelsInUse(_space, repos) {
			const unique = [...new Set(repos)];
			try {
				const counts = new Map<string, LabelInUse>();
				for (const place of unique) {
					for (const item of await client.tickets.listLabels(place)) {
						const prev = counts.get(item.name);
						counts.set(item.name, {
							name: item.name,
							colour: item.colour,
							open: (prev?.open ?? 0) + item.open,
						});
					}
				}
				return [...counts.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
			} catch (error) {
				sessionTicketError(error);
			}
		},

		async placesFiledBy(_space, author) {
			try {
				return await client.tickets.listPlaces(author);
			} catch (error) {
				sessionTicketError(error);
			}
		},
	};
}
