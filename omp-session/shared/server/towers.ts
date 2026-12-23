import { folderHeldMessage } from "../../../core/format/text.ts";
/** Server implementation of the `towers` domain: reading towers, flights, `reports_enabled`, and registering/placing/identifying sessions. */
import { type AirportClient, ClientError, FolderClaimConflictError } from "../../../client/index.ts";
import { toSessionRow, toTower } from "../../../core/store/server-map.ts";
import { AirportError } from "../../../core/store/store.ts";
import { NO_TOWER, type SessionStore } from "../store.ts";
import { fixedServerErrorMessage, sessionAirportError } from "./index.ts";

type TowersDomain = Pick<
	SessionStore,
	"loadTower" | "needTower" | "reportsOff" | "registerSession" | "placeSession" | "identifySession" | "sessionRow" | "claimFolder" | "towerStatus"
>;

export function serverTowers(client: AirportClient): TowersDomain {
	const loadTower: TowersDomain["loadTower"] = async space => {
		try {
			const [tower, flights] = await Promise.all([client.agents.getTower(space), client.agents.listFlights(space)]);
			return toTower(tower, flights);
		} catch (error) {
			if (error instanceof ClientError && error.status === 404) return undefined;
			sessionAirportError(error);
		}
	};

	return {
		loadTower,
		async needTower(space) {
			const found = await loadTower(space);
			if (!found) throw new AirportError(NO_TOWER);
			return found;
		},
		async reportsOff(space) {
			try {
				const tower = await client.agents.getTower(space);
				return !tower.reports_enabled;
			} catch (error) {
				// Fail closed when the tower does not exist or the server cannot be reached.
				if (error instanceof ClientError) return true;
				throw error;
			}
		},
		async registerSession(space, row) {
			try {
				const view = await client.agents.registerSession(space, {
					key: row.key,
					terminal: row.terminal,
					...(row.runId !== undefined ? { run_id: row.runId } : {}),
				});
				return view.agent_id;
			} catch (error) {
				if (error instanceof ClientError && error.status === 409) {
					throw new AirportError(error.message.trim() || fixedServerErrorMessage(error), "conflict");
				}
				sessionAirportError(error);
			}
		},
		async placeSession(space, key, terminal, worktree) {
			try {
				await client.agents.updateSession(space, key, { terminal, worktree });
			} catch (error) {
				if (error instanceof ClientError && error.status === 409) {
					throw new AirportError(error.message.trim() || fixedServerErrorMessage(error), "conflict");
				}
				sessionAirportError(error);
			}
		},
		async identifySession(space, key, terminal, omp) {
			try {
				await client.agents.updateSession(space, key, { terminal, omp_session_id: omp });
			} catch (error) {
				if (error instanceof ClientError && error.status === 409) {
					throw new AirportError(error.message.trim() || fixedServerErrorMessage(error), "conflict");
				}
				sessionAirportError(error);
			}
		},
		async sessionRow(space, key) {
			try {
				const rows = await client.agents.listSessions(space, key);
				const matching = rows.filter(rec => rec.key === key);
				const exact = matching.find(rec => rec.presence === "live") ?? matching.at(-1);
				return exact ? toSessionRow({ ...exact, terminal: exact.terminal ?? "" }) : undefined;
			} catch (error) {
				if (error instanceof ClientError && error.status === 404) return undefined;
				sessionAirportError(error);
			}
		},
		async claimFolder(space) {
			try {
				await client.agents.claimFolder(space);
			} catch (error) {
				if (error instanceof FolderClaimConflictError) {
					throw new AirportError(folderHeldMessage(error.claim), "folder_claimed");
				}
				sessionAirportError(error);
			}
		},
		async towerStatus(space, opts) {
			try {
				return await client.agents.getTowerStatus(space, opts);
			} catch (error) {
				if (opts?.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
					throw new AirportError("the call was aborted");
				}
				if (error instanceof ClientError && error.status === 404 && error.code === "not_found") throw new AirportError(NO_TOWER);
				sessionAirportError(error);
			}
		},
	};
}
