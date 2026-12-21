/** Server implementation of the `machine` domain: direct HTTP calls for machine actions. */
import { type AirportClient, ClientError } from "../../../client/index.ts";
import { scrub } from "../../../core/format/text.ts";
import { AirportError } from "../../../core/store/store.ts";
import type { SessionStore } from "../store.ts";
import { fixedServerErrorMessage } from "./index.ts";

type MachineDomain = Pick<SessionStore, "sendMessage" | "listMachineSessions" | "assignFlight">;

/** Machine route refusals (400/403/404/409 and Herdr unavailability) carry program refusal words with no other session's free text. */
function machineRefusalMessage(error: ClientError): string {
	if (
		(error.status === 400 ||
			error.status === 403 ||
			error.status === 404 ||
			error.status === 409 ||
			error.code === "herdr_unavailable") &&
		error.message.trim() !== ""
	) {
		return scrub(error.message.trim());
	}
	return fixedServerErrorMessage(error);
}

function throwMachineError(error: unknown, signal?: AbortSignal): never {
	if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
		throw new AirportError("the call was aborted");
	}
	if (error instanceof ClientError) {
		throw new AirportError(machineRefusalMessage(error), error.code);
	}
	throw error;
}

export function serverMachine(client: AirportClient): MachineDomain {
	return {
		async sendMessage(space, req, opts) {
			try {
				const res = await client.machine.sendMessage(space, req, opts);
				return res.text;
			} catch (error) {
				throwMachineError(error, opts?.signal);
			}
		},
		async listMachineSessions(space, opts) {
			try {
				const res = await client.machine.listSessions(space, opts);
				return res.text;
			} catch (error) {
				throwMachineError(error, opts?.signal);
			}
		},
		async assignFlight(space, flightId, req, opts) {
			try {
				const res = await client.machine.assignFlight(space, flightId, req, opts);
				return res.text;
			} catch (error) {
				throwMachineError(error, opts?.signal);
			}
		},
	};
}
