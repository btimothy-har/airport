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
/** `spaceFolder`: the folder Herdr gave the workspace when the tower was made (a workspace's own, where `folder` is its repository's). `placeKey`: the server's immutable folder `place_key`. */
export interface Tower { version: 2; space: string; label: string; folder: string; spaceFolder: string; placeKey?: string; repo?: Repo; controller?: Controller; flights: Flight[] }

/** An error the airport reports to its caller on purpose; `kind` is the one `hc` reported (with underscores), or the airport's own: `did-not-start` for a flight whose terminal exited at once, `still-running` for a launch whose terminal could not be ended, `taken` for a working copy's branch name already in use. */
export class AirportError extends Error {
	constructor(message: string, readonly kind?: string) {
		super(message);
	}
}

export const FLIGHT_ID = /^[a-z][a-z0-9-]{0,23}$/;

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
