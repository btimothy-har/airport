import * as fs from "node:fs";
import { ClientError, type ClientErrorConstructor, NotImplementedError } from "./errors.ts";
import type { components } from "./schema.d.ts";

export type ErrorResponse = components["schemas"]["ErrorResponse"];
export type HealthResponse = components["schemas"]["HealthResponse"];
export type AuthIdentity = components["schemas"]["AuthIdentity"];
export type MintTokenRequest = components["schemas"]["MintTokenRequest"];
export type MintTokenResponse = components["schemas"]["MintTokenResponse"];
export type TokenListResponse = components["schemas"]["TokenListResponse"];
export type TokenRecord = components["schemas"]["TokenRecord"];
export type TokenRole = components["schemas"]["TokenRole"];

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ClientOptions {
	/** Server base URL (e.g. "http://127.0.0.1:7420") or a resolver called on every attempt (each retry and each event-stream reconnect). */
	baseUrl: string | (() => string);
	/** Explicit bearer token; takes precedence over `tokenFile` when both are supplied. */
	token?: string;
	/** Path to a file containing the bearer token, read and trimmed on demand so rotation works. */
	tokenFile?: string;
	/** Optional fetch override (defaults to `globalThis.fetch`). */
	fetch?: FetchLike;
	/** Optional per-request timeout in milliseconds for non-SSE requests. */
	timeoutMs?: number;
}

/** Retry budget for pre-connect failures across a 1–2 s server restart; fits under the 5 s delivery TTL (each attempt keeps its own fetch timeout). */
export const CONNECT_RETRY_WINDOW_MS = 3_000;

const INITIAL_RETRY_DELAY_MS = 50;
const MAX_RETRY_DELAY_MS = 250;

/** Pre-connect codes only (`ENOENT` comes from `readUrlFile`); post-connect errors must not retry non-idempotent POSTs. */
const RETRYABLE_CONNECT_CODES: Record<string, true> = {
	ECONNREFUSED: true,
	ConnectionRefused: true,
	ENOENT: true,
};

/** Error codes that determinably fail before any bytes can reach the server. */
const DEFINITE_PRE_CONNECT_CODES: Record<string, true> = {
	...RETRYABLE_CONNECT_CODES,
	ENOTFOUND: true,
	EAI_AGAIN: true,
	EHOSTUNREACH: true,
	ENETUNREACH: true,
	EADDRNOTAVAIL: true,
	UnableToConnect: true,
	FailedToOpenSocket: true,
};

function hasErrorCode(root: unknown, codes: Record<string, true>): boolean {
	const seen = new Set<unknown>();
	let cur: unknown = root;
	while (cur && typeof cur === "object" && !seen.has(cur)) {
		seen.add(cur);
		if ("code" in cur && typeof cur.code === "string" && Object.hasOwn(codes, cur.code)) {
			return true;
		}
		cur = "cause" in cur ? cur.cause : undefined;
	}
	return false;
}

function isPreConnectFailure(error: unknown): boolean {
	if (!(error instanceof ClientError) || error.code !== "network_error") return false;
	return hasErrorCode(error.cause, RETRYABLE_CONNECT_CODES);
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(signal.reason);
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const onAbort = () => {
		clearTimeout(timer);
		reject(signal!.reason);
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		resolve();
	}, ms);
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise;
}

export type QueryValue = string | number | boolean | readonly (string | number)[] | undefined;

export type RequestDelivery = "indeterminate" | "accepted";

export interface RequestOptions {
	method: string;
	path: string;
	query?: Record<string, QueryValue>;
	body?: unknown;
	headers?: Record<string, string>;
	auth?: boolean;
	errorClass?: ClientErrorConstructor;
	signal?: AbortSignal;
	/** Optional per-request timeout override in milliseconds for non-SSE requests; `null` disables timeout. */
	timeoutMs?: number | null;
	/** Called once an attempt is no longer a determinable pre-connect failure: `"accepted"` on a 2xx HTTP response, `"indeterminate"` on a non-2xx response or non-pre-connect error/abort. */
	onDelivery?: (state: RequestDelivery) => void;
}

