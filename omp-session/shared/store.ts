/**
 * The session-side store seam (`SessionStore`): every store operation `omp-session/` performs, backed either by the local
 * SQLite/JSON files in `core/store/` or by the Rust server through `client/`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type {
	AckMode,
	CreateMessageBoardTopicRequest,
	Delivery,
	EventStream,
	EventStreamOptions,
	MessageBoardPost,
	MessageBoardTopicSummary,
	MessageBoardTopicView,
	PostMessageBoardMessageRequest,
} from "../../client/index.ts";
import { serverConfigOf } from "../../core/host/server-env.ts";
import { DeliveryError } from "../../core/store/deliveries.ts";
import type { Act, FileInput, Plan, Who } from "../../core/store/plans.ts";
import { type Entry as PadEntry, type Found, openScratchpad, SCRATCHPAD_FILE, type Scratchpad } from "../../core/store/scratchpad.ts";
import { AirportError, type Condition, load, type Paths, paths, type Tower } from "../../core/store/store.ts";
import { mayTake } from "../../core/store/tickets/names.ts";
import { openTickets } from "../../core/store/tickets/open.ts";
import { TICKET_FILE } from "../../core/store/tickets/schema.ts";
import {
	type CloseReason,
	type FileTicketInput,
	type Label,
	type LabelColour,
	type LabelInUse,
	type ListedTicket,
	type LogEntry,
	type Message,
	type Note,
	type SessionRow,
	type Ticket,
	type TicketDetail,
	TicketError,
	type Tickets,
	type TicketState,
	type WaitRef,
} from "../../core/store/tickets/types.ts";
import { serverSessionStore } from "./server/index.ts";

export const NO_TOWER = "this workspace has no tower yet";
/** The files in the state folder (the machine) or a workspace's folder (its tower) that switch reporting on and off. `no-reports` beats `reports`, so a workspace can stay off under a machine that is on. */
const REPORTS_ON = "reports";
const REPORTS_OFF = "no-reports";

export interface ReadCondition {
	flight_terminal: string;
	condition: Condition;
	hold_number?: number | null;
}

export interface SessionNews {
	entries: (LogEntry & { id: number })[];
	/** Unread pilot messages (local `messages` or server board `posts`). */
	posts: (Message & { id: number })[];
	cursor: number;
	post_cursor: number;
	conditions: ReadCondition[];
}

export interface MarkReadInput {
	cursor: number;
	post_cursor: number;
	conditions: ReadCondition[];
}

export type DeliveryStreamOptions = Pick<EventStreamOptions, "lastEventId" | "onEvent" | "onResync" | "onError">;

export interface SessionStoreOptions {
	/** Request deadline in milliseconds for server-mode HTTP calls (defaults to `DEFAULT_REQUEST_TIMEOUT_MS`). */
	timeoutMs?: number;
}

export interface SessionStore {
	readonly mode: "local" | "server";

	// Towers & sessions
	loadTower(space: string): Promise<Tower | undefined>;
	needTower(space: string): Promise<Tower>;
	reportsOff(space: string): Promise<boolean>;
	registerSession(space: string, row: { key: string; terminal: string }): Promise<void>;
	placeSession(space: string, key: string, terminal: string, worktree: string): Promise<void>;
	identifySession(space: string, key: string, terminal: string, omp: string): Promise<void>;
	sessionRow(space: string, key: string): Promise<SessionRow | undefined>;
	claimFolder(space: string): Promise<void>;
	releaseFolderClaim(space: string): Promise<void>;
	serverCommit(): Promise<string | undefined>;

	// Plans (`now` is local-store only; the server stamps times itself)
	planCurrent(space: string, ompSessionId: string): Promise<Plan | undefined>;
	planFile(space: string, ompSessionId: string, input: FileInput, now: number): Promise<{ plan: Plan } | { why: string }>;
	planAct(space: string, ompSessionId: string, act: Act, who: Who, now: number): Promise<{ plan: Plan } | { why: string }>;

