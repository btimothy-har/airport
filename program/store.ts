import * as fs from "node:fs";
import * as path from "node:path";
import {
	type AirportClient,
	ClientError,
	createClient,
	type DeliveryKind,
	type FlightRecord,
	type ListedTicket as ServerListedTicket,
	type Plan as ServerPlan,
	readUrlFile,
	type SessionRecord,
	type Ticket as ServerTicket,
	type TicketState as ServerTicketState,
	type TicketView as ServerTicketView,
	type Tower as ServerTower,
	type WaitOutcome,
} from "../client/index.ts";
import type { Context } from "../core/host/run.ts";
import { DELIVERY_FILE, DELIVERY_MS, type DeliveryState, GRACE_MS, openDeliveries, touchWake } from "../core/store/deliveries.ts";
import type { Plan } from "../core/store/plans.ts";
import { type Entry as ScratchpadEntry, openScratchpad, SCRATCHPAD_FILE } from "../core/store/scratchpad.ts";
import { AirportError, type Controller, type Flight, load, type Paths, paths, placeOf, stores, type Tower, update } from "../core/store/store.ts";
import { controllerName, sessionName } from "../core/store/tickets/names.ts";
import { openTickets } from "../core/store/tickets/open.ts";
import { TICKET_FILE } from "../core/store/tickets/schema.ts";
import { OPEN_STATES, type ListedTicket, type LogEntry, type Note, type SessionRow, type Ticket, type Tickets, type TicketState } from "../core/store/tickets/types.ts";

export const SERVER_URL_ENV = "AIRPORT_SERVER_URL";
export const SERVER_URL_FILE_ENV = "AIRPORT_SERVER_URL_FILE";
export const TOKEN_FILE_ENV = "AIRPORT_TOKEN_FILE";
export const ADMIN_TOKEN_FILE_ENV = "AIRPORT_ADMIN_TOKEN_FILE";

const DELIVERY_POLL_MS = 25;
const STOPPED = "the send was stopped: nothing was delivered";

export interface ServerConfig {
	url?: string;
	urlFile?: string;
	tokenFile?: string;
	adminTokenFile?: string;
}

/** Reads explicit server-mode environment variables; returns undefined when server mode is not configured. Never reads AIRPORT_HOME. */
export function serverConfigOf(env: NodeJS.ProcessEnv): ServerConfig | undefined {
	const url = env[SERVER_URL_ENV]?.trim() || undefined;
	const urlFile = env[SERVER_URL_FILE_ENV]?.trim() || undefined;
	if (!url && !urlFile) return undefined;
	return {
		url,
		urlFile,
		tokenFile: env[TOKEN_FILE_ENV]?.trim() || undefined,
		adminTokenFile: env[ADMIN_TOKEN_FILE_ENV]?.trim() || undefined,
	};
}

export interface ProgramStore {
	readonly mode: "local" | "server";
	serverEnvForLaunch(tokenFile: string): Record<string, string>;

	// Towers & flights
	loadTower(space: string): Promise<Tower | undefined>;
	listTowers(): Promise<{ paths: Paths; tower?: Tower; error?: string }[]>;
	saveController(space: string, base: Tower, controller: Controller): Promise<Tower>;
	addFlight(space: string, flight: Flight): Promise<Tower>;
	replaceFlight(space: string, flight: Flight, expectedTerminal: string): Promise<Tower>;
	removeFlight(space: string, flightId: string, expectedTerminal: string): Promise<Tower>;

	// Token hand-over (server mode; no-op in local mode)
	ensureControllerToken(space: string): Promise<string | undefined>;
	flightTokenPath(space: string, flightId: string): string;
	prepareFlightToken(space: string, flightId: string): Promise<void>;
	mintFlightToken(space: string, flightId: string, terminal: string): Promise<string | undefined>;
	revokeFlightToken(space: string, flightId: string): Promise<void>;

