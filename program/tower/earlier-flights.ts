import * as fs from "node:fs";
import * as path from "node:path";
import { openTickets } from "../../core/store/tickets/open.ts";
import { TICKET_FILE } from "../../core/store/tickets/schema.ts";
import { TicketError, type Tickets } from "../../core/store/tickets/types.ts";
import { closeGone } from "../flights/close-flight.ts";
import { type Context, type Live, appJson, liveTerminals } from "../../core/host/run.ts";
import { AirportError } from "../../core/store/store.ts";
import { openProgramStore, type ProgramStore } from "../store.ts";
import type { AppSpace } from "./types.ts";

/** How long an earlier tower must have been seen gone, by a marker, before its flights are closed. */
export const GONE_CONFIRM_MS = 30_000;
/** How old a marker may be and still confirm: an older one is rewritten as a first sighting, so a close rests on two readings close together. */
export const GONE_STALE_MS = 300_000;

/**
 * Closes the flights of earlier towers of this folder whose workspace is gone. Guards: nothing runs and nothing is written without
 * the ticket file and a store with flights and a controller beside a same-folder store of another id (or a marker); a tower counts as
 * gone only by this run's fresh `herdr-app ls` and `hc ls --all` (a failed read closes nothing and leaves every marker): its id is not
 * listed, none of its terminals is in a listed tab, its controller is not live, and a listed local tower of its folder can hear the news.
 * A first sighting writes a `gone-since` marker; the flights close only at a later one at least `GONE_CONFIRM_MS` after it. A tower
 * that is not gone loses its marker. Writes only under the earlier tower's folder, plus the ticket file.
 */
export async function closeEarlierFlights(ctx: Context, storeArg?: ProgramStore): Promise<string[]> {
	const store = storeArg ?? openProgramStore(ctx);
	try {
		const entries = (await store.listTowers()).map(entry => ({ ...entry, id: path.basename(entry.paths.dir), marker: path.join(entry.paths.dir, "gone-since") }));
		const worth = entries.some(
			entry => fs.existsSync(entry.marker) || (entry.tower?.controller && entry.tower.flights.length > 0 && entries.some(other => other.id !== entry.id && other.tower && other.tower.folder === entry.tower?.folder)),
		);
		if (!worth || !store.hasTicketStore()) return [];

		let spaces: AppSpace[];
		let live: Live;
		let tickets: Tickets | undefined;
		try {
			spaces = (await appJson<{ spaces: AppSpace[] }>(ctx.run, ["ls"])).spaces;
			live = await liveTerminals(ctx.run);
			if (store.mode === "local") tickets = openTickets(path.join(ctx.home, TICKET_FILE));
		} catch (error) {
			if (!(error instanceof AirportError || error instanceof TicketError)) throw error;
			return [`closing earlier flights: ${error.message}`];
		}
		const errors: string[] = [];
		try {
			const listed = new Set(spaces.map(space => space.id));
			const local = new Set(spaces.filter(space => space.machine === null).map(space => space.id));
			const shown = new Set(spaces.flatMap(space => space.tabs.flatMap(tab => tab.terminals.map(terminal => terminal.terminal))));
			const started = new Set<string>();
			for (const entry of entries) {
				const tower = entry.tower;
				try {
					const successors = entries
						.filter(other => other.id !== entry.id && other.tower?.controller && other.tower.folder === tower?.folder && local.has(other.id))
						.sort((a, b) => {
							const rank = (candidate: typeof a): number => (candidate.tower?.spaceFolder === tower?.spaceFolder ? 1 : 0);
							const alive = (candidate: typeof a): number => (live.get(candidate.tower?.controller?.terminal ?? "")?.state === "live" ? 1 : 0);
							return alive(b) - alive(a) || rank(b) - rank(a) || (b.tower?.controller?.since ?? 0) - (a.tower?.controller?.since ?? 0) || (a.id < b.id ? -1 : 1);
						});
					const controller = tower?.controller;
					if (
						!tower ||
						!controller ||
						tower.flights.length === 0 ||
						listed.has(entry.id) ||
						shown.has(controller.terminal) ||
						tower.flights.some(flight => shown.has(flight.terminal)) ||
						live.get(controller.terminal)?.state === "live" ||
						successors.length === 0
					) {
						fs.rmSync(entry.marker, { force: true });
						continue;
					}
					const text = fs.existsSync(entry.marker) ? fs.readFileSync(entry.marker, "utf8").trim() : "";
					const since = /^\d+$/.test(text) ? Number(text) : Number.NaN;
					const now = ctx.now();
					if (!Number.isSafeInteger(since) || since > now || now - since > GONE_STALE_MS) {
						fs.writeFileSync(entry.marker, String(now));
						continue;
					}
					if (now - since < GONE_CONFIRM_MS) continue;
					const successor = successors[0].id;
					if (!started.has(successor)) {
						await store.startNews(successor);
						started.add(successor);
					}
					const held = new Set(entries.filter(other => other.id !== entry.id).flatMap(other => (other.tower ? [...(other.tower.controller ? [other.tower.controller.terminal] : []), ...other.tower.flights.map(flight => flight.terminal)] : [])));
					if (tickets) {
						for (const flight of tower.flights) {
							try {
								await closeGone(ctx, entry.paths, tower, flight, successor, tickets, live, held);
							} catch (error) {
								if (!(error instanceof AirportError)) throw error;
								// `closeGone`'s own messages already open with `flight <id>`; a budget or hc error does not.
								errors.push(`${tower.label}: ${error.message.startsWith(`flight ${flight.id}`) ? "" : `flight ${flight.id}: `}${error.message}`);
							}
						}
					}
					if (((await store.loadTower(entry.id))?.flights.length ?? 0) === 0) fs.rmSync(entry.marker, { force: true });
				} catch (error) {
					// One tower's failure (a busy ticket file, a marker that cannot be read or written, an unreadable store) is a line, not a failed tick.
					errors.push(`${tower?.label ?? entry.id}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		} finally {
			tickets?.dispose();
		}
		return errors;
	} finally {
		if (!storeArg) store.dispose();
	}
}
