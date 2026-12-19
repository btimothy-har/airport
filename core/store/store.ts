import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type Condition = "ended" | "blocked" | "error" | "unplaced" | "shared" | "unregistered" | "held" | "idle";
export type SessionState = "starting" | "live" | "ended";
export interface NewFlight { id?: string; title: string; charter: string; repo?: string; effort?: string }
/** What `status --json` prints; the controller's poll and a flight's `flight status` read it. With `--with-text` it also carries `text`, what `status` prints, from the same run. */
export interface StatusJson {
	space: string;
	label: string;
	repos: { key: string; label: string }[];
	flights: { id: string; title: string; repo: string; terminal: string; session: SessionState | "unknown"; activity: string | null; worktree?: string; omp?: string; condition?: Condition; planHolds?: number }[];
	text?: string;
}
export const DEFAULT_SESSIONS = 20;
export const MAX_SESSIONS = 50;
/** Where tickets live. A repository: `key` the real path of its git common dir, `main` its main checkout. A folder in no repository: `key` from `folderKey`, `main` the folder, `folder` set. */
export interface Repo { key: string; label: string; main: string; folder?: true }
/** A flight's effort, in the words of omp's `task` tool; how a launch turns it into omp's arguments is `launchFlight`'s. */
export const EFFORTS = ["lo", "med", "hi"] as const;
export type Effort = (typeof EFFORTS)[number];
export type WorkingCopyKind = "full" | "partial";
/** A flight's working copy as the airport made it: kind, where it is, its branch, the ref it was cut from (`refs/remotes/origin/<d>`, or `refs/heads/<d>` in a place with no origin), and optional subfolder for a nested-folder tower. */
export interface WorkingCopy { kind?: WorkingCopyKind; path: string; branch: string; base: string; subfolder?: string; custom?: string }
export interface Flight { id: string; title: string; charter: string; repo: Repo; effort?: Effort; terminal: string; launched: number; copy: WorkingCopy }
export interface Controller { terminal: string; tab: string; since: number; launched: number }
/** `spaceFolder`: the folder Herdr gave the workspace when the tower was made (a workspace's own, where `folder` is its repository's). `placeKey`: the server's immutable folder `place_key`, set only for towers loaded from the server (absent in local mode). */
export interface Tower { version: 2; space: string; label: string; folder: string; spaceFolder: string; placeKey?: string; repo?: Repo; controller?: Controller; flights: Flight[] }
export interface Paths { dir: string; store: string; ompSessions: string; role: string; flightRole: (id: string) => string }

/** An error the airport reports to its caller on purpose; `kind` is the one `hc` reported (with underscores), or the airport's own: `did-not-start` for a flight whose terminal exited at once, `still-running` for a launch whose terminal could not be ended, `taken` for a working copy's branch name already in use. */
export class AirportError extends Error {
	constructor(message: string, readonly kind?: string) {
		super(message);
	}
}

const SPACE_ID = /^[A-Za-z0-9_-]{1,80}$/;
export const FLIGHT_ID = /^[a-z][a-z0-9-]{0,23}$/;
const STORE_LOCK_STALE_MS = 10_000;
const STORE_LOCK_WAIT_MS = 5_000;
/** Words of the product: a flight is never named by one. */
export const PRODUCT_WORDS = ["tower", "airport", "flight", "controller", "ticket"] as const;
/** Callsign birds: unlike in sound, none sharing its first three letters with another, none a name taken by a tool or a machine (swift, crane, kite, robin). */
export const BIRDS = [
	"kestrel", "heron", "osprey", "falcon", "plover", "wren", "finch", "sparrow", "curlew", "pipit",
	"magpie", "condor", "egret", "ibis", "lark", "oriole", "puffin", "petrel", "avocet", "bittern",
	"dunlin", "merlin", "jackdaw", "linnet", "nuthatch", "pelican", "quail", "raven", "shrike", "siskin",
	"starling", "teal", "thrush", "vireo", "warbler", "whimbrel", "grebe", "godwit", "lapwing", "mallard",
	"nightjar", "skua", "stork", "swallow", "tanager", "toucan", "widgeon",
] as const;

/** The bird of a callsign `<bird>-<number>`: the id without its number. */
export const birdOf = (id: string): string => id.replace(/-\d+$/, "");

/**
 * A callsign `<bird>-<10..99>` that is not in `taken`, picked by `random` among the free pairs of birds not in `beside` (the tower's own birds)
 * while there are any, else among all free pairs; undefined when none is free.
 */
export function pickCallsign(taken: ReadonlySet<string>, beside: ReadonlySet<string>, random: () => number): string | undefined {
	const free = BIRDS.flatMap(bird => Array.from({ length: 90 }, (_, index) => `${bird}-${index + 10}`)).filter(callsign => !taken.has(callsign));
	const fresh = free.filter(callsign => !beside.has(birdOf(callsign)));
	const pool = fresh.length > 0 ? fresh : free;
	return pool[Math.floor(random() * pool.length)];
}