	// Tower take-up & controller state
	hasTicketStore(): boolean;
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
	getTicket(space: string | undefined, id: number): Promise<ReturnType<Tickets["get"]>>;
	handedTo(space: string, id: number): Promise<string | null>;
	releaseTicket(space: string, id: number, holder: string, author: string, reason: string, now: number): Promise<Ticket[]>;
	releaseAllTickets(space: string, holder: string, author: string, reason: string, now: number): Promise<Ticket[]>;
	assignedTickets(space: string, session: string, terminal: string): Promise<number[]>;
	placesFiledBy(space: string, author: string): Promise<{ key: string; label: string }[]>;
	assignTicket(
		space: string,
		id: number,
		input: { session: string; terminal: string; back: boolean; text: string; seen: string | null; now: number; signal?: AbortSignal },
	): Promise<{ recorded: boolean; ticket: Ticket }>;

	// Deliveries & message board
	deliver(ctx: Context, tower: Tower, flight: Flight, sender: string, text: string, kind?: DeliveryKind): Promise<void>;
	sendToController(tower: Tower, fromFlight: string, terminal: string, text: string, now: number): Promise<void>;

	// Plans
	currentPlan(space: string, ompSessionId: string): Promise<Plan | undefined>;
	actOnPlan(
		space: string,
		ompSessionId: string,
		act: { action: "continue" | "approve" | "refuse"; words: string; holds: number },
		now: number,
	): Promise<{ plan: Plan } | { why: string }>;

	// Scratchpad
	allScratchpad(space: string): Promise<ScratchpadEntry[]>;

	dispose(): void;
}

function asAirportError(error: unknown): never {
	if (error instanceof ClientError) throw new AirportError(error.message, error.code);
	throw error;
}

function atomicSymlink(target: string, linkPath: string): void {
	fs.mkdirSync(path.dirname(linkPath), { recursive: true, mode: 0o700 });
	const tmp = `${linkPath}.tmp.${process.pid}.${Date.now()}`;
	fs.rmSync(tmp, { force: true });
	fs.symlinkSync(target, tmp);
	fs.renameSync(tmp, linkPath);
}

function toFlight(rec: FlightRecord): Flight {
	return {
		id: rec.id,
		title: rec.title,
		charter: rec.charter,
		repo: rec.repo.folder ? { key: rec.repo.key, label: rec.repo.label, main: rec.repo.main, folder: true } : { key: rec.repo.key, label: rec.repo.label, main: rec.repo.main },
		...(rec.effort ? { effort: rec.effort } : {}),
		terminal: rec.terminal,
		launched: rec.launched,
		copy: {
			path: rec.copy.path,
			branch: rec.copy.branch,
			base: rec.copy.base,
			...(rec.copy.custom ? { custom: rec.copy.custom } : {}),
		},
	};
}

function fromFlight(flight: Flight): FlightRecord {
	return {
		id: flight.id,
		title: flight.title,
		charter: flight.charter,
		repo: { key: flight.repo.key, label: flight.repo.label, main: flight.repo.main, folder: flight.repo.folder ? true : undefined },
		effort: flight.effort,
		terminal: flight.terminal,
		launched: flight.launched,
		copy: { path: flight.copy.path, branch: flight.copy.branch, base: flight.copy.base, custom: flight.copy.custom },
	};
}

function toTower(t: ServerTower, flights: FlightRecord[]): Tower {
	return {
		version: 2,
		space: t.id,
		label: t.label ?? t.repo_label ?? path.basename(t.place_path),
		folder: t.folder ?? t.place_path,
		spaceFolder: t.space_folder ?? t.place_path,
		...(t.repo ? { repo: t.repo.folder ? { key: t.repo.key, label: t.repo.label, main: t.repo.main, folder: true } : { key: t.repo.key, label: t.repo.label, main: t.repo.main } } : {}),
		...(t.controller ? { controller: { terminal: t.controller.terminal, tab: t.controller.tab, since: t.controller.since, launched: t.controller.launched } } : {}),
		flights: flights.map(toFlight),
	};
}

