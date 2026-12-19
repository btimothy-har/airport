import * as fs from "node:fs";
import { flightOfSession, sessionPrefix } from "../../core/store/tickets/names.ts";
import { type Context, folderPlaceKey, real, repoFor, repoPath } from "../../core/host/run.ts";
import { plainPlaceText, serverPlainPlaceText } from "../../core/host/places.ts";
import { couldNotMake, dropFresh, makeCopy } from "./copies.ts";
import { type Tower, AirportError, EFFORTS, FLIGHT_ID, type Flight, type NewFlight, PRODUCT_WORDS, type Paths, birdOf, pickCallsign, placeOf } from "../../core/store/store.ts";
import { serverPlaceKey } from "../server-store.ts";
import type { ProgramStore } from "../store.ts";
import { launchFlight } from "./launch.ts";

type Git = (args: string[], options?: { timeoutMs: number }) => Promise<{ code: number; stdout: string; stderr: string }>;

function gitIn(ctx: Context, dir: string): Git {
	return (args, options) => ctx.run(["git", "-C", dir, ...args], options);
}

export async function create(ctx: Context, p: Paths, tower: Tower, store: ProgramStore, input: NewFlight): Promise<string> {
	const { charter, repo: given } = input;
	const who = input.id === undefined ? "new flight" : `flight ${input.id}`;
	// A closed flight of this tower may still hold open tickets or have reported an open done ticket under its name, in any place: a new flight of that name would be taken for it.
	const reserved = (await store.listAllOpenTickets(tower.space)).flatMap(({ holder, doneBy }) => {
		const who = holder ?? doneBy;
		return who?.startsWith(sessionPrefix(tower.space)) ? [flightOfSession(who)] : [];
	});
	if (input.id !== undefined) {
		if (!FLIGHT_ID.test(input.id)) throw new AirportError(`flight id "${input.id}" must match ${FLIGHT_ID.source}`);
		if (PRODUCT_WORDS.some(word => word === input.id)) throw new AirportError(`flight ${input.id}: ${input.id} is a word of the airport (${PRODUCT_WORDS.join(", ")}): give another name, or leave the name out for a callsign`);
		if (tower.flights.some(flight => flight.id === input.id)) throw new AirportError(`flight ${input.id} exists already`);
		if (reserved.includes(input.id)) throw new AirportError(`flight ${input.id}: a closed flight of this tower had that name and still holds open tickets: give another name, or leave the name out for a callsign`);
	}
	// One line: control characters become spaces, whitespace runs one space, the ends are trimmed.
	const title = input.title.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim();
	if (title.length < 1 || title.length > 80) throw new AirportError(`${who}: title must be one line of 1-80 characters`);
	if (charter.trim() === "" || charter.length > 8000) throw new AirportError(`${who}: charter must be 1-8000 characters`);
	const effort = EFFORTS.find(word => word === input.effort);
	if (input.effort !== undefined && !effort) throw new AirportError(`${who}: effort must be lo, med or hi`);
	// Taken: any flight of any readable store, and the reserved names. A bird the tower already flies is passed over while another has a free number.
	const id =
		input.id ??
		pickCallsign(
			new Set([...reserved, ...(await store.listTowers()).flatMap(({ tower: found }) => found?.flights.map(flight => flight.id) ?? [])]),
			new Set(tower.flights.map(flight => birdOf(flight.id))),
			ctx.random,
		);
	if (id === undefined) throw new AirportError("every callsign is taken: give the flight a name");
	let repo = placeOf(tower);
	const plainText = (dir: string): string => (store.mode === "server" ? serverPlainPlaceText(dir) : plainPlaceText(ctx.userHome, dir));
	const ask = (dir: string) =>
		repoFor(dir, ctx.run, ctx.userHome, { ignorePlacesFile: store.mode === "server" }).catch((error: unknown) => {
			throw error instanceof AirportError ? new AirportError(`flight ${id}: ${error.message}`) : error;
		});
	if (given) {
		const dir = repoPath(given, store.mode === "server" ? serverPlaceKey(tower) : tower.folder, ctx.userHome);
		const found = await ask(dir);
		// A checkout that is a worktree of a bare store is plain omp, as a folder in no git is; a bare repository itself is not a place.
		if (!found && fs.existsSync(dir) && fs.statSync(dir).isDirectory() && (await gitIn(ctx, dir)(["rev-parse", "--is-inside-work-tree"])).stdout.trim() === "true") throw new AirportError(`flight ${id}: ${plainText(real(dir))}`);
		if (!found) throw new AirportError(`flight ${id}: ${given} names no folder, or a bare repository`);
		if (store.mode === "server" && folderPlaceKey(dir) !== serverPlaceKey(tower)) {
			throw new AirportError(`flight ${id}: a tower works in its own folder (${repo.label}) only, not ${found.label}`);
		}
		repo = found;
	} else if (repo.folder) {
		// The tower's folder may have become a repository since the tower was made.
		const found = await ask(repo.main);
		if (!found) throw new AirportError(`flight ${id}: ${repo.main} names no folder, or a bare repository`);
		// A folder that has an entry in the places file now is a place of its own, whose commands make the copy.
		if (!found.folder && !found.key.startsWith("place:")) throw new AirportError(`flight ${id}: ${repo.main} is in a git repository now: name it with repo`);
		repo = found;
	}
	if (repo.folder) throw new AirportError(`flight ${id}: ${plainText(repo.main)}`);
	// A place with commands of its own (key `place:`) needs no commit: its create command makes the copy.
	if (!repo.key.startsWith("place:")) {
		const head = await gitIn(ctx, repo.main)(["rev-parse", "HEAD"]);
		if (head.code !== 0) throw new AirportError(`flight ${id}: ${repo.main} has no commit to start from`);
		// Started in the home folder omp moves to a temp folder; kept there it would copy every ignored file under it.
		if (fs.realpathSync(repo.main) === fs.realpathSync(ctx.userHome)) throw new AirportError(`flight ${id}: ${repo.main} is the home folder, where omp makes no session worktree: a flight cannot work in this repository`);
	}
	// The copy is made first: a repository that cannot give one stops the flight before anything of it exists.
	const serverCopy = store.mode === "server" ? { towerDir: serverPlaceKey(tower), place: await store.resolvePlace(serverPlaceKey(tower), tower.space) } : undefined;
	const copy = await makeCopy(ctx, repo, id, serverCopy).catch(couldNotMake(id));
	// A closed flight's id may be taken again: its session rows must not be resumed by the new flight.
	await store.forgetSessions(tower.space, sessionPrefix(tower.space, id));
	// The charter reads neither the terminal nor the launch time, which a new flight has not got yet.
	const draft: Flight = { id, title, charter, repo, effort, terminal: "", launched: 0, copy };
	const address = await launchFlight(ctx, p, tower, draft, { tower: tower.label, main: repo.main, worktree: copy.path }, store, next => store.addFlight(tower.space, next)).catch(async (error: unknown) => {
		throw await dropFresh(ctx, repo, copy, error);
	});
	return `started ${id} · ${title} as ${address}`;
}