/** Returns a `baseUrl` resolver that reads and trims a server URL file on demand. */
export function readUrlFile(urlFile: string): () => string {
	return () => {
		try {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (!url) throw new ClientError(`server URL file is empty: ${urlFile}`, 0, "url_unavailable");
			return url;
		} catch (error) {
			if (error instanceof ClientError) throw error;
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				throw new ClientError(`server URL file not found: ${urlFile}`, 0, "network_error", { cause: error });
			}
			throw new ClientError(`could not read server URL file: ${urlFile}`, 0, "url_unavailable", { cause: error });
		}
	};
}

export function encodeSegment(value: string | number): string {
	return encodeURIComponent(String(value));
}

export function buildQuery(params?: Record<string, QueryValue>): string {
	if (!params) return "";
	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value === undefined) continue;
		if (Array.isArray(value)) {
			for (const item of value) search.append(key, String(item));
		} else {
			search.set(key, String(value));
		}
	}
	const str = search.toString();
	return str ? `?${str}` : "";
}

export async function parseErrorResponse(
	res: Response,
	method: string,
	path: string,
	errorClass: ClientErrorConstructor = ClientError,
): Promise<ClientError> {
	let code = "http_error";
	let message = res.statusText || `HTTP ${res.status}`;
	let text = "";
	try {
		text = await res.text();
	} catch {
		// Fall back to HTTP status text if the error response body cannot be read.
	}
	if (text) {
		try {
			const parsed = JSON.parse(text) as Partial<ErrorResponse>;
			if (typeof parsed.error === "string" && parsed.error) code = parsed.error;
			if (typeof parsed.message === "string" && parsed.message) message = parsed.message;
		} catch {
			message = text;
		}
	}
	if (res.status === 501) {
		return new NotImplementedError(message, method, path);
	}
	return new errorClass(message, res.status, code);
}

export class HttpClient {
	private readonly fetchFn: FetchLike;
	private readonly baseUrlOption: string | (() => string);
	private readonly tokenOption?: string;
	private readonly tokenFileOption?: string;
	private readonly timeoutMsOption?: number;

	constructor(options: ClientOptions) {
		this.baseUrlOption = options.baseUrl;
		this.tokenOption = options.token;
		this.tokenFileOption = options.tokenFile;
		this.fetchFn = options.fetch ?? globalThis.fetch;
		this.timeoutMsOption = options.timeoutMs;
	}

	private resolveBaseUrl(): string {
		const raw = typeof this.baseUrlOption === "function" ? this.baseUrlOption() : this.baseUrlOption;
		return raw.trim().replace(/\/+$/, "");
	}

	private resolveToken(): string | undefined {
		if (this.tokenOption !== undefined) {
			const trimmed = this.tokenOption.trim();
			if (!trimmed) throw new ClientError("bearer token is empty", 0, "token_unavailable");
			return trimmed;
		}
		if (this.tokenFileOption === undefined) return undefined;
		try {
			const trimmed = fs.readFileSync(this.tokenFileOption, "utf8").trim();
			if (!trimmed) throw new ClientError(`token file is empty: ${this.tokenFileOption}`, 0, "token_unavailable");
			return trimmed;
		} catch (error) {
			if (error instanceof ClientError) throw error;
			throw new ClientError(`could not read token file: ${this.tokenFileOption}`, 0, "token_unavailable", { cause: error });
		}
	}

	private buildAttemptSignal(
		opts: RequestOptions,
		headers: Record<string, string>,
	): { signal?: AbortSignal; timeout?: AbortSignal } {
		const accept = Object.entries(headers).find(([k]) => k.toLowerCase() === "accept")?.[1];
		const isEventStream = accept !== undefined && accept.toLowerCase().includes("text/event-stream");
		const timeoutMs = isEventStream || opts.timeoutMs === null ? undefined : (opts.timeoutMs ?? this.timeoutMsOption);
		if (timeoutMs === undefined) return { signal: opts.signal };
		const timeout = AbortSignal.timeout(timeoutMs);
		const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
		return { signal, timeout };
	}

