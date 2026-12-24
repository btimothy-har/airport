export type Condition = "ended" | "blocked" | "error" | "unregistered" | "held" | "idle";
export const DEFAULT_SESSIONS = 20;
export const MAX_SESSIONS = 50;
/** Where tickets live. A repository: `key` the real path of its git common dir, `main` its main checkout. A folder in no repository: `key` is the folder's real path, `main` the folder, `folder` set. */
export interface Repo { key: string; label: string; main: string; folder?: true }
/** A flight's effort, in the words of omp's `task` tool; how a launch turns it into omp's arguments is `launchFlight`'s. */
export const EFFORTS = ["lo", "med", "hi"] as const;
export type Effort = (typeof EFFORTS)[number];
export type WorkingCopyKind = "full" | "partial";
/** A flight's working copy as the airport made it: kind, where it is, its branch, the ref it was cut from (`refs/remotes/origin/<d>`, or `refs/heads/<d>` in a place with no origin), and optional subfolder for a nested-folder tower. */
export interface WorkingCopy { kind?: WorkingCopyKind; path: string; branch: string; base: string; subfolder?: string }
export interface Flight { id: string; flightId: string; pilotAgentId: string; title: string; charter: string; repo: Repo; effort?: Effort; terminal: string; launched: number; copy: WorkingCopy }
export interface Controller { terminal: string; tab: string; since: number; launched: number }
/** `placeKey`: the server's immutable folder `place_key`. */
export interface Tower { space: string; label: string; folder: string; placeKey?: string; repo?: Repo; controller?: Controller; controllerCheckoutPath?: string; flights: Flight[] }

/** An error the airport reports to its caller on purpose; `kind` is the one `hc` reported (with underscores), or the airport's own: `did-not-start` for a flight whose terminal exited at once, `still-running` for a launch whose terminal could not be ended, `taken` for a working copy's branch name already in use. */
export class AirportError extends Error {
	constructor(message: string, readonly kind?: string) {
		super(message);
	}
}

export const FLIGHT_ID = /^[a-z][a-z0-9-]{0,23}$/;