	// Scratchpad (`now` is local-store only; the server stamps times itself)
	writeScratchpad(space: string, text: string, standingRule: boolean, now: number, evidence?: string): Promise<PadEntry>;
	findScratchpad(space: string, query: { text?: string; standingRule?: boolean; struck?: boolean; limit?: number }): Promise<Found>;
	getScratchpad(space: string, ids: number[]): Promise<PadEntry[]>;
	strikeScratchpad(space: string, id: number, reason: string, now: number): Promise<PadEntry>;
	allScratchpad(space: string): Promise<PadEntry[]>;

	// Deliveries
	listPendingDeliveries(terminalKey: string): Promise<Delivery[]>;
	claimDelivery(deliveryId: number): Promise<Delivery>;
	ackDelivery(deliveryId: number, mode: AckMode): Promise<Delivery>;
	subscribeDeliveries(towerId: string, options: DeliveryStreamOptions): Promise<EventStream>;

	// Tickets (`now` and `by` are local-store only; `explicitBranch` is read by both backends; `text` on claim/ready/close is recorded only in server mode; `blockTicket` refuses in local mode; `readyTickets`'s `repo` is local-only)
	listTickets(space: string, repos: string[], states?: readonly TicketState[]): Promise<ListedTicket[]>;
	getTicket(space: string, id: number): Promise<TicketDetail>;
	fileTicket(space: string, input: FileTicketInput, now: number): Promise<Ticket>;
	claimTicket(space: string, id: number, by: string, now: number, text?: string): Promise<Ticket>;
	blockTicket(space: string, id: number, by: string, text: string, branch: string | undefined, now: number): Promise<Ticket>;
	noteTicket(space: string, id: number, by: string, text: string, now: number, branch?: string, explicitBranch?: boolean): Promise<Note>;
	doneTickets(space: string, ids: number[], by: string, text: string, opts: { pull?: string; branch?: string }, now: number): Promise<Ticket[]>;
	releaseTicket(space: string, id: number, by: string, text: string, branch: string | undefined, now: number, explicitBranch: boolean): Promise<Ticket>;
	readyTickets(space: string, repo: string, ids: number[], by: string, now: number, text?: string): Promise<Ticket[]>;
	underTickets(space: string, ids: number[], parent: number | null, now: number): Promise<Ticket[]>;
	afterTicket(space: string, id: number, after: number[], now: number): Promise<WaitRef[]>;
	labelTicket(space: string, id: number, labels: string[], now: number): Promise<Label[]>;
	colourLabel(space: string, name: string, colour: LabelColour): Promise<Label>;
	closeTicket(space: string, id: number, by: string, as: CloseReason, now: number, text?: string): Promise<Ticket>;
	labelsInUse(space: string, repos: readonly string[]): Promise<LabelInUse[]>;
	placesFiledBy(space: string, author: string): Promise<{ key: string; label: string }[]>;

	// News & controller state (`repos` is local-store only; the server reads the tower's place)
	news(space: string, repos: string[]): Promise<SessionNews>;
	readConditions(space: string): Promise<ReadCondition[]>;
	markRead(space: string, input: MarkReadInput): Promise<void>;
	forgetConditions(space: string, cleared: ReadCondition[]): Promise<void>;
	watch(space: string): Promise<number>;
	setWatch(space: string, seconds: number): Promise<void>;

	// Message board (server mode only)
	listBoardTopics(space: string, ticketId?: number): Promise<MessageBoardTopicSummary[]>;
	createBoardTopic(space: string, req: CreateMessageBoardTopicRequest): Promise<MessageBoardTopicView>;
	getBoardTopic(topicId: number): Promise<MessageBoardTopicView>;
	postBoardMessage(topicId: number, req: PostMessageBoardMessageRequest): Promise<MessageBoardPost>;
	subscribeBoardTopic(topicId: number): Promise<void>;
	unsubscribeBoardTopic(topicId: number): Promise<void>;