	private mapTransportError(error: unknown, callerSignal?: AbortSignal, timeout?: AbortSignal): never {
		if (timeout?.aborted && !callerSignal?.aborted) {
			throw new ClientError("server request timed out", 0, "network_error", { cause: error });
		}
		if (callerSignal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
		throw new ClientError(
			error instanceof Error ? error.message : String(error),
			0,
			"network_error",
			{ cause: error },
		);
	}

	private async sendAttempt(opts: RequestOptions): Promise<{ res: Response; timeout?: AbortSignal }> {
		const url = `${this.resolveBaseUrl()}${opts.path}${buildQuery(opts.query)}`;
		const headers: Record<string, string> = { ...opts.headers };
		if (opts.auth !== false) {
			const token = this.resolveToken();
			if (token) headers.authorization = `Bearer ${token}`;
		}
		let body: string | undefined;
		if (opts.body !== undefined) {
			headers["content-type"] = "application/json";
			body = JSON.stringify(opts.body);
		}
		const { signal, timeout } = this.buildAttemptSignal(opts, headers);
		if (opts.signal?.aborted) throw opts.signal.reason;
		try {
			// Bun cuts a request that waits minutes for its answer unless its own `timeout` is off, whatever the signal says.
			const init = { method: opts.method, headers, body, signal, ...(opts.timeoutMs === null ? { timeout: false } : {}) };
			const res = await this.fetchFn(url, init);
			opts.onDelivery?.(res.ok ? "accepted" : "indeterminate");
			return { res, timeout };
		} catch (error) {
			if (!hasErrorCode(error, DEFINITE_PRE_CONNECT_CODES)) opts.onDelivery?.("indeterminate");
			this.mapTransportError(error, opts.signal, timeout);
		}
	}

	/** Sends a single authenticated HTTP attempt with no retry (used directly by `openEventStream`, which owns its reconnect loop). */
	async send(opts: RequestOptions): Promise<Response> {
		return (await this.sendAttempt(opts)).res;
	}

	private async sendWithRetry(opts: RequestOptions): Promise<{ res: Response; timeout?: AbortSignal }> {
		const deadline = performance.now() + CONNECT_RETRY_WINDOW_MS;
		let delayMs = INITIAL_RETRY_DELAY_MS;
		while (true) {
			if (opts.signal?.aborted) throw opts.signal.reason;
			try {
				return await this.sendAttempt(opts);
			} catch (error) {
				if (opts.signal?.aborted) throw opts.signal.reason;
				if (!isPreConnectFailure(error)) throw error;
				const remaining = deadline - performance.now();
				if (remaining <= 0) throw error;
				await sleepWithSignal(Math.min(delayMs, remaining), opts.signal);
				delayMs = Math.min(delayMs * 2, MAX_RETRY_DELAY_MS);
			}
		}
	}

	/** Retries pre-connect failures up to `CONNECT_RETRY_WINDOW_MS`, re-resolving `baseUrl` and token each attempt; never retries post-connect or HTTP errors. */
	async request<T>(opts: RequestOptions): Promise<T> {
		const { res, timeout } = await this.sendWithRetry(opts);
		if (!res.ok) {
			throw await parseErrorResponse(res, opts.method, opts.path, opts.errorClass);
		}
		let text: string;
		try {
			text = await res.text();
		} catch (error) {
			this.mapTransportError(error, opts.signal, timeout);
		}
		if (!text) return undefined as T;
		try {
			return JSON.parse(text) as T;
		} catch (error) {
			throw new ClientError(
				error instanceof Error ? error.message : String(error),
				0,
				"network_error",
				{ cause: error },
			);
		}
	}

	health(): Promise<HealthResponse> {
		return this.request<HealthResponse>({ method: "GET", path: "/api/v1/health", auth: false });
	}

	authMe(): Promise<AuthIdentity> {
		return this.request<AuthIdentity>({ method: "GET", path: "/api/v1/auth/me" });
	}

	authLogout(): Promise<void> {
		return this.request<void>({ method: "POST", path: "/api/v1/auth/logout" });
	}

	listTokens(): Promise<TokenListResponse> {
		return this.request<TokenListResponse>({ method: "GET", path: "/api/v1/tokens" });
	}

	mintToken(req: MintTokenRequest): Promise<MintTokenResponse> {
		return this.request<MintTokenResponse>({ method: "POST", path: "/api/v1/tokens", body: req });
	}

	revokeToken(tokenId: string): Promise<void> {
		return this.request<void>({ method: "DELETE", path: `/api/v1/tokens/${encodeSegment(tokenId)}` });
	}
}
