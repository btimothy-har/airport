import * as fs from "node:fs";
import * as path from "node:path";
import {
	type AirportClient,
	ClientError,
	createClient,
	type Delivery,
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
import { DELIVERY_MS } from "../core/store/deliveries.ts";
import type { Plan } from "../core/store/plans.ts";
import { AirportError, type Flight, type Paths, paths, placeOf, type Tower } from "../core/store/store.ts";
import { controllerName, sessionName } from "../core/store/tickets/names.ts";
import { OPEN_STATES, type ListedTicket, type LogEntry, type LogKind, type Note, type SessionRow, type Ticket, type Tickets, type TicketState } from "../core/store/tickets/types.ts";
import { ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, SERVER_URL_FILE_ENV, type ServerConfig, TOKEN_FILE_ENV } from "../core/host/server-env.ts";
import { type ProgramStore, STOPPED_SEND } from "./store.ts";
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

function toTicket(t: ServerTicket): Ticket {
	return {
		id: t.id,
		repo: t.place_key,
		repoLabel: t.place_label,
		title: t.title,
		body: t.body,
		state: t.state,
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

function isAdminAuthor(author: string): boolean {
	return author === "human" || author.startsWith("controller:");
}

type ClassifiedUpdate = {
	note?: Note;
	log?: LogEntry;
	latest: ListedTicket["latest"];
};

function classifyTicketUpdate(
	u: ServerTicketView["updates"][number],
	previousState: ServerTicketState | null | undefined,
	fallbackClosedAs: string | null | undefined,
	isTakeover: boolean,
): ClassifiedUpdate {
	if (previousState !== null && previousState !== undefined && u.state === previousState && !isTakeover) {
		return {
			note: { type: "note", id: u.id, ticket: u.ticket_id, author: u.author, body: u.text, at: u.at },
			latest: { type: "note", author: u.author, at: u.at },
		};
	}
	if (u.state === "new") {
		return {
			log: { type: "log", ticket: u.ticket_id, kind: "filed", author: u.author, text: u.text, at: u.at },
			latest: { type: "log", kind: "filed", author: u.author, text: "", at: u.at },
		};
	}
	if (u.state === "ready") {
		const released = previousState === "claimed" || previousState === "blocked" || previousState === "done";
		const kind = released ? "released" : "promoted";
		return {
			...(!released && u.text.trim() !== ""
				? { note: { type: "note", id: u.id, ticket: u.ticket_id, author: u.author, body: u.text, at: u.at } }
				: {}),
			log: { type: "log", ticket: u.ticket_id, kind, author: u.author, text: u.text, at: u.at },
			latest: { type: "log", kind, author: u.author, text: u.text, at: u.at },
		};
	}
	if (u.state === "claimed") {
		return {
			...(u.text.trim() !== ""
				? { note: { type: "note", id: u.id, ticket: u.ticket_id, author: u.author, body: u.text, at: u.at } }
				: {}),
			log: { type: "log", ticket: u.ticket_id, kind: "claimed", author: u.author, text: u.text, at: u.at },
			latest: { type: "log", kind: "claimed", author: u.author, text: "", at: u.at },
		};
	}
	if (u.state === "blocked") {
		return {
			log: { type: "log", ticket: u.ticket_id, kind: "blocked", author: u.author, text: u.text, at: u.at },
			latest: { type: "log", kind: "blocked", author: u.author, text: u.text, at: u.at },
		};
	}
	if (u.state === "done") {
		return {
			...(u.text.trim() !== ""
				? { note: { type: "note", id: u.id, ticket: u.ticket_id, author: u.author, body: u.text, at: u.at } }
				: {}),
			log: { type: "log", ticket: u.ticket_id, kind: "done", author: u.author, text: "", at: u.at },
			latest: { type: "log", kind: "done", author: u.author, text: "", at: u.at },
		};
	}
	const reason = u.closed_as ?? fallbackClosedAs ?? "dropped";
	const closeText = u.text.trim() ? `${reason}\n${u.text}` : reason;
	return {
		log: { type: "log", ticket: u.ticket_id, kind: "closed", author: u.author, text: closeText, at: u.at },
		latest: { type: "log", kind: "closed", author: u.author, text: reason, at: u.at },
	};
}

export function toListedTicket(item: ServerListedTicket): ListedTicket {
	const ticket = toTicket(item.ticket);
	const u = item.latest_update;
	const isTakeover =
		u !== null &&
		u !== undefined &&
		u.state === "claimed" &&
		item.previous_state === "claimed" &&
		u.author === ticket.holder &&
		u.at === ticket.claimedAt;
	const latest = u
		? classifyTicketUpdate(u, item.previous_state, ticket.closedAs, isTakeover).latest
		: { type: "log" as const, kind: "filed" as const, author: ticket.filedBy, text: "", at: ticket.created };
	return {
		...ticket,
		latest,
		...(item.under ? { under: item.under } : {}),
		...(item.open_waits_for.length > 0 ? { openAfter: item.open_waits_for } : {}),
		...(item.labels.length > 0 ? { labels: item.labels } : {}),
	};
}

export function toTicketView(view: ServerTicketView): ReturnType<Tickets["get"]> {
	const ticket = toTicket(view.ticket);
	const notes: Note[] = [];
	const log: LogEntry[] = [];
	let prev: ServerTicketState | undefined;
	let holder: string | undefined;
	for (const u of view.updates) {
		const isTakeover = prev === "claimed" && u.state === "claimed" && holder !== undefined && u.author !== holder && !isAdminAuthor(u.author);
		const classified = classifyTicketUpdate(u, prev, view.ticket.closed_as, isTakeover);
		if (classified.note) notes.push(classified.note);
		if (classified.log) {
			log.push(classified.log);
			if (classified.log.kind === "claimed") holder = u.author;
			else if (classified.log.kind === "released" || classified.log.kind === "closed") holder = undefined;
		}
		prev = u.state;
	}
	return {
		...ticket,
		notes,
		log,
		children: view.children.map(c => ({ id: c.id, state: c.state, title: c.title })),
		...(view.parent_ref ? { above: { id: view.parent_ref.id, state: view.parent_ref.state, title: view.parent_ref.title } } : {}),
		after: view.waits_for.map(w => ({ id: w.id, state: w.state, title: w.title, closedAs: w.closed_as ?? null })),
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

async function throwForStoppedDelivery(
	c: AirportClient,
	terminalKey: string,
	flightId: string,
	match: (d: Delivery) => boolean,
): Promise<never> {
	const mayHaveArrived = (): never => {
		throw new AirportError(`flight ${flightId} took the message but did not confirm it: it may have arrived; check its status before you send it again`);
	};
	let deliveries: Delivery[];
	try {
		deliveries = await c.deliveries.list(terminalKey);
	} catch {
		return mayHaveArrived();
	}
	const row = deliveries.filter(match).sort((a, b) => b.id - a.id)[0];
	if (!row) return mayHaveArrived();
	if (row.state === "pending") {
		await c.deliveries.withdraw(row.id).catch(() => undefined);
	}
	let final: Delivery;
	try {
		final = await c.deliveries.get(row.id);
	} catch {
		return mayHaveArrived();
	}
	if (final.state === "withdrawn" || final.state === "failed") {
		throw new AirportError(STOPPED_SEND);
	}
	return mayHaveArrived();
}

export function serverStore(config: ServerConfig, home: string, env: NodeJS.ProcessEnv): ProgramStore {
	if (!config.urlFile && !config.adminTokenFile && !env.AIRPORT_SERVER_HOME?.trim() && !env.AIRPORT_FLIGHT) {
		throw new AirportError(`${SERVER_URL_ENV} requires ${SERVER_URL_FILE_ENV} or AIRPORT_SERVER_HOME so the host token can be found`);
	}
	const baseUrl = config.url ?? readUrlFile(config.urlFile!);
	const clientFor = (tokenFile: string): AirportClient => createClient({ baseUrl, tokenFile });
	const resolveHostTokenFile = (): string | undefined => {
		if (config.adminTokenFile) return config.adminTokenFile;
		if (config.urlFile) {
			const sibling = path.join(path.dirname(config.urlFile), "human-token");
			if (fs.existsSync(sibling)) return sibling;
		}
		const serverHome = env.AIRPORT_SERVER_HOME?.trim();
		if (serverHome) {
			const candidate = path.join(serverHome, "human-token");
			if (fs.existsSync(candidate)) return candidate;
		}
		return undefined;
	};

	const adminClient = (): AirportClient => {
		const file = resolveHostTokenFile();
		if (!file) {
			throw new AirportError(`${ADMIN_TOKEN_FILE_ENV} or human-token under the server home is required for host operations`);
		}
		return clientFor(file);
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
		if (resolveHostTokenFile()) return adminClient();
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
				...(config.urlFile
					? { [SERVER_URL_FILE_ENV]: config.urlFile }
					: {
							[SERVER_URL_ENV]: config.url!,
							...(env.AIRPORT_SERVER_HOME?.trim() ? { AIRPORT_SERVER_HOME: env.AIRPORT_SERVER_HOME.trim() } : {}),
						}),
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
			const c = resolveHostTokenFile() ? adminClient() : config.tokenFile ? clientFor(config.tokenFile) : adminClient();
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
				await adminClient().agents.updateTower(space, {
					label: base.label,
					folder: base.folder,
					space_folder: base.spaceFolder,
					repo: base.repo ? { key: base.repo.key, label: base.repo.label, main: base.repo.main, folder: base.repo.folder ? true : undefined } : null,
					controller,
				});
			} catch (error) {
				asAirportError(error);
			}
		},

		async addFlight(space, flight) {
			try {
				const c = resolveHostTokenFile() ? adminClient() : await controllerClient(space);
				await c.agents.upsertFlight(space, flight.id, fromFlight(flight), { expectedTerminal: "none" });
			} catch (error) {
				if (error instanceof ClientError && error.status === 409) {
					throw new AirportError(`flight ${flight.id} exists already`);
				}
				asAirportError(error);
			}
		},

		async replaceFlight(space, flight, expectedTerminal) {
			try {
				const c = resolveHostTokenFile() ? adminClient() : await controllerClient(space);
				await c.agents.upsertFlight(space, flight.id, fromFlight(flight), { expectedTerminal });
			} catch (error) {
				if (error instanceof ClientError && error.status === 409) {
					throw new AirportError(`flight ${flight.id} was started by another command`);
				}
				asAirportError(error);
			}
		},

		async removeFlight(space, flightId, expectedTerminal) {
			try {
				const c = resolveHostTokenFile() ? adminClient() : await controllerClient(space);
				await c.agents.deleteFlight(space, flightId, { expectedTerminal });
			} catch (error) {
				if (error instanceof ClientError && error.status === 409) {
					throw new AirportError(`flight ${flightId} was started or closed by another command`);
				}
				asAirportError(error);
			}
		},
		async ensureControllerToken(space) {
			return ensureControllerTokenFile(space);
		},

		flightTokenPath(space, flightId) {
			return flightTokenLink(space, flightId);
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
				const idFile = flightTokenIdFile(space, flightId);
				try {
					fs.mkdirSync(path.dirname(idFile), { recursive: true, mode: 0o700 });
					fs.writeFileSync(idFile, `${minted.token_id}\n`, { mode: 0o600 });
					atomicSymlink(minted.token_file, link);
				} catch (err) {
					await adminClient().http.revokeToken(minted.token_id).catch(() => undefined);
					try {
						fs.rmSync(idFile, { force: true });
					} catch {
						// best-effort cleanup if idFile is a directory or unwritable
					}
					throw err;
				}
			} catch (error) {
				asAirportError(error);
			}
		},
		async revokeFlightToken(space, flightId) {
			const link = flightTokenLink(space, flightId);
			const idFile = flightTokenIdFile(space, flightId);
			const tokenId = fs.existsSync(idFile) ? fs.readFileSync(idFile, "utf8").trim() : "";
			if (tokenId) {
				try {
					await adminClient().http.revokeToken(tokenId);
				} catch (error) {
					if (!(error instanceof ClientError && error.status === 404)) asAirportError(error);
				}
			}
			fs.rmSync(link, { force: true });
			fs.rmSync(idFile, { force: true });
		},
		hasTicketStore() {
			return true;
		},
		checkTicketStore() {},

		async hasScratchpadEntries(space) {
			const existing = controllerTokenLink(space);
			if (fs.existsSync(existing) || (config.tokenFile && !env.AIRPORT_FLIGHT && env.AIRPORT_SPACE === space)) {
				try {
					const ctrl = await controllerClient(space);
					const res = await ctrl.scratchpad.list(space, { all: true, limit: 1 });
					return res.entries.length > 0;
				} catch (error) {
					asAirportError(error);
				}
			}
			// Mint an ephemeral controller token only for this check and revoke it immediately so dead earlier towers leave no tokens behind.
			try {
				const minted = await adminClient().http.mintToken({
					role: "controller",
					tower_id: space,
					flight_id: null,
					terminal_key: controllerName(space),
				});
				try {
					const res = await clientFor(minted.token_file).scratchpad.list(space, { all: true, limit: 1 });
					return res.entries.length > 0;
				} finally {
					await adminClient().http.revokeToken(minted.token_id).catch(() => undefined);
				}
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
				const c = resolveHostTokenFile() ? adminClient() : config.tokenFile ? clientFor(config.tokenFile) : adminClient();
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
				const c = resolveHostTokenFile() ? adminClient() : await controllerClient(space);
				await c.agents.forgetSessions(space, prefix);
			} catch (error) {
				asAirportError(error);
			}
		},

		async listTickets(space, repos, states) {
			try {
				const c = await callerClient(space);
				const serverStates: ServerTicketState[] | undefined = states
					? [...states, ...(states.includes("claimed") ? (["blocked"] as const) : [])]
					: undefined;
				const listed = await c.tickets.list({ place: repos.length > 0 ? repos : undefined, state: serverStates });
				return listed.map(toListedTicket);
			} catch (error) {
				asAirportError(error);
			}
		},

		async listAllOpenTickets(space) {
			try {
				const c = await callerClient(space);
				const listed = await c.tickets.list({ state: [...OPEN_STATES, "blocked"] });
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

		async releaseStaleHolders(space, stale, reason) {
			try {
				const c = resolveHostTokenFile() ? adminClient() : await controllerClient(space);
				for (const holder of new Set(stale.map(s => s.holder))) {
					await c.tickets.releaseAll({ holder, reason });
				}
			} catch (error) {
				asAirportError(error);
			}
		},

		async releaseAllTickets(space, holder, _author, reason) {
			try {
				const c = resolveHostTokenFile() ? adminClient() : await controllerClient(space);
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

		async ticketRepos(space) {
			try {
				const c = await callerClient(space);
				return await c.tickets.listPlaces();
			} catch (error) {
				asAirportError(error);
			}
		},

		boardWatch() {
			return { watch: "", watchFile: "" };
		},

		async assignTicket(ctx, tower, flight, id, input) {
			if (ctx.signal?.aborted) throw new AirportError(STOPPED_SEND);
			// The server accepts seen_holder on a claimed ticket and lets the assigned pilot claim it directly without releasing the ended holder's claims.
			const ctrl = await controllerClient(tower.space);
			try {
				const res = await ctrl.tickets.assign(
					id,
					{
						terminal_key: flight.terminal,
						sent_back: input.back,
						text: input.text || undefined,
						seen_holder: input.holder,
					},
					{ wait: true, signal: ctx.signal },
				);
				if (res.delivery_outcome) {
					throwForWaitOutcome(res.delivery_outcome, flight.id, false);
				}
				return { recorded: res.recorded, delivered: Boolean(res.delivery_id || res.delivery_outcome), ticket: toTicket(res.ticket), queued: "" };
			} catch (error) {
				if (ctx.signal?.aborted) {
					await throwForStoppedDelivery(ctrl, flight.terminal, flight.id, d => {
						if (d.kind !== "assignment") return false;
						let parsed: unknown = d.payload;
						if (typeof parsed === "string") {
							try {
								parsed = JSON.parse(parsed);
							} catch {
								return false;
							}
						}
						return typeof parsed === "object" && parsed !== null && "ticket_id" in parsed && parsed.ticket_id === id;
					});
				}
				asAirportError(error);
			}
		},

		async deliver(ctx, tower, flight, sender, text, kind = "direct") {
			const fromFlight = Boolean(ctx.env.AIRPORT_FLIGHT);
			if (ctx.signal?.aborted) throw new AirportError(STOPPED_SEND);
			const c = fromFlight ? await callerClient(tower.space) : await controllerClient(tower.space);
			try {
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
				if (ctx.signal?.aborted) {
					await throwForStoppedDelivery(c, flight.terminal, flight.id, d => d.kind === kind && d.sender === sender && d.payload === text);
				}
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
