/**
 * What the airport's omp extension knows of the session it is loaded into: its role, its place and its ticket store, which each part of the extension takes.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readBuild, type Build } from "../../core/host/build.ts";
import { type Tower, AirportError, type Flight, load, paths, type Paths } from "../../core/store/store.ts";
import { CONTROLLER_ROLE } from "../../core/format/text.ts";
import { controllerName, sessionName } from "../../core/store/tickets/names.ts";
import { openTickets } from "../../core/store/tickets/open.ts";
import { TICKET_FILE } from "../../core/store/tickets/schema.ts";
import { type Tickets } from "../../core/store/tickets/types.ts";
import { holderLabel } from "./ticket-text.ts";

const NO_TOWER = "this workspace has no tower yet";
/** Tools that change files or run a change in the controller's own session; `ask`, whose open dialog holds back every later update; and `wait`, which holds a controller's turn open and keeps the tower's updates out. A flight keeps `wait`. */
const WORK_TOOLS = ["edit", "write", "ast_edit", "eval", "checkpoint", "rewind", "ask", "wait"];
/** The files in the state folder (the machine) or a workspace's folder (its tower) that switch reporting on and off. `no-reports` beats `reports`, so a workspace can stay off under a machine that is on. */
const REPORTS_ON = "reports";
const REPORTS_OFF = "no-reports";
/** What a session needs from its environment to have a role; a flight's `HC_TERMINAL_ID` comes from herdr-core, the rest from the launcher. */
const ROLE_VARS = {
	controller: ["AIRPORT_HOME", "AIRPORT_SPACE"],
	flight: ["AIRPORT_HOME", "AIRPORT_SPACE", "HC_TERMINAL_ID", "AIRPORT_FLIGHT", "AIRPORT_REPO", "AIRPORT_REPO_LABEL", "AIRPORT_MAIN"],
};

/** What the register functions of the extension share: a session's role and where it works, its ticket store, and the few things the handlers of one role set for another. */
export interface AirportSession {
	pi: ExtensionAPI;
	role: "controller" | "flight";
	controller: boolean;
	home: string;
	space: string;
	terminal: string;
	/** The session's name in the ticket store: the controller's, or a flight's `<space>/<flight>@<terminal>`. */
	self: string;
	value: (name: string) => string;
	store: () => Tickets;
	/** Closes the ticket store when it was opened. */
	closeStore: () => void;
	needTower: () => Tower;
	/** Words a holder in the `ticket` tool's lines, as the tower's store lists its flights now; an unreadable store lists none, so holders show as without titles. */
	holderLabeller: () => (holder: string) => string;
	/** Read once, like the environment: a session started with reporting off never has the tool; one started with it on refuses when it is off. */
	reportable: boolean;
	activate: () => Promise<void>;
	install: string;
	started: Build | undefined;
	/** Reports started in this conversation; `/new` starts another. */
	reports: number;
	/** What the 60 s tick does besides the version check: a flight arms its mailbox again, with a new watcher and a new handle on the deliveries file. It never throws. */
	repairMailbox: (() => void) | undefined;
}

/** The workspace's folders in the state folder; undefined for a workspace id the store refuses, which has none. */
export function towerPaths(home: string, space: string): Paths | undefined {
	try {
		return paths(home, space);
	} catch (error) {
		if (!(error instanceof AirportError)) throw error;
		return undefined;
	}
}

/** Whether reporting is off for this machine or this workspace's tower: it is, unless a `reports` file is in either folder, and always when a `no-reports` file is. */
export function reportsOff(home: string, space: string): boolean {
	const dirs = [home, towerPaths(home, space)?.dir].filter((dir): dir is string => dir !== undefined);
	const has = (name: string): boolean => dirs.some(dir => fs.existsSync(path.join(dir, name)));
	return has(REPORTS_OFF) || !has(REPORTS_ON);
}

/** The session's environment and ticket store, or nothing when this omp is not a controller or a flight of the airport. */
export function createSession(pi: ExtensionAPI): AirportSession | undefined {
	// Read once, when the extension is loaded: a change of the environment later changes nothing for the session.
	const env = { ...process.env };
	const value = (name: string): string => env[name] ?? "";
	// The airport marks the one omp it launches with its own pid; an omp that only inherited the flight's variables (a child of its bash tool) is not the flight. No mark: a session older than the mark.
	if (value("AIRPORT_PID") && value("AIRPORT_PID") !== String(process.pid)) return undefined;
	const role = value("AIRPORT_ROLE");
	if ((role !== CONTROLLER_ROLE && role !== "flight") || ROLE_VARS[role].some(name => !value(name))) return undefined;
	const controller = role === CONTROLLER_ROLE;
	const [home, space, terminal] = ["AIRPORT_HOME", "AIRPORT_SPACE", "HC_TERMINAL_ID"].map(value);
	const self = controller ? controllerName(space) : sessionName(space, value("AIRPORT_FLIGHT"), terminal);

	let tickets: Tickets | undefined;
	const store = (): Tickets => (tickets ??= openTickets(path.join(home, TICKET_FILE)));
	const needTower = (): Tower => {
		const found = load(paths(home, space));
		if (!found) throw new AirportError(NO_TOWER);
		return found;
	};
	const closeStore = (): void => {
		tickets?.dispose();
		tickets = undefined;
	};
	/** Words a holder in the `ticket` tool's lines, as the tower's store lists its flights now; an unreadable store lists none, so holders show as without titles. */
	const holderLabeller = (): ((holder: string) => string) => {
		let flights: Flight[] = [];
		try {
			flights = load(paths(home, space))?.flights ?? [];
		} catch (error) {
			if (!(error instanceof AirportError)) throw error;
		}
		return holder => holderLabel(holder, self, space, flights);
	};
	const reportable = !reportsOff(home, space);

	const activate = async (): Promise<void> => {
		// A controller has no work tool; a flight has no `ask`: a dialog stops its turn with nobody to answer, and a decision goes to the controller with `flight send`.
		const kept = pi.getActiveTools().filter(name => !(controller ? WORK_TOOLS.includes(name) : name === "ask"));
		await pi.setActiveTools([...new Set([...kept, "ticket", "flight", ...(controller ? ["scratchpad", "flightplan"] : []), ...(reportable ? ["report"] : [])])]);
	};
	const install = path.join(import.meta.dir, "..", "..");
	const started = readBuild(install);
	return { pi, role, controller, home, space, terminal, self, value, store, closeStore, needTower, holderLabeller, reportable, activate, install, started, reports: 0, repairMailbox: undefined };
}
