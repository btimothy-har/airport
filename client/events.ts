import { ClientError } from "./errors.ts";
import { type HttpClient, parseErrorResponse } from "./http.ts";
import type { components } from "./schema.d.ts";

export type EventType = components["schemas"]["EventType"] | "controller_checkout_updated";
export type ServerEvent =
	| components["schemas"]["ServerEvent"]
	| { id: number; type: "controller_checkout_updated"; tower_id?: string | null; at: number; data: ControllerCheckoutUpdatedData };
export type ResyncData = components["schemas"]["ResyncData"];
export type ResyncReason = components["schemas"]["ResyncReason"];
export interface ControllerCheckoutUpdatedData {
	tower_id: string;
	checkout_path: string;
	branch: string | null;
	head: string | null;
	target: string | null;
	behind: number;
	error: string | null;
}

export interface EventStreamOptions {
	towerId?: string;
	scope?: readonly EventType[];
	sessionKey?: string;
	runId?: string;
	lastEventId?: string;
	initialRetryMs?: number;
	maxRetryMs?: number;
	onEvent: (event: ServerEvent) => void | Promise<void>;
	onResync?: (data: ResyncData) => void | Promise<void>;
	onError?: (error: Error) => void;
}

export interface EventStream {
	close(): void;
	readonly ready: Promise<void>;
	readonly closed: Promise<void>;
	readonly lastEventId: string | undefined;
}

function parseSseFrame(raw: string): { id?: string; data?: string } | undefined {
	let id: string | undefined;
	const dataLines: string[] = [];
	for (const line of raw.split(/\r?\n/)) {
		if (!line || line.startsWith(":")) continue;
		const colon = line.indexOf(":");
		const field = colon === -1 ? line : line.slice(0, colon);
		let value = colon === -1 ? "" : line.slice(colon + 1);
		if (value.startsWith(" ")) value = value.slice(1);
		if (field === "id") id = value;
		else if (field === "data") dataLines.push(value);
	}
	if (dataLines.length === 0) return undefined;
	return { id, data: dataLines.join("\n") };
}

function findFrameSeparator(buf: string): { index: number; length: number } | undefined {
	const lf = buf.indexOf("\n\n");
	const crlf = buf.indexOf("\r\n\r\n");
	if (lf === -1 && crlf === -1) return undefined;
	if (lf === -1) return { index: crlf, length: 4 };
	if (crlf === -1) return { index: lf, length: 2 };
	return lf < crlf ? { index: lf, length: 2 } : { index: crlf, length: 4 };
}

export function openEventStream(http: HttpClient, options: EventStreamOptions): EventStream {
	const initialRetryMs = Math.max(1, options.initialRetryMs ?? 100);
	const maxRetryMs = Math.max(initialRetryMs, options.maxRetryMs ?? 5000);
	let stopped = false;
	let hasConnected = false;
	let lastEventId = options.lastEventId;
	let activeController: AbortController | undefined;
	let sleepTimer: NodeJS.Timeout | undefined;
	let wakeSleep: (() => void) | undefined;

	const { promise: ready, resolve: resolveReady, reject: rejectReady } = Promise.withResolvers<void>();
	ready.catch(() => {
		// Prevent unhandled rejection when callers observe fatal auth errors via `onError` instead of awaiting `ready`.
	});

	const reportError = (err: Error): void => {
		if (stopped) return;
		try {
			options.onError?.(err);
		} catch {
			// Isolate consumer callback failures so reconnect and shutdown semantics stay intact.
		}
	};

	const sleep = (ms: number): Promise<void> => {
		const { promise, resolve } = Promise.withResolvers<void>();
		wakeSleep = resolve;
		sleepTimer = setTimeout(resolve, ms);
		return promise;
	};

	const query = {
		tower_id: options.towerId,
		scope: options.scope && options.scope.length > 0 ? options.scope.join(",") : undefined,
		session_key: options.sessionKey,
		run_id: options.runId,
	};

	const run = async (): Promise<void> => {
		let retryMs = initialRetryMs;
		while (!stopped) {
			const ac = new AbortController();
			activeController = ac;
			try {
				const headers: Record<string, string> = { accept: "text/event-stream" };
				if (lastEventId !== undefined) {
					headers["last-event-id"] = lastEventId;
				} else if (hasConnected) {
					// Force an invalid_cursor resync if the stream dropped before receiving any event, so gap events are never silently lost.
					headers["last-event-id"] = "-1";
				}

				const res = await http.send({
					method: "GET",
					path: "/api/v1/events",
					query,
					headers,
					signal: ac.signal,
				});
				if (!res.ok) {
					const err = await parseErrorResponse(res, "GET", "/api/v1/events");
					if (res.status === 401 || res.status === 403 || res.status === 409) {
						rejectReady(err);
						reportError(err);
						return;
					}
					throw err;
				}
				if (!res.body) {
					throw new ClientError("event stream response had no body", res.status, "empty_stream");
				}

				hasConnected = true;
				resolveReady();

				const reader = res.body.getReader();
				const decoder = new TextDecoder();
				let buf = "";
				while (!stopped) {
					const { value, done } = await reader.read();
					if (done) {
						retryMs = initialRetryMs;
						break;
					}
					buf += decoder.decode(value, { stream: true });
					for (let sep = findFrameSeparator(buf); sep !== undefined && !stopped; sep = findFrameSeparator(buf)) {
						const raw = buf.slice(0, sep.index);
						buf = buf.slice(sep.index + sep.length);
						const frame = parseSseFrame(raw);
						if (!frame?.data) continue;
						const parsed = JSON.parse(frame.data) as ServerEvent;
						if (parsed.type === "resync") {
							const data = parsed.data as ResyncData;
							const out = options.onResync ? options.onResync(data) : options.onEvent(parsed);
							if (out instanceof Promise) await out;
							lastEventId = String(data.latest_id);
						} else {
							const out = options.onEvent(parsed);
							if (out instanceof Promise) await out;
							if (frame.id !== undefined) {
								lastEventId = frame.id;
							} else if (parsed.id > 0) {
								lastEventId = String(parsed.id);
							}
						}
						retryMs = initialRetryMs;
						if (stopped) break;
					}
				}
			} catch (error) {
				if (stopped) break;
				reportError(error instanceof Error ? error : new Error(String(error)));
			} finally {
				// Always tear down the underlying HTTP stream on exit or handler error so no connection leaks.
				ac.abort();
				if (activeController === ac) activeController = undefined;
			}
			if (stopped) break;
			await sleep(Math.min(retryMs, maxRetryMs));
			retryMs = Math.min(retryMs * 2, maxRetryMs);
		}
		rejectReady(new ClientError("event stream closed before connecting", 0, "closed"));
	};

	const closed = run();

	return {
		close() {
			if (stopped) return;
			stopped = true;
			activeController?.abort();
			clearTimeout(sleepTimer);
			wakeSleep?.();
		},
		ready,
		closed,
		get lastEventId() {
			return lastEventId;
		},
	};
}
