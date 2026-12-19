import { flightOfSession, sessionPrefix } from "../../core/store/tickets/names.ts";
import { type Context, type Live, hcJson, liveTerminals, real, worktreeRoot } from "../../core/host/run.ts";
import { type Tower, AirportError, type Flight, type SessionState } from "../../core/store/store.ts";
import type { ProgramStore } from "../store.ts";

// How long a terminal may run without an agent showing before its session counts as ended.
export const STARTING_MS = 120_000;

// Why a session's claims go back to the queue, whichever command finds it ended.
export const SESSION_ENDED = "the flight's session ended";

export function flightOf(tower: Tower, id: string): Flight {
	const flight = tower.flights.find(candidate => candidate.id === id);
	if (!flight) throw new AirportError(`no flight ${id}`);
	return flight;
}

/** The folder used to compare `dir` against `flight`: Git worktree root for Git repository flights, exact real path for custom-command copies and folder places. */
export function normalizeWorktree(flight: Flight, dir: string): string {
	return flight.copy.custom || flight.repo.folder ? real(dir) : worktreeRoot(dir);
}

/** Whether `dir` is inside the flight's main checkout. */
export function isMain(flight: Flight, dir: string): boolean {
	return normalizeWorktree(flight, dir) === real(flight.repo.main);
}

/**
 * The live sessions of other flights whose session row names `worktree`, of any tower of this state folder: `<flight> (<terminal>)`,
 * `<flight> of the <label> tower (<terminal>)` for another tower's, or `<flight> of another workspace (<terminal>)` when that tower's
 * store cannot be read. `live` is read only when some row names it. A flight's own earlier sessions do not count: two `start`s of one
 * flight are told apart by the store.
 */
export async function othersInWorktree(ctx: Context, store: ProgramStore, tower: Tower, flight: Flight, worktree: string, live?: Live): Promise<string[]> {
	const own = sessionPrefix(tower.space, flight.id);
	const target = normalizeWorktree(flight, worktree);
	const rows = (await store.allSessionRows()).filter(row => !row.key.startsWith(own) && !!row.worktree && normalizeWorktree(flight, row.worktree) === target);
	if (rows.length === 0) return [];
	const listed = live ?? (await liveTerminals(ctx.run));
	const towers = (await store.listTowers()).flatMap(({ tower: found }) => (found ? [found] : []));
	return rows
		.filter(row => listed.get(row.terminal)?.state === "live")
		.map(row => {
			const name = `${flightOfSession(row.key)} (${row.terminal})`;
			if (row.key.startsWith(sessionPrefix(tower.space))) return name;
			// A store that cannot be read gives no label; the flight is still not this tower's, whose own may have the same name.
			const label = towers.find(found => row.key.startsWith(sessionPrefix(found.space)))?.label;
			return label ? `${flightOfSession(row.key)} of the ${label} tower (${row.terminal})` : `${flightOfSession(row.key)} of another workspace (${row.terminal})`;
		});
}

export function sessionStateOf(flight: Flight, live: Live, now: number): SessionState {
	const terminal = live.get(flight.terminal);
	if (terminal?.state !== "live") return "ended";
	if (terminal.status !== null) return "live";
	return now - flight.launched < STARTING_MS ? "starting" : "ended";
}

/** Ends a flight's terminal. Every step runs whatever the one before did; the first failure other than "already gone" is returned. */
export async function endTerminal(ctx: Context, terminal: string): Promise<string | undefined> {
	let left: string | undefined;
	for (const args of [["kill", "--json", terminal], ["wait", terminal, "--timeout", "5", "--json"], ["rm", "--json", terminal]]) {
		try {
			await hcJson(ctx.run, args);
		} catch (error) {
			if (!(error instanceof AirportError)) throw error;
			if (error.kind !== "not_found") left ??= error.message;
		}
	}
	return left;
}

/** The line `start` and `close` add for what the ended session was assigned and had not claimed: no later session of it was told. */
export function assignedLine(ids: number[], closed: boolean): string[] {
	if (ids.length === 0) return [];
	const list = ids.map(id => `#${id}`).join(", ");
	return [closed ? `Assigned to it and not claimed: ${list}: assign them to another flight` : `Assigned to its earlier session and not claimed: ${list}: assign them again`];
}

/** A flight's omp session id: its current session's (`current`), else the newest earlier session's that recorded one (a session that ended before its first turn recorded none). */
export async function flightOmp(store: ProgramStore, space: string, flight: string, current: string | undefined): Promise<string | undefined> {
	return current || (await store.sessionRows(space, sessionPrefix(space, flight))).find(row => row.omp)?.omp;
}