function toSessionRow(rec: SessionRecord): SessionRow {
	return {
		key: rec.key,
		terminal: rec.terminal,
		worktree: rec.worktree ?? null,
		...(rec.omp_session_id ? { omp: rec.omp_session_id } : {}),
	};
}

function toLocalTicketState(state: ServerTicketState): TicketState {
	return state === "blocked" ? "claimed" : state;
}

function toTicket(t: ServerTicket): Ticket {
	return {
		id: t.id,
		repo: t.place_key,
		repoLabel: t.place_label,
		title: t.title,
		body: t.body,
		state: toLocalTicketState(t.state),
		rank: t.rank ?? null,
		filedBy: t.filed_by,
		holder: t.holder ?? null,
		claimedAt: t.claimed_at ?? null,
		branch: t.branch ?? null,
		pull: t.pull ?? null,
		closedAs: t.closed_as ?? null,
		...(t.parent !== undefined && t.parent !== null ? { parent: t.parent } : {}),
		created: t.created_at,
		updated: t.updated_at,
	};
}

function toListedTicket(item: ServerListedTicket): ListedTicket {
	const ticket = toTicket(item.ticket);
	const latest: ListedTicket["latest"] = item.latest_update
		? { type: "note", author: item.latest_update.author, at: item.latest_update.at }
		: { type: "log", kind: "filed", author: ticket.filedBy, text: "", at: ticket.created };
	return {
		...ticket,
		latest,
		...(item.under ? { under: item.under } : {}),
		...(item.open_waits_for.length > 0 ? { openAfter: item.open_waits_for } : {}),
		...(item.labels.length > 0 ? { labels: item.labels } : {}),
	};
}

function toTicketView(view: ServerTicketView): ReturnType<Tickets["get"]> {
	const ticket = toTicket(view.ticket);
	const notes: Note[] = view.updates.map(u => ({
		type: "note",
		id: u.id,
		ticket: u.ticket_id,
		author: u.author,
		body: u.text,
		at: u.at,
	}));
	const log: LogEntry[] = [];
	return {
		...ticket,
		notes,
		log,
		children: view.children.map(c => ({ id: c.id, state: toLocalTicketState(c.state), title: c.title })),
		...(view.parent_ref ? { above: { id: view.parent_ref.id, state: toLocalTicketState(view.parent_ref.state), title: view.parent_ref.title } } : {}),
		after: view.waits_for.map(w => ({ id: w.id, state: toLocalTicketState(w.state), title: w.title, closedAs: w.closed_as ?? null })),
		labels: view.labels,
	};
}

function toPlan(p: ServerPlan): Plan {
	return {
		id: p.id,
		session: p.omp_session_id,
		state: p.state,
		objectives: p.objectives,
		tickets: p.tickets,
		base: p.base,
		filed: p.filed,
		holds: p.holds,
		steps: p.steps.map(
			(s): Plan["steps"][number] => ({
				id: s.id,
				kind: s.kind,
				goal: s.goal,
				criteria: s.criteria,
				state: s.state,
				fails: s.fails,
				holdsAt: s.holds_at,
				checks: s.checks.map(c => ({
					n: c.n,
					started: c.started,
					commits: c.commits,
					...(c.at !== undefined && c.at !== null ? { at: c.at } : {}),
					...(c.verdict ? { verdict: c.verdict } : {}),
					...(c.explanation ? { explanation: c.explanation } : {}),
					...(c.checker ? { checker: c.checker } : {}),
					findings: c.findings,
					corrections: c.corrections,
				})),
				...(s.spec ? { spec: s.spec } : {}),
				...(s.started !== undefined && s.started !== null ? { started: s.started } : {}),
				...(s.finished !== undefined && s.finished !== null ? { finished: s.finished } : {}),
				...(s.result ? { result: s.result } : {}),
				...(s.dropped ? { dropped: s.dropped } : {}),
			}),
		),
		...(p.hold ? { hold: { reason: p.hold.reason, text: p.hold.text, since: p.hold.since, ...(p.hold.step ? { step: p.hold.step } : {}), ...(p.hold.value !== undefined && p.hold.value !== null ? { value: p.hold.value } : {}) } } : {}),
		...(p.ended ? { ended: p.ended } : {}),
		...(p.closed !== undefined && p.closed !== null ? { closed: p.closed } : {}),
		log: p.log.map(entry => ({
			seq: entry.seq,
			at: entry.at,
			who: entry.who,
			what: entry.what,
			...(entry.step ? { step: entry.step } : {}),
			text: entry.text,
		})),
	};
}

