import { CheckpointError } from "./errors.ts";
import { encodeSegment, type HttpClient } from "./http.ts";
import type { components, operations } from "./schema.d.ts";

export type CompactionReason = components["schemas"]["CompactionReason"];
export type CompactionCheckpoint = components["schemas"]["CompactionCheckpoint"];
export type CompactionCheckpointSummary = components["schemas"]["CompactionCheckpointSummary"];
export type CompactionCheckpointListResponse = components["schemas"]["CompactionCheckpointListResponse"];
export type CreateCompactionCheckpointRequest = components["schemas"]["CreateCompactionCheckpointRequest"];

export type CompactionCheckpointListQuery = NonNullable<operations["list_checkpoints"]["parameters"]["query"]>;

export interface CheckpointsClient {
	create(towerId: string, req: CreateCompactionCheckpointRequest): Promise<CompactionCheckpoint>;
	list(towerId: string, query?: CompactionCheckpointListQuery): Promise<CompactionCheckpointListResponse>;
	get(towerId: string, seq: number): Promise<CompactionCheckpoint>;
}

export function createCheckpointsClient(http: HttpClient): CheckpointsClient {
	return {
		create(towerId, req) {
			return http.request<CompactionCheckpoint>({
				method: "POST",
				path: `/api/v1/towers/${encodeSegment(towerId)}/checkpoints`,
				body: req,
				errorClass: CheckpointError,
			});
		},

		list(towerId, query) {
			return http.request<CompactionCheckpointListResponse>({
				method: "GET",
				path: `/api/v1/towers/${encodeSegment(towerId)}/checkpoints`,
				query,
				errorClass: CheckpointError,
			});
		},

		get(towerId, seq) {
			return http.request<CompactionCheckpoint>({
				method: "GET",
				path: `/api/v1/towers/${encodeSegment(towerId)}/checkpoints/${encodeSegment(seq)}`,
				errorClass: CheckpointError,
			});
		},
	};
}
