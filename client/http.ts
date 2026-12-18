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
	/** Server base URL (e.g. "http://127.0.0.1:7420") or a resolver called per request/reconnect. */
	baseUrl: string | (() => string);
	/** Explicit bearer token; takes precedence over `tokenFile` when both are supplied. */
	token?: string;
	/** Path to a file containing the bearer token, read and trimmed on demand so rotation works. */
	tokenFile?: string;
	/** Optional fetch override (defaults to `globalThis.fetch`). */
	fetch?: FetchLike;
}

export type QueryValue = string | number | boolean | readonly (string | number)[] | undefined;

export interface RequestOptions {
	method: string;
	path: string;
	query?: Record<string, QueryValue>;
	body?: unknown;
	headers?: Record<string, string>;
	auth?: boolean;
	errorClass?: ClientErrorConstructor;
	signal?: AbortSignal;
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
			if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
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

	constructor(options: ClientOptions) {
		this.baseUrlOption = options.baseUrl;
		this.tokenOption = options.token;
		this.tokenFileOption = options.tokenFile;
		this.fetchFn = options.fetch ?? globalThis.fetch;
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

	/** Sends an authenticated HTTP request and returns the raw Response, wrapping transport failures as `ClientError("network_error")`. */
	async send(opts: RequestOptions): Promise<Response> {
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
		try {
			return await this.fetchFn(url, { method: opts.method, headers, body, signal: opts.signal });
		} catch (error) {
			if (opts.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
			throw new ClientError(
				error instanceof Error ? error.message : String(error),
				0,
				"network_error",
				{ cause: error },
			);
		}
	}

	async request<T>(opts: RequestOptions): Promise<T> {
		const res = await this.send(opts);
		if (!res.ok) {
			throw await parseErrorResponse(res, opts.method, opts.path, opts.errorClass);
		}
		let text: string;
		try {
			text = await res.text();
		} catch (error) {
			if (opts.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
			throw new ClientError(
				error instanceof Error ? error.message : String(error),
				0,
				"network_error",
				{ cause: error },
			);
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
