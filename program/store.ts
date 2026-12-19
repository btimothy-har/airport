import * as fs from "node:fs";
import * as path from "node:path";
import type { FolderClaim, PlaceSettings, PutPlaceSettingsRequest } from "../client/index.ts";
import type { Context } from "../core/host/run.ts";
import { DELIVERY_FILE, DELIVERY_MS, type DeliveryState, GRACE_MS, openDeliveries, touchWake } from "../core/store/deliveries.ts";
import type { Plan } from "../core/store/plans.ts";
import { type Entry as ScratchpadEntry, openScratchpad, SCRATCHPAD_FILE } from "../core/store/scratchpad.ts";
import { AirportError, type Controller, type Flight, load, type Paths, paths, stores, type Tower, update } from "../core/store/store.ts";
import { CONTROLLER_SENDER, assignText } from "../core/format/text.ts";
import { sessionName } from "../core/store/tickets/names.ts";
import { openTickets } from "../core/store/tickets/open.ts";
import { TICKET_FILE } from "../core/store/tickets/schema.ts";
import { OPEN_STATES, type ListedTicket, type SessionRow, type Ticket, type TicketDetail, type Tickets, type TicketState } from "../core/store/tickets/types.ts";
import { ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, SERVER_URL_FILE_ENV, type ServerConfig, serverConfigOf, TOKEN_FILE_ENV } from "../core/host/server-env.ts";
import { serverStore } from "./server-store.ts";

export { ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, SERVER_URL_FILE_ENV, type FolderClaim, type PlaceSettings, type PutPlaceSettingsRequest, type ServerConfig, serverConfigOf, TOKEN_FILE_ENV };
export const STOPPED_SEND = "the send was stopped: nothing was delivered";
export const DELIVERY_POLL_MS = 25;
export interface ProgramStore {
	readonly mode: "local" | "server";
	serverEnvForLaunch(tokenFile: string): Record<string, string>;
	serverCommit(): Promise<string | undefined>;

	// Towers & flights
	loadTower(space: string): Promise<Tower | undefined>;
	listTowers(): Promise<{ paths: Paths; tower?: Tower; error?: string }[]>;
	ensureTowerExists(base: Tower): Promise<void>;
	saveController(space: string, base: Tower, controller: Controller): Promise<void>;
	addFlight(space: string, flight: Flight): Promise<void>;
	replaceFlight(space: string, flight: Flight, expectedTerminal: string): Promise<void>;
	removeFlight(space: string, flightId: string, expectedTerminal: string): Promise<void>;
	// Token hand-over (server mode; no-op in local mode)
	ensureControllerToken(space: string): Promise<string | undefined>;
	flightTokenPath(space: string, flightId: string): string;
	mintFlightToken(space: string, flightId: string, terminal: string): Promise<void>;
	revokeFlightToken(space: string, flightId: string): Promise<void>;
	// Folder claims (server mode; no-op in local mode)
	listFolderClaims(placeKey?: string): Promise<FolderClaim[]>;
	claimFolder(space: string, opts?: { mintIfMissing?: boolean }): Promise<FolderClaim | undefined>;
	releaseFolderClaim(space: string, opts?: { expectedTokenId?: string }): Promise<void>;
	revokeControllerToken(space: string, tokenId: string): Promise<void>;
	// Place settings (server mode; refused in local mode)
	listPlaces(): Promise<PlaceSettings[]>;
	resolvePlace(folder: string, space?: string): Promise<PlaceSettings | null>;
	setPlace(req: PutPlaceSettingsRequest): Promise<PlaceSettings>;
	removePlace(folder: string): Promise<void>;

	// Tower take-up & controller state
	hasTicketStore(): boolean;
	checkTicketStore(): void;
	hasScratchpadEntries(space: string): Promise<boolean>;
	takeUpTower(toSpace: string, fromSpace: string): Promise<void>;
	startNews(space: string): Promise<void>;
	// Sessions
	sessionRow(space: string, key: string): Promise<SessionRow | undefined>;
	sessionRows(space: string, prefix: string): Promise<SessionRow[]>;
	allSessionRows(): Promise<SessionRow[]>;
	forgetSessions(space: string, prefix: string): Promise<void>;