function throwForWaitOutcome(outcome: WaitOutcome | null | undefined, flightId: string, fromFlight: boolean): void {
	if (outcome === "idle_started" || outcome === "queued_aside") return;
	const tail = fromFlight ? "send it to the controller instead" : "try again shortly, or bring it to the user";
	if (outcome === "withdrawn") {
		throw new AirportError(`flight ${flightId} did not take the message within ${DELIVERY_MS / 1000} s: it was withdrawn and will not arrive; ${tail}`);
	}
	if (outcome === "failed") {
		throw new AirportError(`flight ${flightId}'s session could not take the message: not delivered; ${tail}`);
	}
	throw new AirportError(`flight ${flightId} took the message but did not confirm it: it may have arrived; check its status before you send it again`);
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

		async saveController(space, base, controller) {
			return update(paths(home, space), current => ({ ...(current ?? base), controller }));
		},

		async addFlight(space, flight) {
			return update(paths(home, space), store => {
				if (!store) throw new AirportError("this workspace has no tower yet");
				if (store.flights.some(other => other.id === flight.id)) throw new AirportError(`flight ${flight.id} exists already`);
				return { ...store, flights: [...store.flights, flight] };
			});
		},

		async replaceFlight(space, flight, expectedTerminal) {
			return update(paths(home, space), store => {
				if (!store) throw new AirportError("this workspace has no tower yet");
				if (store.flights.find(other => other.id === flight.id)?.terminal !== expectedTerminal) {
					throw new AirportError(`flight ${flight.id} was started by another command`);
				}
				return { ...store, flights: store.flights.map(other => (other.id === flight.id ? flight : other)) };
			});
		},

		async removeFlight(space, flightId, expectedTerminal) {
			return update(paths(home, space), store => {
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

		async prepareFlightToken() {},
		async mintFlightToken() {
			return undefined;
		},
		async revokeFlightToken() {},

		hasTicketStore() {
			return fs.existsSync(path.join(home, TICKET_FILE));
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
			return tickets().list(repos, states);
		},

		async listAllOpenTickets() {
			return tickets().list(tickets().repos().map(place => place.key), OPEN_STATES);
		},

		async getTicket(_space, id) {
			return tickets().get(id);
		},

		async handedTo(_space, id) {
			return tickets().handedTo(id);
		},

		async releaseTicket(_space, id, holder, author, reason, now) {
			return tickets().release(id, holder, author, reason, now);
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

		async assignTicket(_space, id, input) {
			return tickets().give(id, input.session, input.back, input.text, input.now, input.seen);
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
				if (ctx.signal?.aborted) throw new AirportError(STOPPED);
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
				if (stopped) throw new AirportError(STOPPED);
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

		async allScratchpad(space) {
			const padFile = path.join(home, SCRATCHPAD_FILE);
			const pad = openScratchpad(padFile);
			try {
				return pad.all(space);
			} finally {
				pad.dispose();
			}
		},

		dispose() {
			ticketsHandle?.dispose();
			ticketsHandle = undefined;
		},
	};
}

function serverStore(config: ServerConfig, home: string, env: NodeJS.ProcessEnv): ProgramStore {
	const baseUrl = config.url ?? readUrlFile(config.urlFile!);
	const clientFor = (tokenFile: string): AirportClient => createClient({ baseUrl, tokenFile });

	const adminClient = (): AirportClient => {
		if (!config.adminTokenFile) {
			throw new AirportError(`${ADMIN_TOKEN_FILE_ENV} is required for server-mode admin operations`);
		}
		return clientFor(config.adminTokenFile);
	};

	const controllerTokenLink = (space: string): string => path.join(paths(home, space).dir, "controller.token");
	const flightTokenLink = (space: string, flightId: string): string => path.join(paths(home, space).dir, `flight-${flightId}.token`);
	const flightTokenIdFile = (space: string, flightId: string): string => path.join(paths(home, space).dir, `flight-${flightId}.token-id`);

	const ensureControllerTokenFile = async (space: string): Promise<string> => {
		const link = controllerTokenLink(space);
		if (fs.existsSync(link)) return link;
		if (config.tokenFile && !env.AIRPORT_FLIGHT && env.AIRPORT_SPACE === space) return config.tokenFile;
		try {
			const minted = await adminClient().http.mintToken({
				role: "controller",
				tower_id: space,
				flight_id: null,
				terminal_key: controllerName(space),
			});
			atomicSymlink(minted.token_file, link);
			return link;
		} catch (error) {
			asAirportError(error);
		}
	};

	const controllerClient = async (space: string): Promise<AirportClient> => {
		if (config.tokenFile && !env.AIRPORT_FLIGHT && env.AIRPORT_SPACE === space) {
			return clientFor(config.tokenFile);
		}
		return clientFor(await ensureControllerTokenFile(space));
	};

	const callerClient = async (space: string | undefined): Promise<AirportClient> => {
		if (env.AIRPORT_FLIGHT) {
			if (!config.tokenFile) throw new AirportError(`${TOKEN_FILE_ENV} is required for flight commands in server mode`);
			return clientFor(config.tokenFile);
		}
		if (config.tokenFile && space && env.AIRPORT_SPACE === space) return clientFor(config.tokenFile);
		if (config.adminTokenFile) return adminClient();
		if (config.tokenFile) return clientFor(config.tokenFile);
		throw new AirportError(`${TOKEN_FILE_ENV} or ${ADMIN_TOKEN_FILE_ENV} is required in server mode`);
	};

	const ensureTowerExists = async (base: Tower): Promise<void> => {
		const admin = adminClient();
		const place = placeOf(base);
		try {
			await admin.agents.createTower({
				id: base.space,
				place_key: place.key,
				place_path: place.main,
				repo_label: base.label,
				controller_terminal_key: controllerName(base.space),
			});
		} catch (error) {
			if (!(error instanceof ClientError && error.status === 409)) asAirportError(error);
		}
	};

	return {
		mode: "server",

		serverEnvForLaunch(tokenFile) {
			return {
				...(config.urlFile ? { [SERVER_URL_FILE_ENV]: config.urlFile } : { [SERVER_URL_ENV]: config.url! }),
				[TOKEN_FILE_ENV]: tokenFile,
			};
		},

		async loadTower(space) {
			const c = await callerClient(space);
			try {
				const tower = await c.agents.getTower(space);
				const flights = await c.agents.listFlights(space);
				return toTower(tower, flights);
			} catch (error) {
				if (error instanceof ClientError && error.status === 404) return undefined;
				asAirportError(error);
			}
		},

		async listTowers() {
			const c = config.adminTokenFile ? adminClient() : config.tokenFile ? clientFor(config.tokenFile) : adminClient();
			try {
				const listed = await c.agents.listTowers();
				const out: { paths: Paths; tower?: Tower; error?: string }[] = [];
				for (const t of listed) {
					const flights = await c.agents.listFlights(t.id);
					out.push({ paths: paths(home, t.id), tower: toTower(t, flights) });
				}
				return out;
			} catch (error) {
				asAirportError(error);
			}
		},

		async saveController(space, base, controller) {
			try {
				await ensureTowerExists(base);
				const admin = adminClient();
				const updated = await admin.agents.updateTower(space, {
					label: base.label,
					folder: base.folder,
					space_folder: base.spaceFolder,
					repo: base.repo ? { key: base.repo.key, label: base.repo.label, main: base.repo.main, folder: base.repo.folder ? true : undefined } : null,
					controller,
				});
				const flights = await admin.agents.listFlights(space);
				return toTower(updated, flights);
			} catch (error) {
				asAirportError(error);
			}
		},

		async addFlight(space, flight) {
			try {
				const c = config.adminTokenFile ? adminClient() : await controllerClient(space);
				const existing = await c.agents.listFlights(space);
				if (existing.some(other => other.id === flight.id)) throw new AirportError(`flight ${flight.id} exists already`);
				await c.agents.upsertFlight(space, flight.id, fromFlight(flight));
				const tower = await c.agents.getTower(space);
				const flights = await c.agents.listFlights(space);
				return toTower(tower, flights);
			} catch (error) {
				asAirportError(error);
			}
		},

		async replaceFlight(space, flight, expectedTerminal) {
			try {
				const c = config.adminTokenFile ? adminClient() : await controllerClient(space);
				const existing = await c.agents.listFlights(space);
				if (existing.find(other => other.id === flight.id)?.terminal !== expectedTerminal) {
					throw new AirportError(`flight ${flight.id} was started by another command`);
				}
				await c.agents.upsertFlight(space, flight.id, fromFlight(flight));
				const tower = await c.agents.getTower(space);
				const flights = await c.agents.listFlights(space);
				return toTower(tower, flights);
			} catch (error) {
				asAirportError(error);
			}
		},

		async removeFlight(space, flightId, expectedTerminal) {
			try {
				const c = config.adminTokenFile ? adminClient() : await controllerClient(space);
				const flights = await c.agents.listFlights(space);
				if (flights.find(other => other.id === flightId)?.terminal !== expectedTerminal) {
					throw new AirportError(`flight ${flightId} was started or closed by another command`);
				}
				await c.agents.deleteFlight(space, flightId);
				const tower = await c.agents.getTower(space);
				const nextFlights = await c.agents.listFlights(space);
				return toTower(tower, nextFlights);
			} catch (error) {
				asAirportError(error);
			}
		},

		async ensureControllerToken(space) {
			return ensureControllerTokenFile(space);
		},

		flightTokenPath(space, flightId) {
			return flightTokenLink(space, flightId);
		},

		async prepareFlightToken(space, flightId) {
			await this.revokeFlightToken(space, flightId);
		},

		async mintFlightToken(space, flightId, terminal) {
			try {
				const minted = await adminClient().http.mintToken({
					role: "pilot",
					tower_id: space,
					flight_id: flightId,
					terminal_key: terminal,
				});
				const link = flightTokenLink(space, flightId);
				atomicSymlink(minted.token_file, link);
				fs.writeFileSync(flightTokenIdFile(space, flightId), `${minted.token_id}\n`, { mode: 0o600 });
				return link;
			} catch (error) {
				asAirportError(error);
			}
		},

		async revokeFlightToken(space, flightId) {
			const link = flightTokenLink(space, flightId);
			const idFile = flightTokenIdFile(space, flightId);
			const tokenId = fs.existsSync(idFile) ? fs.readFileSync(idFile, "utf8").trim() : "";
			fs.rmSync(link, { force: true });
			fs.rmSync(idFile, { force: true });
			if (tokenId && config.adminTokenFile) {
				try {
					await adminClient().http.revokeToken(tokenId);
				} catch (error) {
					if (!(error instanceof ClientError && error.status === 404)) asAirportError(error);
				}
			}
		},

		hasTicketStore() {
			return true;
		},

		async hasScratchpadEntries(space) {
			try {
				const ctrl = await controllerClient(space);
				const res = await ctrl.scratchpad.list(space, { all: true, limit: 1 });
				return res.entries.length > 0;
			} catch (error) {
				asAirportError(error);
			}
		},

		async takeUpTower(toSpace, fromSpace) {
			try {
				const ctrl = await controllerClient(toSpace);
				await ctrl.agents.takeUpController(toSpace, fromSpace);
				await ctrl.scratchpad.takeUp(toSpace, fromSpace);
			} catch (error) {
				asAirportError(error);
			}
		},

		async startNews(space) {
			try {
				const ctrl = await controllerClient(space);
				await ctrl.agents.updateControllerState(space, { start_news: true });
			} catch (error) {
				asAirportError(error);
			}
		},

		async sessionRow(space, key) {
			try {
				const c = await callerClient(space);
				const rows = await c.agents.listSessions(space, key);
				const match = rows.find(r => r.key === key);
				return match ? toSessionRow(match) : undefined;
			} catch (error) {
				asAirportError(error);
			}
		},

		async sessionRows(space, prefix) {
			try {
				const c = await callerClient(space);
				const rows = await c.agents.listSessions(space, prefix);
				return rows.map(toSessionRow);
			} catch (error) {
				asAirportError(error);
			}
		},

		async allSessionRows() {
			try {
				const c = config.adminTokenFile ? adminClient() : config.tokenFile ? clientFor(config.tokenFile) : adminClient();
				const towers = await c.agents.listTowers();
				const out: SessionRow[] = [];
				for (const t of towers) {
					const rows = await c.agents.listSessions(t.id);
					for (const r of rows) out.push(toSessionRow(r));
				}
				return out;
			} catch (error) {
				asAirportError(error);
			}
		},

		async forgetSessions(space, prefix) {
			try {
				const c = config.adminTokenFile ? adminClient() : await controllerClient(space);
				await c.agents.forgetSessions(space, prefix);
			} catch (error) {
				asAirportError(error);
			}
		},

		async listTickets(space, repos, states) {
			try {
				const c = await callerClient(space);
				const serverStates: ServerTicketState[] | undefined = states ? [...states] : undefined;
				const listed = await c.tickets.list({ place: repos.length > 0 ? repos : undefined, state: serverStates });
				return listed.map(toListedTicket);
			} catch (error) {
				asAirportError(error);
			}
		},

		async listAllOpenTickets(space) {
			try {
				const c = await callerClient(space);
				const listed = await c.tickets.list({ state: [...OPEN_STATES] });
				return listed.map(toListedTicket);
			} catch (error) {
				asAirportError(error);
			}
		},

		async getTicket(space, id) {
			try {
				const c = await callerClient(space);
				return toTicketView(await c.tickets.get(id));
			} catch (error) {
				asAirportError(error);
			}
		},

		async handedTo(space, id) {
			try {
				const c = await callerClient(space);
				const view = await c.tickets.get(id);
				const assigned = view.ticket.assigned_to;
				if (!assigned) return null;
				const flights = await c.agents.listFlights(space);
				const match = flights.find(f => f.terminal === assigned);
				return match ? sessionName(space, match.id, match.terminal) : assigned;
			} catch (error) {
				asAirportError(error);
			}
		},

		async releaseTicket(space, _id, holder, _author, reason) {
			try {
				const c = config.adminTokenFile ? adminClient() : await controllerClient(space);
				const released = await c.tickets.releaseAll({ holder, reason });
				return released.map(toTicket);
			} catch (error) {
				asAirportError(error);
			}
		},

		async releaseAllTickets(space, holder, _author, reason) {
			try {
				const c = config.adminTokenFile ? adminClient() : await controllerClient(space);
				const released = await c.tickets.releaseAll({ holder, reason });
				return released.map(toTicket);
			} catch (error) {
				asAirportError(error);
			}
		},

		async assignedTickets(space, _session, terminal) {
			try {
				const c = await callerClient(space);
				const listed = await c.tickets.list({ assigned_to: terminal, open: true });
				return listed.map(item => item.ticket.id);
			} catch (error) {
				asAirportError(error);
			}
		},

		async placesFiledBy(space, author) {
			try {
				const c = await callerClient(space);
				return await c.tickets.listPlaces(author);
			} catch (error) {
				asAirportError(error);
			}
		},

		async assignTicket(space, id, input) {
			try {
				const ctrl = await controllerClient(space);
				const res = await ctrl.tickets.assign(
					id,
					{
						terminal_key: input.terminal,
						sent_back: input.back,
						text: input.text || undefined,
						seen_holder: input.seen,
					},
					{ wait: true, signal: input.signal },
				);
				if (res.recorded && res.delivery_outcome) {
					throwForWaitOutcome(res.delivery_outcome, input.terminal, false);
				}
				return { recorded: res.recorded, ticket: toTicket(res.ticket) };
			} catch (error) {
				if (input.signal?.aborted) throw new AirportError(STOPPED);
				asAirportError(error);
			}
		},

		async deliver(ctx, tower, flight, sender, text, kind = "direct") {
			const fromFlight = Boolean(ctx.env.AIRPORT_FLIGHT);
			if (ctx.signal?.aborted) throw new AirportError(STOPPED);
			try {
				const c = fromFlight ? await callerClient(tower.space) : await controllerClient(tower.space);
				const res = await c.deliveries.create(
					{
						tower_id: tower.space,
						terminal_key: flight.terminal,
						kind,
						sender,
						payload: text,
						ttl_ms: DELIVERY_MS,
					},
					{ wait: true, signal: ctx.signal },
				);
				throwForWaitOutcome(res.outcome, flight.id, fromFlight);
			} catch (error) {
				if (ctx.signal?.aborted) throw new AirportError(STOPPED);
				asAirportError(error);
			}
		},

		async sendToController(tower, fromFlight, _terminal, text) {
			try {
				const pilot = await callerClient(tower.space);
				await pilot.messageBoard.createTopic(tower.space, { title: `flight ${fromFlight}`, text });
			} catch (error) {
				asAirportError(error);
			}
		},

		async currentPlan(space, ompSessionId) {
			try {
				const c = await callerClient(space);
				const plan = await c.plans.getBySession(ompSessionId);
				return plan ? toPlan(plan) : undefined;
			} catch (error) {
				asAirportError(error);
			}
		},

		async actOnPlan(space, ompSessionId, act) {
			try {
				const ctrl = await controllerClient(space);
				const existing = await ctrl.plans.getBySession(ompSessionId);
				if (!existing) return { why: "no open flight plan; file one" };
				const updated = await ctrl.plans.act(existing.id, {
					by: "controller",
					act: { op: "answer", action: act.action, words: act.words, holds: act.holds },
				});
				return { plan: toPlan(updated) };
			} catch (error) {
				if (error instanceof ClientError && (error.status === 400 || error.status === 409)) {
					return { why: error.message };
				}
				asAirportError(error);
			}
		},

		async allScratchpad(space) {
			try {
				const ctrl = await controllerClient(space);
				const res = await ctrl.scratchpad.list(space, { all: true });
				return res.entries.map(e => ({
					id: e.id,
					space: e.tower_id,
					text: e.text,
					at: e.at,
					standingRule: e.standing_rule,
					struck: e.struck_at ?? null,
					reason: e.reason ?? null,
					evidence: e.evidence ?? null,
				}));
			} catch (error) {
				asAirportError(error);
			}
		},

		dispose() {},
	};
}

export function openProgramStore(ctx: Pick<Context, "home" | "env">): ProgramStore {
	const config = serverConfigOf(ctx.env);
	return config ? serverStore(config, ctx.home, ctx.env) : localStore(ctx.home);
}
