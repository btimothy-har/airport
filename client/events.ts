import { ClientError } from "./errors.ts";
import { buildQuery, type HttpClient, parseErrorResponse } from "./http.ts";
import type { components } from "./schema.d.ts";

export type EventType = components["schemas"]["EventType"];
export type ServerEvent = components["schemas"]["ServerEvent"];
export type ResyncData = components["schemas"]["ResyncData"];
export type ResyncReason = components["schemas"]["ResyncReason"];

export interface EventStreamOptions {
	towerId?: string;
	scope?: readonly EventType[];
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

function parseSseFrame(raw: string): { id?: string; event?: string; data?: string } | undefined {
	let id: string | undefined;
	let event: string | undefined;
	const dataLines: string[] = [];
	for (const line of raw.split(/\r?\n/)) {
		if (!line || line.startsWith(":")) continue;
		const colon = line.indexOf(":");
		const field = colon === -1 ? line : line.slice(0, colon);
		let value = colon === -1 ? "" : line.slice(colon + 1);
		if (value.startsWith(" ")) value = value.slice(1);
		if (field === "id") id = value;
		else if (field === "event") event = value;
		else if (field === "data") dataLines.push(value);
	}
	if (dataLines.length === 0) return undefined;
	return { id, event, data: dataLines.join("\n") };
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
	const initialRetryMs = options.initialRetryMs ?? 100;
	const maxRetryMs = options.maxRetryMs ?? 5000;
	let stopped = false;
	let lastEventId = options.lastEventId;
	let activeController: AbortController | undefined;
	let sleepTimer: NodeJS.Timeout | undefined;
	let wakeSleep: (() => void) | undefined;

	let readySettled = false;
	const { promise: ready, resolve: resolveReady, reject: rejectReady } = Promise.withResolvers<void>();
	ready.catch(() => {
		// Prevent unhandled rejection when callers observe fatal auth errors via `onError` instead of awaiting `ready`.
	});

	const settleReady = (err?: Error): void => {
		if (readySettled) return;
		readySettled = true;
		if (err) rejectReady(err);
		else resolveReady();
	};

	const sleep = (ms: number): Promise<void> => {
		if (stopped) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		wakeSleep = resolve;
		sleepTimer = setTimeout(() => {
			sleepTimer = undefined;
			wakeSleep = undefined;
			resolve();
		}, ms);
		return promise;
	};

	const query = buildQuery({
		tower_id: options.towerId,
		scope: options.scope && options.scope.length > 0 ? options.scope.join(",") : undefined,
	});

	const run = async (): Promise<void> => {
		let retryMs = initialRetryMs;
		while (!stopped) {
			const ac = new AbortController();
			activeController = ac;
			try {
				const url = `${http.resolveBaseUrl()}/api/v1/events${query}`;
				const headers: Record<string, string> = { accept: "text/event-stream" };
				const token = http.resolveToken();
				if (token) headers.authorization = `Bearer ${token}`;
				if (lastEventId !== undefined) headers["last-event-id"] = lastEventId;

				const res = await http.fetchFn(url, { method: "GET", headers, signal: ac.signal });
				if (!res.ok) {
					const err = await parseErrorResponse(res, "GET", "/api/v1/events");
					if (res.status === 401 || res.status === 403) {
						options.onError?.(err);
						settleReady(err);
						return;
					}
					throw err;
				}
				if (!res.body) {
					throw new ClientError("event stream response had no body", res.status, "empty_stream");
				}

				retryMs = initialRetryMs;
				settleReady();

				const reader = res.body.getReader();
				const decoder = new TextDecoder();
				let buf = "";
				while (!stopped) {
					const { value, done } = await reader.read();
					if (done) break;
					buf += decoder.decode(value, { stream: true });
					for (let sep = findFrameSeparator(buf); sep !== undefined; sep = findFrameSeparator(buf)) {
						const raw = buf.slice(0, sep.index);
						buf = buf.slice(sep.index + sep.length);
						const frame = parseSseFrame(raw);
						if (!frame?.data) continue;
						const parsed = JSON.parse(frame.data) as ServerEvent;
						if (parsed.type === "resync") {
							const data = parsed.data as ResyncData;
							lastEventId = String(data.latest_id);
							await options.onResync?.(data);
						} else {
							lastEventId = frame.id ?? String(parsed.id);
							await options.onEvent(parsed);
						}
					}
				}
			} catch (error) {
				if (stopped) break;
				const err = error instanceof Error ? error : new Error(String(error));
				options.onError?.(err);
			} finally {
				if (activeController === ac) activeController = undefined;
			}
			if (stopped) break;
			await sleep(retryMs);
			retryMs = Math.min(retryMs * 2, maxRetryMs);
		}
		settleReady(new ClientError("event stream closed before connecting", 0, "closed"));
	};

	const closed = run();

	return {
		close() {
			if (stopped) return;
			stopped = true;
			activeController?.abort();
			if (sleepTimer !== undefined) {
				clearTimeout(sleepTimer);
				sleepTimer = undefined;
			}
			wakeSleep?.();
			wakeSleep = undefined;
		},
		ready,
		closed,
		get lastEventId() {
			return lastEventId;
		},
	};
}
