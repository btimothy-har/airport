/**
 * What the airport's omp extension knows of the session it is loaded into: its role, its place and its ticket store, which each part of the extension takes.
 */
import { randomBytes } from "node:crypto";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readBuild, type Build } from "../../core/host/build.ts";
import { type Tower, AirportError, type Flight } from "../../core/store/store.ts";
import { CONTROLLER_ROLE } from "../../core/format/text.ts";
import { controllerName, sessionName } from "../../core/store/tickets/names.ts";
import { holderLabel, type TicketHolder } from "./ticket-text.ts";
import { openSessionStore, type SessionStore } from "./store.ts";
/** Tools that change files or run a change in the controller's own session; `ask`, whose open dialog holds back every later update; and `wait`, which holds a controller's turn open and keeps the tower's updates out. A flight keeps `wait`. */
const WORK_TOOLS = ["edit", "write", "ast_edit", "eval", "checkpoint", "rewind", "ask", "wait"];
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
	/** Process-scoped run id registered with the server and bound to SSE. */
	runId: string;
	/** Server-assigned flight id for a flight session (`AIRPORT_FLIGHT_ID`). */
	flightId?: string;
	/** Server-assigned agent id returned by session registration. */
	agentId?: string;
	/** Server-assigned session row id returned by session registration (distinct from `runId`; changes on conversation switch). */
	sessionId?: string;
	value: (name: string) => string;
	store: SessionStore;
	needTower: () => Promise<Tower>;
	/** Words a holder in the `ticket` tool's lines, as the tower's store lists its flights now; an unreadable store lists none, so holders show as without titles. */
	holderLabeller: () => Promise<(ticket: TicketHolder) => string>;
	activate: () => Promise<void>;
	install: string;
	started: Build | undefined;
	/** Reports started in this conversation; `/new` starts another. */
	reports: number;
	/** What the 60 s tick does besides the version check: a flight's mailbox reopens the delivery event stream from its last event id and drains. It never throws. */
	repairMailbox: (() => void) | undefined;
}

/** Generates a fresh process/run identifier matching the server's `run_<16 hex>` format. */
export const newRunId = (): string => `run_${randomBytes(8).toString("hex")}`;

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
	const flightId = controller ? undefined : value("AIRPORT_FLIGHT_ID") || undefined;
	const runId = /^run_[0-9a-f]{16}$/.test(value("AIRPORT_RUN_ID")) ? value("AIRPORT_RUN_ID") : newRunId();
	const store = openSessionStore(env);
	const needTower = (): Promise<Tower> => store.needTower(space);
	const activate = async (): Promise<void> => {
		// A controller has no work tool; a flight has no `ask`: a dialog stops its turn with nobody to answer, and a decision goes to the controller with `flight send`.
		const allowReport = !(await store.reportsOff(space));
		const kept = pi.getActiveTools().filter(name => name !== "report" && !(controller ? WORK_TOOLS.includes(name) : name === "ask"));
		await pi.setActiveTools([...new Set([...kept, "ticket", "flight", ...(controller ? ["scratchpad", "flightplan"] : []), ...(allowReport ? ["report"] : [])])]);
	};
	const install = path.join(import.meta.dir, "..", "..");
	const started = readBuild(install);
	/** Words a holder in the `ticket` tool's lines, as the tower's store lists its flights now; an unreadable store lists none, so holders show as without titles. */
	const holderLabeller = async (): Promise<(ticket: TicketHolder) => string> => {
		let flights: Flight[] = [];
		try {
			flights = (await store.loadTower(space))?.flights ?? [];
		} catch (error) {
			if (!(error instanceof AirportError)) throw error;
		}
		return ticket => holderLabel(ticket, { flightId, agentId: session.agentId }, flights);
	};
	const session: AirportSession = { pi, role, controller, home, space, terminal, self, runId, flightId, value, store, needTower, holderLabeller, activate, install, started, reports: 0, repairMailbox: undefined };
	return session;
}
