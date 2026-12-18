import { ScratchpadError } from "./errors.ts";
import { encodeSegment, type HttpClient } from "./http.ts";
import type { components } from "./schema.d.ts";

export type ScratchpadEntry = components["schemas"]["ScratchpadEntry"];
export type ScratchpadListResponse = components["schemas"]["ScratchpadListResponse"];
export type CreateScratchpadEntryRequest = components["schemas"]["CreateScratchpadEntryRequest"];
export type StrikeScratchpadEntryRequest = components["schemas"]["StrikeScratchpadEntryRequest"];
export type TakeUpScratchpadRequest = components["schemas"]["TakeUpScratchpadRequest"];
export type TakeUpScratchpadResponse = components["schemas"]["TakeUpScratchpadResponse"];

export interface ScratchpadListQuery {
	text?: string;
	standing_rule?: boolean;
	struck?: boolean;
	all?: boolean;
	limit?: number;
	ids?: readonly number[];
}

export interface ScratchpadClient {
	list(towerId: string, query?: ScratchpadListQuery): Promise<ScratchpadListResponse>;
	create(towerId: string, req: CreateScratchpadEntryRequest): Promise<ScratchpadEntry>;
	strike(towerId: string, entryId: number, reason: string): Promise<ScratchpadEntry>;
	takeUp(towerId: string, fromTowerId: string): Promise<number>;
}

export function createScratchpadClient(http: HttpClient): ScratchpadClient {
	return {
		list(towerId, query) {
			return http.request<ScratchpadListResponse>({
				method: "GET",
				path: `/api/v1/towers/${encodeSegment(towerId)}/scratchpad`,
				query: query
					? {
							text: query.text,
							standing_rule: query.standing_rule,
							struck: query.struck,
							all: query.all,
							limit: query.limit,
							ids: query.ids && query.ids.length > 0 ? query.ids.join(",") : undefined,
						}
					: undefined,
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

		async takeUp(towerId, fromTowerId) {
			const body: TakeUpScratchpadRequest = { from_tower_id: fromTowerId };
			const res = await http.request<TakeUpScratchpadResponse>({
				method: "POST",
				path: `/api/v1/towers/${encodeSegment(towerId)}/scratchpad/take-up`,
				body,
				errorClass: ScratchpadError,
			});
			return res.moved;
		},
	};
}