	dispose(): void;
}

/** The workspace's folders in the state folder; undefined for a workspace id the store refuses, which has none. */
function towerPaths(home: string, space: string): Paths | undefined {
	try {
		return paths(home, space);
	} catch (error) {
		if (!(error instanceof AirportError)) throw error;
		return undefined;
	}
}

/** Whether reporting is off for this machine or this workspace's tower in local mode: it is, unless a `reports` file is in either folder, and always when a `no-reports` file is. */
export function localReportsOff(home: string, space: string): boolean {
	const dirs = [home, towerPaths(home, space)?.dir].filter((dir): dir is string => dir !== undefined);
	const has = (name: string): boolean => dirs.some(dir => fs.existsSync(path.join(dir, name)));
	return has(REPORTS_OFF) || !has(REPORTS_ON);
}

function parseShownCondition(flightTerminal: string, shown: string): ReadCondition {
	const held = /^held (\d+)$/.exec(shown);
	return held ? { flight_terminal: flightTerminal, condition: "held", hold_number: Number(held[1]) } : { flight_terminal: flightTerminal, condition: shown as Condition };
}

function formatShownCondition(entry: ReadCondition): string {
	return entry.hold_number !== undefined && entry.hold_number !== null ? `${entry.condition} ${entry.hold_number}` : entry.condition;
}

function toConditionMap(entries: readonly ReadCondition[]): Map<string, string> {
	return new Map(entries.map(entry => [entry.flight_terminal, formatShownCondition(entry)]));
}

