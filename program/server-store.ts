import * as fs from "node:fs";
import * as path from "node:path";
import {
	type AirportClient,
	ClientError,
	createClient,
	type Delivery,
	type FolderClaim,
	FolderClaimConflictError,
	type PlanAct,
	readUrlFile,
	type TicketState as ServerTicketState,
	type WaitOutcome,
} from "../client/index.ts";
import { DELIVERY_MS } from "../core/store/deliveries.ts";
import { actOnServerPlan, asAirportError, fromFlight, toListedTicket, toPlan, toScratchpadEntry, toSessionRow, toTicket, toTicketView, toTower } from "../core/store/server-map.ts";
import { folderPlaceKey } from "../core/host/run.ts";
import { AirportError, type Paths, paths, placeOf, type Repo, type Tower } from "../core/store/store.ts";
import { controllerName, sessionName } from "../core/store/tickets/names.ts";
import { OPEN_STATES, type SessionRow } from "../core/store/tickets/types.ts";
import { ADMIN_TOKEN_FILE_ENV, SERVER_HOME_ENV, SERVER_URL_ENV, SERVER_URL_FILE_ENV, type ServerConfig, TOKEN_FILE_ENV } from "../core/host/server-env.ts";
import { type ProgramStore, STOPPED_SEND } from "./store.ts";
import { SERVER_OLDER_MESSAGE, folderHeldMessage } from "../core/format/text.ts";
function atomicSymlink(target: string, linkPath: string): void {
	fs.mkdirSync(path.dirname(linkPath), { recursive: true, mode: 0o700 });
	const tmp = `${linkPath}.tmp.${process.pid}.${Date.now()}`;
	fs.rmSync(tmp, { force: true });
	fs.symlinkSync(target, tmp);
	fs.renameSync(tmp, linkPath);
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

/** The canonical folder `place_key` for a tower in server mode: the server's immutable key when loaded, else the real normalised `spaceFolder`. */
export function serverPlaceKey(tower: Pick<Tower, "spaceFolder" | "placeKey">): string {
	return tower.placeKey ?? folderPlaceKey(tower.spaceFolder);
}

export function serverPlaceOf(tower: Pick<Tower, "spaceFolder" | "placeKey" | "label">): Pick<Repo, "key" | "label"> {
	return { key: serverPlaceKey(tower), label: tower.label };
}

export function serverStore(config: ServerConfig, home: string, env: NodeJS.ProcessEnv): ProgramStore {
	if (!config.urlFile && !config.adminTokenFile && !env[SERVER_HOME_ENV]?.trim() && !env.AIRPORT_FLIGHT) {
		throw new AirportError(`${SERVER_URL_ENV} requires ${SERVER_URL_FILE_ENV} or ${SERVER_HOME_ENV} so the host token can be found`);
	}
	const baseUrl = config.url ?? readUrlFile(config.urlFile!);
	const clientFor = (tokenFile: string): AirportClient => createClient({ baseUrl, tokenFile });
	const resolveHostTokenFile = (): string | undefined => {
		if (config.adminTokenFile) return config.adminTokenFile;
		if (config.urlFile) {
			const sibling = path.join(path.dirname(config.urlFile), "human-token");
			if (fs.existsSync(sibling)) return sibling;
		}
		const serverHome = env[SERVER_HOME_ENV]?.trim();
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
		const placeKey = serverPlaceKey(base);
		try {
			await admin.agents.createTower({
				id: base.space,
				place_key: placeKey,
				place_path: placeOf(base).main,
				repo_label: base.label,
				controller_terminal_key: controllerName(base.space),
			});
		} catch (error) {
			if (!(error instanceof ClientError && error.status === 409)) asAirportError(error);
			const existing = await admin.agents.getTower(base.space);
			if (existing.place_key !== placeKey) {
				throw new AirportError(`tower ${base.space} already exists for folder ${existing.place_key}, not ${placeKey}`, "conflict");
			}
		}
	};

	const runPlaceRoute = async <T>(fn: () => Promise<T>): Promise<T> => {
		try {
			return await fn();
		} catch (error) {
			if (error instanceof ClientError && error.status === 404 && error.code !== "not_found") {
				throw new AirportError(SERVER_OLDER_MESSAGE, "server_older");
			}
			asAirportError(error);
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
							...(env[SERVER_HOME_ENV]?.trim() ? { [SERVER_HOME_ENV]: env[SERVER_HOME_ENV].trim() } : {}),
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
		async ensureTowerExists(base) {
			try {
				await ensureTowerExists(base);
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
		async listFolderClaims(placeKey) {
			try {
				return await adminClient().agents.listFolderClaims(placeKey);
			} catch (error) {
				if (error instanceof ClientError && error.status === 404) {
					throw new AirportError(SERVER_OLDER_MESSAGE, "server_older");
				}
				asAirportError(error);
			}
		},

		async claimFolder(space, opts) {
			if (opts?.mintIfMissing === false) {
				const link = controllerTokenLink(space);
				if (!fs.existsSync(link)) return undefined;
				try {
					return await clientFor(link).agents.claimFolder(space);
				} catch (error) {
					if (error instanceof FolderClaimConflictError) {
						throw new AirportError(folderHeldMessage(error.claim), "folder_claimed");
					}
					if (error instanceof ClientError && error.status === 404 && error.code !== "not_found") {
						throw new AirportError(SERVER_OLDER_MESSAGE, "server_older");
					}
					if (error instanceof ClientError && error.status === 401) return undefined;
					asAirportError(error);
				}
			}
			try {
				const ctrl = await controllerClient(space);
				return await ctrl.agents.claimFolder(space);
			} catch (error) {
				if (error instanceof FolderClaimConflictError) {
					throw new AirportError(folderHeldMessage(error.claim), "folder_claimed");
				}
				if (error instanceof ClientError && error.status === 404 && error.code !== "not_found") {
					throw new AirportError(SERVER_OLDER_MESSAGE, "server_older");
				}
				asAirportError(error);
			}
		},

		async releaseFolderClaim(space, opts) {
			try {
				await adminClient().agents.releaseFolderClaim(space, opts);
			} catch (error) {
				asAirportError(error);
			}
		},

		async revokeControllerToken(space, tokenId) {
			try {
				await adminClient().http.revokeToken(tokenId);
			} catch (error) {
				if (error instanceof ClientError && error.status === 404) {
					try {
						await adminClient().agents.releaseFolderClaim(space, { expectedTokenId: tokenId });
					} catch (releaseError) {
						asAirportError(releaseError);
					}
				} else {
					asAirportError(error);
				}
			}
			fs.rmSync(controllerTokenLink(space), { force: true });
		},
		hasTicketStore() {
			return true;
		},
		checkTicketStore() {},

		async hasScratchpadEntries() {
			// In server mode the scratchpad belongs to the folder (place_key), so a new tower sees earlier entries automatically and take-up selects candidates by conversation alone.
			return false;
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
				for (const holder of new Set(stale.map(s => s.holder))) {
					const c = holder.startsWith(`${space}/`) || !resolveHostTokenFile() ? await controllerClient(space) : adminClient();
					await c.tickets.releaseAll({ holder, reason });
				}
			} catch (error) {
				asAirportError(error);
			}
		},

		async releaseAllTickets(space, holder, _author, reason) {
			try {
				const c = holder.startsWith(`${space}/`) || !resolveHostTokenFile() ? await controllerClient(space) : adminClient();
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
			const ctrl = await controllerClient(space);
			return actOnServerPlan(ctrl, ompSessionId, "controller", { do: "answer", ...act }, { onError: asAirportError });
		},

		async actOnPlanAsPerson(space, ompSessionId, act) {
			const ctrl = await controllerClient(space);
			return actOnServerPlan(adminClient(), ompSessionId, "person", act, { lookup: ctrl, onError: asAirportError });
		},

		async allScratchpad(space) {
			try {
				const ctrl = await controllerClient(space);
				const res = await ctrl.scratchpad.list(space, { all: true });
				return res.entries.map(toScratchpadEntry);
			} catch (error) {
				asAirportError(error);
			}
		},

		async serverCommit() {
			try {
				const res = await createClient({ baseUrl }).http.health();
				return res.commit.trim() || undefined;
			} catch {
				return undefined;
			}
		},

		listPlaces: () => runPlaceRoute(() => adminClient().places.list()),
		resolvePlace: (folder, space) =>
			runPlaceRoute(async () => {
				const c = env.AIRPORT_FLIGHT
					? await callerClient(space)
					: env.AIRPORT_ROLE === "controller" && space
						? await controllerClient(space)
						: resolveHostTokenFile()
							? adminClient()
							: space
								? await controllerClient(space)
								: adminClient();
				return c.places.resolve(folder);
			}),
		setPlace: req => runPlaceRoute(() => adminClient().places.set(req)),
		removePlace: folder => runPlaceRoute(() => adminClient().places.remove(folder)),

		dispose() {},
	};
}