export function airportHome(env: NodeJS.ProcessEnv = process.env): string {
	if (env.AIRPORT_HOME) return env.AIRPORT_HOME;
	const state = env.XDG_STATE_HOME || path.join(env.HOME ?? os.homedir(), ".local", "state");
	return path.join(state, "airport");
}

/** Where one workspace keeps its files; the id comes from Herdr and must name a local workspace. */
export function paths(home: string, space: string): Paths {
	if (!SPACE_ID.test(space)) throw new AirportError(`not a local workspace id: ${space}`);
	const dir = path.join(home, "spaces", space);
	return {
		dir,
		store: path.join(dir, "store.json"),
		ompSessions: path.join(dir, "sessions"),
		role: path.join(dir, "controller.md"),
		flightRole: (id: string) => path.join(dir, `flight-${id}.md`),
	};
}

export function load(p: Paths): Tower | undefined {
	if (!fs.existsSync(p.store)) return undefined;
	let value: { version?: unknown; flights?: unknown } | null;
	try {
		value = JSON.parse(fs.readFileSync(p.store, "utf8"));
	} catch {
		// A file that cannot be read or parsed is one outcome for every caller: unusable, and never overwritten.
		value = null;
	}
	if (!value || value.version !== 2 || !Array.isArray(value.flights)) throw new AirportError(`tower store is unreadable: ${p.store}`);
	return value as Tower;
}

/** Every workspace's store, in id order; an unreadable one is reported, never skipped. */
export function stores(home: string): { paths: Paths; tower?: Tower; error?: string }[] {
	const root = path.join(home, "spaces");
	if (!fs.existsSync(root)) return [];
	const found: { paths: Paths; tower?: Tower; error?: string }[] = [];
	for (const id of fs.readdirSync(root).filter(name => SPACE_ID.test(name)).sort()) {
		const p = paths(home, id);
		if (!fs.existsSync(p.store)) continue;
		try {
			found.push({ paths: p, tower: load(p) });
		} catch (error) {
			found.push({ paths: p, error: (error as AirportError).message });
		}
	}
	return found;
}

/** Takes the lock directory `dir`, replacing one at least `staleMs` old; undefined while someone else holds it. */
export function tryLock(dir: string, staleMs: number): (() => void) | undefined {
	const release = (): void => fs.rmSync(dir, { recursive: true, force: true });
	try {
		fs.mkdirSync(dir);
		return release;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const held = fs.statSync(dir, { throwIfNoEntry: false });
	if (!held || Date.now() - held.mtimeMs < staleMs) return undefined;
	// What remains: two takers that both judged the lock stale can both win, if the later rename moves the earlier one's fresh lock.
	const stale = `${dir}.${process.pid}.stale`;
	try {
		fs.renameSync(dir, stale);
		fs.rmSync(stale, { recursive: true, force: true });
		fs.mkdirSync(dir);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "EEXIST") return undefined;
		throw error;
	}
	return release;
}

/**
 * Applies `change` to the stored tower under the store lock and writes the result by rename when it differs.
 * `change` must be synchronous and run no command: the lock is held meanwhile.
 */
export function update(p: Paths, change: (tower: Tower | undefined) => Tower): Tower {
	fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
	const lock = path.join(p.dir, "lock");
	const deadline = Date.now() + STORE_LOCK_WAIT_MS;
	let release = tryLock(lock, STORE_LOCK_STALE_MS);
	while (!release) {
		if (Date.now() >= deadline) throw new AirportError(`tower store is busy: ${p.store}`);
		Bun.sleepSync(25);
		release = tryLock(lock, STORE_LOCK_STALE_MS);
	}
	try {
		const before = load(p);
		const was = JSON.stringify(before);
		const after = change(before);
		if (JSON.stringify(after) !== was) {
			const temp = path.join(p.dir, `store.${process.pid}.tmp`);
			fs.writeFileSync(temp, `${JSON.stringify(after, null, "\t")}\n`, { mode: 0o600 });
			fs.renameSync(temp, p.store);
		}
		return after;
	} finally {
		release();
	}
}

/** A folder place's key: `folder:` and the folder's real path, so it never equals a repository's key, which is an absolute path. */
export function folderKey(real: string): string {
	return `folder:${real}`;
}

/** The tower's own place: its repository, or else its folder. A tower's stored `repo` is never a folder place: it is written once, so a folder that becomes a repository keeps its tickets under the folder. */
export function placeOf(tower: Tower): Repo {
	return tower.repo ?? { key: folderKey(tower.folder), label: tower.label, main: tower.folder, folder: true };
}

/** The tower's own place, then each flight's repository, then `filed` (the places its controller filed into), once each by `key`. */
export function reposOf(tower: Tower, filed: Pick<Repo, "key" | "label">[] = []): Pick<Repo, "key" | "label">[] {
	const repos: Pick<Repo, "key" | "label">[] = [];
	for (const { key, label } of [placeOf(tower), ...tower.flights.map(flight => flight.repo), ...filed]) {
		if (!repos.some(known => known.key === key)) repos.push({ key, label });
	}
	return repos;
}
