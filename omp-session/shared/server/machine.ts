/** Server implementation of the `machine` domain: direct HTTP calls for machine actions. */
import { type AirportClient, ClientError } from "../../../client/index.ts";
import { scrub } from "../../../core/format/text.ts";
import { AirportError } from "../../../core/store/store.ts";
import type { SessionStore } from "../store.ts";
import { fixedServerErrorMessage } from "./index.ts";

type MachineDomain = Pick<
	SessionStore,
	"sendMessage" | "listMachineSessions" | "assignFlight" | "answerPlan" | "parkFlight" | "closeFlight" | "newFlight" | "startFlight" | "resetControllerCheckout"
>;

/** Machine route JSON refusals (400/403/404/409 and Herdr/worktree/launch failures) carry server refusal words passed through `scrub`. */
function machineRefusalMessage(error: ClientError): string {
	if (
		error.code !== "http_error" &&
		(error.status === 400 ||
			error.status === 403 ||
			error.status === 404 ||
			error.status === 409 ||
			error.code === "herdr_unavailable" ||
			error.code === "herdr_app_error" ||
			error.code === "herdr_error" ||
			error.code === "worktree_failed" ||
			error.code === "launch_failed") &&
		error.message.trim() !== ""
	) {
		return scrub(error.message.trim());
	}
	return fixedServerErrorMessage(error);
}

/** Fixed words per error code for controller checkout reset — never forwards git or remote text to the model. */
function resetCheckoutErrorMessage(error: ClientError): string {
	switch (error.code) {
		case "forbidden":
			return "only the tower's own controller may reset its checkout";
		case "not_found":
			return "the tower was not found";
		case "tower_ended":
			return "the tower has ended";
		case "no_checkout":
			return "the tower has no controller checkout";
		case "checkout_missing":
			return "the controller checkout is missing";
		case "checkout_invalid":
			return "the checkout could not be read";
		case "subfolder_missing":
			return "the tower subfolder does not exist in the target commit";
		case "fetch_failed":
			return "could not fetch the default branch";
		case "internal_error":
			return "the reset failed; the server log has the detail";
	}
	if (error.status >= 500) return "the reset failed; the server log has the detail";
	return fixedServerErrorMessage(error);
}

const SEND_ABORTED = "the send was aborted: it may have arrived; check the flight's status before you send it again";
const PLAN_ANSWER_ABORTED = "the plan answer was aborted: check flightplan status before answering again";

function throwMachineError(error: unknown, signal?: AbortSignal, abortedMessage = "the call was aborted"): never {
	if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
		throw new AirportError(abortedMessage);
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
				throwMachineError(error, opts?.signal, SEND_ABORTED);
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
				throwMachineError(error, opts?.signal, SEND_ABORTED);
			}
		},
		async answerPlan(space, planId, req, opts) {
			try {
				const res = await client.machine.answerPlan(space, planId, req, opts);
				return res.text;
			} catch (error) {
				throwMachineError(error, opts?.signal, PLAN_ANSWER_ABORTED);
			}
		},
		async parkFlight(space, flightId) {
			try {
				const res = await client.machine.parkFlight(space, flightId);
				return res.text;
			} catch (error) {
				throwMachineError(error);
			}
		},
		async closeFlight(space, flightId) {
			try {
				const res = await client.machine.closeFlight(space, flightId);
				return res.text;
			} catch (error) {
				throwMachineError(error);
			}
		},
		async newFlight(space, req) {
			try {
				const res = await client.machine.newFlight(space, req);
				return res.text;
			} catch (error) {
				throwMachineError(error);
			}
		},
		async startFlight(space, flightId) {
			try {
				const res = await client.machine.startFlight(space, flightId);
				return res.text;
			} catch (error) {
				throwMachineError(error);
			}
		},
		async resetControllerCheckout(space) {
			try {
				const res = await client.machine.resetControllerCheckout(space);
				return res.text;
			} catch (error) {
				if (error instanceof ClientError) {
					throw new AirportError(resetCheckoutErrorMessage(error), error.code);
				}
				throwMachineError(error);
			}
		},
	};
}
