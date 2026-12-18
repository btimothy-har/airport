import * as path from "node:path";
import { controllerName } from "../../core/store/tickets/names.ts";
import { openTickets } from "../../core/store/tickets/open.ts";
import { TICKET_FILE } from "../../core/store/tickets/schema.ts";
import { AGENT_TEXT_MARK, OPEN_STATES, TicketError, type Tickets } from "../../core/store/tickets/types.ts";
import { ScratchpadError } from "../../core/store/scratchpad.ts";
import { type Context, spaceOf } from "../../core/host/run.ts";
import { type Tower, AirportError, type Repo, paths, placeOf, reposOf } from "../../core/store/store.ts";
import { listingText, scratchpadText, ticketText } from "../../core/format/text.ts";
import { openProgramStore, type ProgramStore } from "../store.ts";

/** Runs `read` on the ticket file, open for that call only. */
export function readTickets<T>(ctx: Context, read: (tickets: Tickets) => T): T {
	try {
		const tickets = openTickets(path.join(ctx.home, TICKET_FILE));
		try {
			return read(tickets);
		} finally {
			tickets.dispose();
		}
	} catch (error) {
		throw error instanceof TicketError ? new AirportError(error.message) : error;
	}
}

/** `text` as a model may read it: a shell an omp agent started (`OMPCODE` set) can hand the output on, so it carries the marking the `ticket` tool uses for agents' text. */
function markedForModels(ctx: Context, text: string): string {
	return ctx.env.OMPCODE ? `${AGENT_TEXT_MARK}\n${text}` : text;
}

/** Of `places`, the tower's as `reposOf` lists them, those whose tickets are shown: the tower's own and its flights' always, any other while `open` holds one of its tickets. */
export function shownPlaces<T extends Pick<Repo, "key">>(tower: Tower, places: T[], open: { repo: string }[]): T[] {
	const always = new Set(reposOf(tower).map(repo => repo.key));
	const opened = new Set(open.map(ticket => ticket.repo));
	return places.filter(({ key }) => always.has(key) || opened.has(key));
}

/**
 * The places of a tower whose tickets are shown, as `status` shows queues: the tower's own and its flights' repositories,
 * then each place its controller filed into while it has an open ticket.
 */
export function towerPlaces(tower: Tower, tickets: Tickets): Pick<Repo, "key" | "label">[] {
	const places = reposOf(tower, tickets.placesFiledBy(controllerName(tower.space)));
	return shownPlaces(tower, places, tickets.list(places.map(repo => repo.key), OPEN_STATES));
}

/** `airport tickets`: the workspace's tower's tickets as text, by `towerPlaces`. It reads no terminal list, so unlike `status` it puts back no ticket. */
export async function listTickets(ctx: Context, closed: boolean, width?: number): Promise<string> {
	const space = await spaceOf(ctx);
	const store = openProgramStore(ctx);
	try {
		const tower = await store.loadTower(space);
		if (!tower) throw new AirportError("this workspace has no tower yet");
		let repos: Pick<Repo, "key" | "label">[];
		if (store.mode === "server") {
			repos = [placeOf(tower)];
		} else {
			const places = reposOf(tower, await store.placesFiledBy(tower.space, controllerName(tower.space)));
			repos = shownPlaces(tower, places, await store.listTickets(tower.space, places.map(repo => repo.key), OPEN_STATES));
		}
		const listed = await store.listTickets(tower.space, repos.map(repo => repo.key), closed ? undefined : OPEN_STATES);
		return markedForModels(
			ctx,
			listingText({ label: tower.label, space: tower.space, flights: tower.flights, repos: repos.map(repo => ({ label: repo.label, tickets: listed.filter(ticket => ticket.repo === repo.key) })) }, width),
		);
	} catch (error) {
		throw error instanceof TicketError ? new AirportError(error.message) : error;
	} finally {
		store.dispose();
	}
}

/** `airport ticket <n>`: one ticket as text, from any workspace. It reads no terminal list, so unlike `status` it puts back no ticket. */
export async function showTicket(ctx: Context, id: number, width?: number): Promise<string> {
	// The workspace only decides how names read, so a terminal Herdr has no workspace for does not stop the command.
	let space: string | undefined;
	if (ctx.env.HC_TERMINAL_ID) {
		try {
			space = await spaceOf(ctx);
		} catch (error) {
			if (!(error instanceof AirportError)) throw error;
		}
	}
	const store = openProgramStore(ctx);
	try {
		const flights = space ? ((await store.loadTower(space).catch(error => { if (!(error instanceof AirportError)) throw error; return undefined; }))?.flights ?? []) : [];
		return markedForModels(ctx, ticketText(await store.getTicket(space, id), space, width, flights));
	} catch (error) {
		throw error instanceof TicketError ? new AirportError(error.message) : error;
	} finally {
		store.dispose();
	}
}

/** `airport scratchpad`: the whole log of a tower as text, for a person; `space` is the one `--space` names, else the workspace of this terminal. */
export async function showScratchpad(ctx: Context, space: string | undefined, struck: boolean, width?: number): Promise<string> {
	const id = space ?? (await spaceOf(ctx));
	paths(ctx.home, id);
	const store = openProgramStore(ctx);
	try {
		// A tower whose store is gone or cannot be read still has its entries: they show under the workspace's id.
		let label: string | undefined;
		try {
			label = (await store.loadTower(id))?.label;
		} catch (error) {
			if (!(error instanceof AirportError)) throw error;
		}
		return scratchpadText(id, label, await store.allScratchpad(id), struck, width);
	} catch (error) {
		throw error instanceof ScratchpadError ? new AirportError(error.message) : error;
	} finally {
		store.dispose();
	}
}
