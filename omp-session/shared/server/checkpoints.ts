/** Server implementation of the compaction `checkpoints` domain over `client.checkpoints`. */
import type { AirportClient } from "../../../client/index.ts";
import type { SessionStore } from "../store.ts";
import { sessionAirportError } from "./index.ts";

type CheckpointsDomain = Pick<
	SessionStore,
	"createCheckpoint" | "listCheckpoints" | "getCheckpoint"
>;

async function mapError<T>(call: () => Promise<T>): Promise<T> {
	try {
		return await call();
	} catch (error) {
		sessionAirportError(error);
	}
}

export function serverCheckpoints(client: AirportClient): CheckpointsDomain {
	return {
		createCheckpoint: (space, req) => mapError(() => client.checkpoints.create(space, req)),
		listCheckpoints: (space, query) => mapError(() => client.checkpoints.list(space, query)),
		getCheckpoint: (space, seq) => mapError(() => client.checkpoints.get(space, seq)),
	};
}
