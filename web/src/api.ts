import type { components } from "../../client/schema.d.ts";

type Schemas = components["schemas"];
export type Tower = Schemas["Tower"];
export type WorkspaceChannelSummary = Schemas["WorkspaceChannelSummary"];
export type WorkspaceChannelView = Schemas["WorkspaceChannelView"];
export type WorkspaceMessage = Schemas["WorkspaceMessage"];
export type WorkspaceMovedOut = Schemas["WorkspaceMovedOut"];
export type WorkspaceShowFilter = Schemas["WorkspaceShowFilter"];
export type CreateWorkspaceChannelRequest = Schemas["CreateWorkspaceChannelRequest"];
export type PostWorkspaceMessageRequest = Schemas["PostWorkspaceMessageRequest"];
export type WriteWorkspaceMessageResponse = Schemas["WriteWorkspaceMessageResponse"];
export type UpdateWorkspaceChannelRequest = Schemas["UpdateWorkspaceChannelRequest"];
export type ArchiveWorkspaceChannelResponse = Schemas["ArchiveWorkspaceChannelResponse"];
export type MoveWorkspaceMessageResponse = Schemas["MoveWorkspaceMessageResponse"];
export type ServerEvent = Schemas["ServerEvent"];
export type ErrorResponse = Schemas["ErrorResponse"];

export class ApiError extends Error {
	constructor(
		public readonly status: number,
		public readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "ApiError";
	}
}

async function parseError(res: Response): Promise<ApiError> {
	const fallback = res.statusText || String(res.status);
	try {
		const data = (await res.json()) as { error?: string | { code?: string; message?: string }; message?: string };
		if (typeof data?.error === "string") {
			return new ApiError(res.status, data.error, typeof data.message === "string" ? data.message : fallback);
		}
		if (data?.error && typeof data.error === "object") {
			return new ApiError(
				res.status,
				typeof data.error.code === "string" ? data.error.code : fallback,
				typeof data.error.message === "string" ? data.error.message : fallback,
			);
		}
	} catch {
		// Non-JSON error body falls back to statusText.
	}
	return new ApiError(res.status, fallback, fallback);
}

export function createApi(
	fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> = (input, init) =>
		globalThis.fetch(input, init),
) {
	async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
		const init: RequestInit = { method, credentials: "same-origin" };
		if (body !== undefined) {
			init.headers = { "Content-Type": "application/json" };
			init.body = JSON.stringify(body);
		}
		const res = await fetchImpl(path, init);
		if (!res.ok) throw await parseError(res);
		if (res.status === 204) return undefined as T;
		return (await res.json()) as T;
	}

	const base = (towerId: string) => `/api/v1/towers/${encodeURIComponent(towerId)}/workspace`;

	return {
		listTowers: async (): Promise<Tower[]> => (await request<Schemas["TowerListResponse"]>("/api/v1/towers")).towers,
		listChannels: async (
			towerId: string,
			opts?: { show?: WorkspaceShowFilter; word?: string; label?: string },
		): Promise<WorkspaceChannelSummary[]> => {
			const qs = new URLSearchParams();
			if (opts?.show) qs.set("show", opts.show);
			if (opts?.word) qs.set("word", opts.word);
			if (opts?.label) qs.set("label", opts.label);
			const query = qs.toString();
			return (await request<Schemas["WorkspaceChannelListResponse"]>(`${base(towerId)}/channels${query ? `?${query}` : ""}`)).channels;
		},
		getChannel: (towerId: string, channelId: number): Promise<WorkspaceChannelView> =>
			request(`${base(towerId)}/channels/${channelId}`),
		createChannel: (towerId: string, body: CreateWorkspaceChannelRequest): Promise<WriteWorkspaceMessageResponse> =>
			request(`${base(towerId)}/channels`, "POST", body),
		postMessage: (towerId: string, channelId: number, body: PostWorkspaceMessageRequest): Promise<WriteWorkspaceMessageResponse> =>
			request(`${base(towerId)}/channels/${channelId}/messages`, "POST", body),
		updateChannel: (towerId: string, channelId: number, body: UpdateWorkspaceChannelRequest): Promise<WorkspaceChannelView> =>
			request(`${base(towerId)}/channels/${channelId}`, "PATCH", body),
		archiveChannel: (towerId: string, channelId: number): Promise<ArchiveWorkspaceChannelResponse> =>
			request(`${base(towerId)}/channels/${channelId}/archive`, "POST"),
		moveMessage: (towerId: string, messageId: number, subject: string): Promise<MoveWorkspaceMessageResponse> =>
			request(`${base(towerId)}/messages/${messageId}/move`, "POST", { subject }),
		markSeen: (towerId: string, messageIds: number[]): Promise<void> =>
			request(`${base(towerId)}/seen`, "POST", { message_ids: messageIds }),
	};
}

export const api = createApi();
