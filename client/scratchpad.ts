import { ScratchpadError } from "./errors.ts";
import { encodeSegment, type HttpClient } from "./http.ts";
import type { components, operations } from "./schema.d.ts";

export type ScratchpadEntry = components["schemas"]["ScratchpadEntry"];
export type ScratchpadListResponse = components["schemas"]["ScratchpadListResponse"];
export type CreateScratchpadEntryRequest = components["schemas"]["CreateScratchpadEntryRequest"];
export type StrikeScratchpadEntryRequest = components["schemas"]["StrikeScratchpadEntryRequest"];

export type ScratchpadListQuery = NonNullable<operations["list_scratchpad"]["parameters"]["query"]>;

export interface ScratchpadClient {
	list(towerId: string, query?: ScratchpadListQuery): Promise<ScratchpadListResponse>;
	create(towerId: string, req: CreateScratchpadEntryRequest): Promise<ScratchpadEntry>;
	strike(towerId: string, entryId: number, reason: string): Promise<ScratchpadEntry>;
}

export function createScratchpadClient(http: HttpClient): ScratchpadClient {
	return {
		list(towerId, query) {
			return http.request<ScratchpadListResponse>({
				method: "GET",
				path: `/api/v1/towers/${encodeSegment(towerId)}/scratchpad`,
				query,
				errorClass: ScratchpadError,
			});
		},

		create(towerId, req) {
			return http.request<ScratchpadEntry>({
				method: "POST",
				path: `/api/v1/towers/${encodeSegment(towerId)}/scratchpad`,
				body: req,
				errorClass: ScratchpadError,
			});
		},

		strike(towerId, entryId, reason) {
			const body: StrikeScratchpadEntryRequest = { reason };
			return http.request<ScratchpadEntry>({
				method: "POST",
				path: `/api/v1/towers/${encodeSegment(towerId)}/scratchpad/${encodeSegment(entryId)}/strike`,
				body,
				errorClass: ScratchpadError,
			});
		},
	};
}
