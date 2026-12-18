import { WORKSPACE_GONE, controllerName, sessionName } from "../../core/store/tickets/names.ts";
import { type Context, type Live, hcJson } from "../../core/host/run.ts";
import { removeCopy } from "./copies.ts";
import { sessionFiles } from "./sessions.ts";
import { type Tower, AirportError, type Flight } from "../../core/store/store.ts";
import type { ProgramStore } from "../store.ts";
import { assignedLine, endTerminal, flightOf, flightOmp } from "./flight-state.ts";

export async function close(ctx: Context, tower: Tower, store: ProgramStore, id: string): Promise<string> {
	const flight = flightOf(tower, id);
	// Open the ticket store before ending the terminal so an unreadable store refuses without side effects.
	store.checkTicketStore();
	// Ended first: a session that still runs could claim again under its name after the release.
	const left = await endTerminal(ctx, flight.terminal);
	if (left) throw new AirportError(`flight ${id}: terminal ${flight.terminal} could not be ended (${left}): end it, then close again`);
	await store.revokeFlightToken(tower.space, id);
	const name = sessionName(tower.space, flight.id, flight.terminal);
	const row = await store.sessionRow(tower.space, name);
	const omp = await flightOmp(store, tower.space, flight.id, row?.omp);
	const released = await store.releaseAllTickets(tower.space, name, controllerName(tower.space), "the flight was closed", ctx.now());
	// Removed only while it is the flight this command read: one started again meanwhile has a session of its own.
	await store.removeFlight(tower.space, id, flight.terminal);
	// The copy is cleaned once the flight has left the store and its terminal is ended, so no git runs before.
	const copyLine = flight.repo.folder ? "" : (await removeCopy(ctx, flight.repo, flight.copy)).line;
	const file = omp ? sessionFiles(ctx, [omp]).get(omp) : undefined;
	return [
		`closed ${id}`,
		...(released.length > 0 ? [`Back in the queue: ${released.map(ticket => `#${ticket.id}`).join(", ")}`] : []),
		...assignedLine(await store.assignedTickets(tower.space, name, flight.terminal), true),
		...(copyLine ? [copyLine] : []),
		...(file ? [`Its session file: ${file}`] : []),
	].join("\n");
}

/**
 * Closes one flight of an earlier tower whose workspace is gone: ends its terminal when it is still the flight's own, puts the
 * session's claims back in the queue (authored by the successor's controller), then removes the flight from the earlier store.
 * A live terminal with no `flight` label is left (`"left"`); a gone or reused address ends nothing and the flight is closed. A working copy stays where it is, and the release text says so.
 */
export async function closeGone(ctx: Context, tower: Tower, flight: Flight, successor: string, store: ProgramStore, live: Live, held: ReadonlySet<string>): Promise<"closed" | "left"> {
	if (live.get(flight.terminal)?.state === "live" && !held.has(flight.terminal)) {
		let reading: { labels?: Record<string, string>; argv?: string[] } | undefined;
		try {
			reading = await hcJson<{ labels?: Record<string, string>; argv?: string[] }>(ctx.run, ["get", flight.terminal, "--json"]);
		} catch (error) {
			if (!(error instanceof AirportError) || error.kind !== "not_found") throw error;
		}
		if (reading) {
			const label = reading.labels?.flight;
			if (label === undefined) return "left";
			const reused = label !== flight.id || (Array.isArray(reading.argv) && !(reading.argv.includes(tower.space) && reading.argv.includes(ctx.home)));
			if (!reused) {
				// Ended first: a session that still runs could claim again under its name after the release.
				const left = await endTerminal(ctx, flight.terminal);
				if (left) throw new AirportError(`flight ${flight.id}: terminal ${flight.terminal} could not be ended (${left})`);
			}
		}
	}
	await store.revokeFlightToken(tower.space, flight.id);
	await store.releaseAllTickets(tower.space, sessionName(tower.space, flight.id, flight.terminal), controllerName(successor), `${WORKSPACE_GONE}: flight ${flight.id} was closed; its working copy stays at ${flight.copy.path}`, ctx.now());
	await store.removeFlight(tower.space, flight.id, flight.terminal);
	return "closed";
}