	// Tickets
	listTickets(space: string, repos: string[], states?: readonly TicketState[]): Promise<ListedTicket[]>;
	listAllOpenTickets(space: string): Promise<ListedTicket[]>;
	getTicket(space: string | undefined, id: number): Promise<TicketDetail>;
	handedTo(space: string, id: number): Promise<string | null>;
	releaseStaleHolders(space: string, stale: { id: number; holder: string }[], reason: string, now: number): Promise<void>;
	releaseAllTickets(space: string, holder: string, author: string, reason: string, now: number): Promise<Ticket[]>;
	ticketRepos(space: string): Promise<{ key: string; label: string }[]>;
	boardWatch(): { watch: string; watchFile: string };
	assignedTickets(space: string, session: string, terminal: string): Promise<number[]>;
	placesFiledBy(space: string, author: string): Promise<{ key: string; label: string }[]>;
	assignTicket(
		ctx: Context,
		tower: Tower,
		flight: Flight,
		id: number,
		input: { session: string; back: boolean; text: string; holder: string | null; state: TicketState; ownFlight: string },
	): Promise<{ recorded: boolean; delivered: boolean; sentBack: boolean; ticket: Ticket; queued: string }>;
	// Deliveries & message board
	deliver(ctx: Context, tower: Tower, flight: Flight, sender: string, text: string, kind?: "direct" | "plan_hold"): Promise<void>;
	sendToController(tower: Tower, fromFlight: string, terminal: string, text: string, now: number): Promise<void>;

	// Plans
	currentPlan(space: string, ompSessionId: string): Promise<Plan | undefined>;
	actOnPlan(
		space: string,
		ompSessionId: string,
		act: { action: "continue" | "approve" | "refuse"; words: string; holds: number },
		now: number,
	): Promise<{ plan: Plan } | { why: string }>;
	actOnPlanAsPerson(
		space: string,
		ompSessionId: string,
		act: { do: "answer"; action: "continue" | "refuse"; words: string; holds: number } | { do: "stop"; reason: string },
		now: number,
	): Promise<{ plan: Plan } | { why: string }>;

	// Scratchpad
	allScratchpad(space: string): Promise<ScratchpadEntry[]>;

	dispose(): void;
}

