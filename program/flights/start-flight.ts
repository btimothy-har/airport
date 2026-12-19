import * as fs from "node:fs";
import * as path from "node:path";
import { controllerName, sessionName } from "../../core/store/tickets/names.ts";
import { type Context, liveTerminals } from "../../core/host/run.ts";
import { couldNotMake, dropFresh, makeCopy } from "./copies.ts";
import { type Tower, AirportError, type Paths } from "../../core/store/store.ts";
import type { ProgramStore } from "../store.ts";
import { serverPlaceKey } from "../server-store.ts";
import { assignedLine, endTerminal, flightOf, isMain, othersInWorktree, sessionStateOf } from "./flight-state.ts";
import { launchFlight } from "./launch.ts";

export async function start(ctx: Context, p: Paths, tower: Tower, store: ProgramStore, id: string): Promise<string> {
	const flight = flightOf(tower, id);
	const live = await liveTerminals(ctx.run);
	const now = ctx.now();
	const state = sessionStateOf(flight, live, now);
	const name = sessionName(tower.space, flight.id, flight.terminal);
	const row = await store.sessionRow(tower.space, name);
	const unplaced = state === "live" && !!row?.worktree && isMain(flight, row.worktree);
	if (state === "starting" || (state === "live" && !unplaced)) throw new AirportError(`flight ${id} is already running as ${flight.terminal}`);
	// Continued in its copy while that exists (its `.git` entry is what git made).
	const worktree = fs.existsSync(flight.copy.custom ? flight.copy.path : path.join(flight.copy.path, ".git")) ? flight.copy.path : undefined;
	// Continued, the session would work in that worktree from its first moment: refused before anything is ended or launched.
	const others = worktree ? await othersInWorktree(ctx, store, tower, flight, worktree, live) : [];
	if (others.length > 0) throw new AirportError(`flight ${id}: its worktree ${worktree} is the worktree of ${others.join(", ")}: bring it to the user`);
	// Made before anything is ended: a repository that cannot give a copy leaves the flight as it was. Whatever fails after it, the copy goes with it.
	const serverCopy = !worktree && store.mode === "server" ? { towerDir: serverPlaceKey(tower), place: await store.resolvePlace(serverPlaceKey(tower), tower.space) } : undefined;
	const copy = worktree ? undefined : await makeCopy(ctx, flight.repo, id, serverCopy).catch(couldNotMake(id));
	// The old session's tickets go back before the launch: a start that fails after that still says which, as one that succeeds does.
	let back: string[] = [];
	try {
		const listed = live.get(flight.terminal);
		if (listed) {
			const left = await endTerminal(ctx, flight.terminal);
			// A leftover of a terminal that had already finished is only a leftover.
			if (left && listed.state === "live") throw new AirportError(`flight ${id}: terminal ${flight.terminal} could not be ended (${left}): end it, then start again`);
		}
		const released = await store.releaseAllTickets(tower.space, name, controllerName(tower.space), "the flight was started again", now);
		const restart = worktree ? "continued" : "remade";
		back = [
			...(released.length > 0 ? [`Back in the queue: ${released.map(ticket => `#${ticket.id}`).join(", ")}`] : []),
			...assignedLine(await store.assignedTickets(tower.space, name, flight.terminal), false),
		];
		const address = await launchFlight(ctx, p, tower, { ...flight, ...(copy && { copy }) }, { tower: tower.label, main: flight.repo.main, worktree: worktree ?? copy?.path, restart, was: flight.copy.path }, store, next => store.replaceFlight(tower.space, next, flight.terminal));
		const remade = copy ? [`Its working copy ${flight.copy.path} was gone: made ${copy.path}; the branches stay in the repository`] : [];
		return [`started ${id} again as ${address} in ${worktree ?? copy?.path}`, ...remade, ...back].join("\n");
	} catch (error) {
		const failed = copy ? await dropFresh(ctx, flight.repo, copy, error) : error;
		throw failed instanceof AirportError && back.length > 0 ? new AirportError([failed.message, ...back].join("\n"), failed.kind) : failed;
	}
}
