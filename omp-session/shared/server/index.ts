/**
 * Server-backed `SessionStore`: opens one `AirportClient` from `ServerConfig`
 * (re-reading the token file per request so `/new` or token rotation picks up
 * fresh credentials) and composes the seven per-domain modules.
 */
import { ClientError, createClient, type FetchLike, readUrlFile } from "../../../client/index.ts";
import { scrub } from "../../../core/format/text.ts";
import type { ServerConfig } from "../../../core/host/server-env.ts";
import { AirportError } from "../../../core/store/store.ts";
import type { SessionStore, SessionStoreOptions } from "../store.ts";
import { serverBoard } from "./board.ts";
import { serverDeliveries } from "./deliveries.ts";
import { serverNews } from "./news.ts";
import { serverPlans } from "./plans.ts";
import { serverScratchpad } from "./scratchpad.ts";
import { serverTickets } from "./tickets.ts";
import { serverTowers } from "./towers.ts";
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export function notPorted<E extends Error>(domain: string, ErrorClass: new (message: string) => E): never {
	throw new ErrorClass(`${domain} is not yet available in server mode`);
}

/**
 * Fixed program words shown to a model for a server/client error, chosen by code/status alone — never the server's raw message.
 *
 * Exceptions: a flight plan refusal (`why`, 400/409), a scratchpad rule refusal (400/404/409), a ticket rule refusal
 * (400/403/409), and a message board rule refusal (400/403/409) carry the server's own rule text passed through `scrub(...)`.
 * Scratchpad, ticket, and board refusals echo no agent text; plan refusals may quote the caller's own step IDs.
 */
export function fixedServerErrorMessage(error: ClientError): string {
	switch (error.code) {
		case "network_error":
			return "the airport server could not be reached";
		case "url_unavailable":
			return "the airport server address could not be read";
		case "token_unavailable":
			return "the airport server token could not be read";
		case "unauthorized":
			return "the airport server refused this session's token";
		case "forbidden":
			return "the airport server refused this action";
		case "not_found":
			return "not found on the airport server";
		case "conflict":
			return "the airport server reported a conflict";
		case "invalid_input":
		case "validation_error":
			return "the airport server refused the request";
		case "not_implemented":
			return "this operation is not available on the airport server";
	}
	if (error.status === 401) return "the airport server refused this session's token";
	if (error.status === 403) return "the airport server refused this action";
	if (error.status === 404) return "not found on the airport server";
	if (error.status === 409) return "the airport server reported a conflict";
	if (error.status === 501) return "this operation is not available on the airport server";
	if (error.status >= 400 && error.status < 500) return "the airport server refused the request";
	return "the airport server returned an error";
}

export function ruleRefusalMessage(error: ClientError): string {
	if ((error.status === 400 || error.status === 403 || error.status === 409) && error.message.trim() !== "") {
		return scrub(error.message.trim());
	}
	return fixedServerErrorMessage(error);
}

export function sessionAirportError(error: unknown): never {
	if (error instanceof ClientError) throw new AirportError(fixedServerErrorMessage(error), error.code);
	throw error;
}
function isEventStream(headers: HeadersInit | undefined): boolean {
	if (!headers) return false;
	const accept = new Headers(headers).get("accept");
	return accept !== null && accept.toLowerCase().includes("text/event-stream");
}

/** Wraps `fetch` with a per-request deadline for request/response calls while leaving `text/event-stream` SSE connections untimed. */
export function timedFetch(timeoutMs: number): FetchLike {
	return (input, init) => {
		if (isEventStream(init?.headers)) return fetch(input, init);
		const timeout = AbortSignal.timeout(timeoutMs);
		const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
		return fetch(input, { ...init, signal }).catch(error => {
			if (timeout.aborted && !init?.signal?.aborted) {
				throw new ClientError("server request timed out", 0, "network_error", { cause: error });
			}
			throw error;
		});
	};
}

export function serverSessionStore(config: ServerConfig, options?: SessionStoreOptions): SessionStore {
	const timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	const client = createClient({
		baseUrl: config.url ?? readUrlFile(config.urlFile!),
		tokenFile: config.tokenFile,
		fetch: timedFetch(timeoutMs),
	});
	return {
		mode: "server",
		...serverTowers(client),
		...serverPlans(client),
		...serverScratchpad(client),
		...serverDeliveries(client),
		...serverTickets(client),
		...serverNews(client),
		...serverBoard(client),
		async serverCommit() {
			try {
				const res = await client.http.health();
				return res.commit.trim() || undefined;
			} catch {
				// Best-effort health probe: any transport, timeout, or status failure resolves undefined.
				return undefined;
			}
		},
		dispose() {},
	};
}