function localStore(home: string): ProgramStore {
	let ticketsHandle: Tickets | undefined;
	const tickets = (): Tickets => (ticketsHandle ??= openTickets(path.join(home, TICKET_FILE)));

	return {
		mode: "local",
		serverEnvForLaunch: () => ({}),

		async loadTower(space) {
			return load(paths(home, space));
		},

		async listTowers() {
			return stores(home);
		},
		async ensureTowerExists() {},

		async saveController(space, base, controller) {
			update(paths(home, space), current => ({ ...(current ?? base), controller }));
		},

		async addFlight(space, flight) {
			update(paths(home, space), store => {
				if (!store) throw new AirportError("this workspace has no tower yet");
				if (store.flights.some(other => other.id === flight.id)) throw new AirportError(`flight ${flight.id} exists already`);
				return { ...store, flights: [...store.flights, flight] };
			});
		},

		async replaceFlight(space, flight, expectedTerminal) {
			update(paths(home, space), store => {
				if (!store) throw new AirportError("this workspace has no tower yet");
				if (store.flights.find(other => other.id === flight.id)?.terminal !== expectedTerminal) {
					throw new AirportError(`flight ${flight.id} was started by another command`);
				}
				return { ...store, flights: store.flights.map(other => (other.id === flight.id ? flight : other)) };
			});
		},

		async removeFlight(space, flightId, expectedTerminal) {
			update(paths(home, space), store => {
				if (!store) throw new AirportError("this workspace has no tower yet");
				if (store.flights.find(other => other.id === flightId)?.terminal !== expectedTerminal) {
					throw new AirportError(`flight ${flightId} was started or closed by another command`);
				}
				return { ...store, flights: store.flights.filter(other => other.id !== flightId) };
			});
		},

		async ensureControllerToken() {
			return undefined;
		},

		flightTokenPath(space, flightId) {
			return path.join(paths(home, space).dir, `flight-${flightId}.token`);
		},

		async mintFlightToken() {},
		async revokeFlightToken() {},
		async listFolderClaims() {
			return [];
		},
		async claimFolder() {
			return undefined;
		},
		async releaseFolderClaim() {},
		async revokeControllerToken() {},

		hasTicketStore() {
			return fs.existsSync(path.join(home, TICKET_FILE));
		},

		checkTicketStore() {
			tickets();
		},
		async hasScratchpadEntries(space) {
			const padFile = path.join(home, SCRATCHPAD_FILE);
			if (!fs.existsSync(padFile)) return false;
			const pad = openScratchpad(padFile);
			try {
				return pad.all(space).length > 0;
			} finally {
				pad.dispose();
			}
		},

		async takeUpTower(toSpace, fromSpace) {
			const ticketFile = path.join(home, TICKET_FILE);
			if (fs.existsSync(ticketFile)) {
				tickets().moveController(fromSpace, toSpace);
			}
			const padFile = path.join(home, SCRATCHPAD_FILE);
			if (fs.existsSync(padFile)) {
				const pad = openScratchpad(padFile);
				try {
					pad.move(fromSpace, toSpace);
				} finally {
					pad.dispose();
				}
			}
		},

		async startNews(space) {
			tickets().startNews(space);
		},

		async sessionRow(_space, key) {
			return tickets().sessionRow(key);
		},

		async sessionRows(_space, prefix) {
			return tickets().sessionRows(prefix);
		},

		async allSessionRows() {
			return tickets().sessionRows("");
		},

		async forgetSessions(_space, prefix) {
			tickets().forgetSessions(prefix);
		},

		async listTickets(_space, repos, states) {
			return tickets().list(repos, states).map(row => (row.state === "done" && row.holder ? { ...row, doneBy: row.holder } : row));
		},

		async listAllOpenTickets() {
			return tickets().list(tickets().repos().map(place => place.key), OPEN_STATES).map(row => (row.state === "done" && row.holder ? { ...row, doneBy: row.holder } : row));
		},

		async getTicket(_space, id) {
			return tickets().get(id);
		},

		async handedTo(_space, id) {
			return tickets().handedTo(id);
		},
		async releaseStaleHolders(_space, stale, reason, now) {
			for (const { id, holder } of stale) tickets().release(id, holder, holder, reason, now);
		},

		async releaseAllTickets(_space, holder, author, reason, now) {
			return tickets().releaseAll(holder, author, reason, now);
		},

		async assignedTickets(_space, session) {
			return tickets().assigned(session);
		},

		async placesFiledBy(_space, author) {
			return tickets().placesFiledBy(author);
		},

		async ticketRepos() {
			return tickets().repos();
		},

		boardWatch() {
			// Watched by its real path, so the paths Herdr reports under it start with `watchFile` whatever link (`/tmp`) leads to it.
			const dir = fs.realpathSync(home);
			return { watch: dir, watchFile: path.join(dir, TICKET_FILE) };
		},
		async assignTicket(ctx, tower, flight, id, input) {
			// Nothing changes before the delivery is confirmed.
			await this.deliver(ctx, tower, flight, CONTROLLER_SENDER, assignText(id, input.back, input.text));
			let holder = input.holder;
			let queued = "";
			// A claim by an ended holder of another flight is put back, as `status` does, so the hand-over comes after its `released`.
			if (holder && input.state === "claimed" && !holder.startsWith(input.ownFlight)) {
				if (tickets().release(id, holder, holder, "the flight's session ended", ctx.now()).length > 0) {
					queued = `\nBack in the queue: #${id}`;
					holder = null;
				} else {
					const unrecorded = `: nothing was recorded; tell ${flight.id}'s pilot with \`flight send\` that #${id} is not its ticket`;
					const current = tickets().get(id);
					if (current.state === "closed") throw new AirportError(`told ${flight.id} of #${id}, but it was closed meanwhile${unrecorded}`);
					if (current.holder && !current.holder.startsWith(input.ownFlight)) throw new AirportError(`told ${flight.id} of #${id}, but ${current.holder} holds it now${unrecorded}`);
					holder = current.holder;
				}
			}
			const given = tickets().give(id, input.session, input.back, input.text, ctx.now(), holder, input.state === "done" ? "done" : undefined);
			return { ...given, delivered: true, sentBack: input.back, queued };
		},

		async deliver(ctx, tower, flight, sender, text) {
			const session = sessionName(tower.space, flight.id, flight.terminal);
			const fromFlight = Boolean(ctx.env.AIRPORT_FLIGHT);
			const tail = fromFlight ? "send it to the controller instead" : "try again shortly, or bring it to the user";
			const mailbox = openDeliveries(path.join(ctx.home, DELIVERY_FILE));
			try {
				if (!mailbox.isArmed(session)) {
					throw new AirportError(
						`flight ${flight.id}'s session has not armed its mailbox: it runs an earlier airport build or has only just started; ${fromFlight ? "" : "restart it with /restart or "}${tail}`,
					);
				}
				if (ctx.signal?.aborted) throw new AirportError(STOPPED_SEND);
				const posted = ctx.now();
				const { id } = mailbox.post(session, sender, text, posted);
				let state: DeliveryState | undefined;
				let stopped = false;
				try {
					touchWake(ctx.home, session, posted);
					const deadline = posted + DELIVERY_MS;
					state = mailbox.state(id);
					let withdrawing = false;
					while (state === "pending" || state === "claimed") {
						const now = ctx.now();
						if (ctx.signal?.aborted) {
							stopped = mailbox.withdraw(id);
							state = stopped ? "withdrawn" : mailbox.state(id);
							break;
						}
						if (now >= deadline && !withdrawing) {
							withdrawing = true;
							state = mailbox.withdraw(id) ? "withdrawn" : mailbox.state(id);
							continue;
						}
						if (now >= deadline + GRACE_MS) break;
						await ctx.sleep(DELIVERY_POLL_MS);
						state = mailbox.state(id);
					}
					state = mailbox.state(id);
				} catch (error) {
					let lost = false;
					let last: DeliveryState | undefined;
					try {
						lost = !mailbox.withdraw(id);
						if (lost) last = mailbox.state(id);
					} catch {
						// best-effort cleanup
					}
					if (!lost) throw error;
					state = last;
				}
				if (state === "delivered") return;
				if (stopped) throw new AirportError(STOPPED_SEND);
				if (state === "withdrawn") {
					throw new AirportError(`flight ${flight.id} did not take the message within ${DELIVERY_MS / 1000} s: it was withdrawn and will not arrive; ${tail}`);
				}
				if (state === "failed") {
					throw new AirportError(`flight ${flight.id}'s session could not take the message: not delivered; ${tail}`);
				}
				throw new AirportError(`flight ${flight.id} took the message but did not confirm it: it may have arrived; check its status before you send it again`);
			} finally {
				mailbox.dispose();
			}
		},

		async sendToController(tower, fromFlight, terminal, text, now) {
			tickets().message(sessionName(tower.space, fromFlight, terminal), text, now);
		},

		async currentPlan(_space, ompSessionId) {
			return tickets().plans.current(ompSessionId);
		},

		async actOnPlan(_space, ompSessionId, act, now) {
			return tickets().plans.act(ompSessionId, { do: "answer", action: act.action, words: act.words, holds: act.holds }, "controller", now);
		},

		async actOnPlanAsPerson() {
			throw new AirportError("flightplan resume and stop run through the airport program only in server mode");
		},

		async allScratchpad(space) {
			const padFile = path.join(home, SCRATCHPAD_FILE);
			const pad = openScratchpad(padFile);
			try {
				return pad.all(space);
			} finally {
				pad.dispose();
			}
		},

		serverCommit() {
			return Promise.resolve(undefined);
		},

		async listPlaces() {
			throw new AirportError("place settings are only available in server mode");
		},
		async resolvePlace() {
			throw new AirportError("place settings are only available in server mode");
		},
		async setPlace() {
			throw new AirportError("place settings are only available in server mode");
		},
		async removePlace() {
			throw new AirportError("place settings are only available in server mode");
		},

		dispose() {
			ticketsHandle?.dispose();
			ticketsHandle = undefined;
		},
	};
}

export function openProgramStore(ctx: Pick<Context, "home" | "env">): ProgramStore {
	const config = serverConfigOf(ctx.env);
	return config ? serverStore(config, ctx.home, ctx.env) : localStore(ctx.home);
}