export function localSessionStore(home: string): SessionStore {
	let ticketsHandle: Tickets | undefined;
	let padHandle: Scratchpad | undefined;
	const tickets = (): Tickets => (ticketsHandle ??= openTickets(path.join(home, TICKET_FILE)));
	const pad = (): Scratchpad => (padHandle ??= openScratchpad(path.join(home, SCRATCHPAD_FILE)));
	const needTowerSync = (space: string): Tower => {
		const found = load(paths(home, space));
		if (!found) throw new AirportError(NO_TOWER);
		return found;
	};
	const readConditionsSync = (space: string): ReadCondition[] =>
		[...tickets().readConditions(space)].map(([flightTerminal, shown]) => parseShownCondition(flightTerminal, shown));

	return {
		mode: "local",

		async loadTower(space) {
			return load(paths(home, space));
		},
		async needTower(space) {
			return needTowerSync(space);
		},
		async reportsOff(space) {
			return localReportsOff(home, space);
		},
		async registerSession(_space, row) {
			tickets().register(row);
		},
		async placeSession(_space, key, terminal, worktree) {
			tickets().place(key, terminal, worktree);
		},
		async identifySession(_space, key, terminal, omp) {
			tickets().identify(key, terminal, omp);
		},
		async sessionRow(_space, key) {
			return tickets().sessionRow(key);
		},
		async claimFolder() {},
		async releaseFolderClaim() {},

		async planCurrent(_space, ompSessionId) {
			return tickets().plans.current(ompSessionId);
		},
		async planFile(_space, ompSessionId, input, now) {
			return tickets().plans.file(ompSessionId, input, now);
		},
		async planAct(_space, ompSessionId, act, who, now) {
			return tickets().plans.act(ompSessionId, act, who, now);
		},

		async writeScratchpad(space, text, standingRule, now, evidence) {
			return pad().write(space, text, standingRule, now, evidence);
		},
		async findScratchpad(space, query) {
			return pad().find(space, query);
		},
		async getScratchpad(space, ids) {
			return pad().get(space, ids);
		},
		async strikeScratchpad(space, id, reason, now) {
			return pad().strike(space, id, reason, now);
		},
		async allScratchpad(space) {
			return pad().all(space);
		},

		async listPendingDeliveries() {
			throw new DeliveryError("server deliveries are only available in server mode");
		},
		async claimDelivery() {
			throw new DeliveryError("server deliveries are only available in server mode");
		},
		async ackDelivery() {
			throw new DeliveryError("server deliveries are only available in server mode");
		},
		async subscribeDeliveries() {
			throw new DeliveryError("server deliveries are only available in server mode");
		},

		async listTickets(_space, repos, states) {
			return tickets().list(repos, states);
		},
		async getTicket(_space, id) {
			return tickets().get(id);
		},
		async fileTicket(_space, input, now) {
			return tickets().file(input, now);
		},
		async claimTicket(space, id, by, now) {
			return tickets().claim(id, by, now, other => mayTake(by, other, needTowerSync(space).flights.map(found => found.id)));
		},
		async blockTicket() {
			throw new TicketError("block is only available in server mode");
		},
		async noteTicket(_space, id, by, text, now, branch, explicitBranch) {
			return tickets().note(id, by, text, now, branch, explicitBranch);
		},
		async doneTickets(_space, ids, by, text, opts, now) {
			return tickets().done(ids, by, text, opts, now);
		},
		async releaseTicket(_space, id, by, text, branch, now, explicitBranch) {
			return tickets().letGo(id, by, text, branch, now, explicitBranch);
		},
		async readyTickets(_space, repo, ids, by, now) {
			return tickets().ready(repo, ids, by, now);
		},
		async underTickets(_space, ids, parent, now) {
			return tickets().under(ids, parent, now);
		},
		async afterTicket(_space, id, after, now) {
			return tickets().after(id, after, now);
		},
		async labelTicket(_space, id, labels, now) {
			return tickets().label(id, labels, now);
		},
		async colourLabel(_space, name, colour) {
			return tickets().colour(name, colour);
		},
		async closeTicket(_space, id, by, as, now) {
			return tickets().closeTicket(id, by, as, now);
		},
		async labelsInUse(_space, repos) {
			return tickets().labelsInUse(repos);
		},
		async placesFiledBy(_space, author) {
			return tickets().placesFiledBy(author);
		},

		async news(space, repos) {
			const res = tickets().news(space, repos);
			return {
				entries: res.entries,
				posts: res.messages,
				cursor: res.cursor.log,
				post_cursor: res.cursor.messages,
				conditions: readConditionsSync(space),
			};
		},
		async readConditions(space) {
			return readConditionsSync(space);
		},
		async markRead(space, input) {
			tickets().markRead(space, { log: input.cursor, messages: input.post_cursor }, toConditionMap(input.conditions));
		},
		async forgetConditions(space, cleared) {
			tickets().forgetConditions(space, toConditionMap(cleared));
		},
		async watch(space) {
			return tickets().watch(space);
		},
		async setWatch(space, seconds) {
			tickets().setWatch(space, seconds);
		},

		async listBoardTopics() {
			throw new AirportError("the message board is only available in server mode");
		},
		async createBoardTopic() {
			throw new AirportError("the message board is only available in server mode");
		},
		async getBoardTopic() {
			throw new AirportError("the message board is only available in server mode");
		},
		async postBoardMessage() {
			throw new AirportError("the message board is only available in server mode");
		},
		async subscribeBoardTopic() {
			throw new AirportError("the message board is only available in server mode");
		},
		async unsubscribeBoardTopic() {
			throw new AirportError("the message board is only available in server mode");
		},

		serverCommit() {
			return Promise.resolve(undefined);
		},
		dispose() {
			ticketsHandle?.dispose();
			ticketsHandle = undefined;
			padHandle?.dispose();
			padHandle = undefined;
		},
	};
}

/** Opens the session store from the environment read once: server mode when `AIRPORT_SERVER_URL` or `AIRPORT_SERVER_URL_FILE` is set, else local files under `home`. */
export function openSessionStore(env: NodeJS.ProcessEnv, home: string, options?: SessionStoreOptions): SessionStore {
	const config = serverConfigOf(env);
	return config ? serverSessionStore(config, options) : localSessionStore(home);
}
