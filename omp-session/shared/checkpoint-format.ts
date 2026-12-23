/** Formatting and parameter validation for `flight checkpoints` reads across controller and pilot sessions. */
import type { CompactionCheckpoint, CompactionCheckpointListResponse } from "../../client/index.ts";
import { stamp } from "../../core/format/text.ts";
import { AirportError } from "../../core/store/store.ts";
import { linesOf } from "../../core/store/tickets/entries.ts";
import { AGENT_TEXT_MARK } from "../../core/store/tickets/types.ts";
import type { SessionStore } from "./store.ts";

const quoted = (text: string): string[] => linesOf(text).map(line => `| ${line}`);

/** Formats a chronological list of compaction checkpoints grouped by session. */
export function formatCheckpointList(res: CompactionCheckpointListResponse): string {
	if (res.checkpoints.length === 0) return "No compaction checkpoints recorded.";
	const lines: string[] = [AGENT_TEXT_MARK];
	let lastGroup: string | undefined;
	for (const cp of res.checkpoints) {
		const ompId = cp.omp_session_id || "unknown";
		const group = `${ompId}\0${cp.session_key}`;
		if (group !== lastGroup) {
			lines.push(`Session ${ompId} (${cp.session_key}):`);
			lastGroup = group;
		}
		lines.push(`  C${cp.seq} ${stamp(cp.at)} [${cp.reason}, ${cp.tokens_before}->${cp.tokens_after ?? "?"} tokens, entry ${cp.compaction_entry_id}]: ${cp.summary_preview}`);
	}
	if (res.more > 0) lines.push(`(${res.more} earlier checkpoints)`);
	return lines.join("\n");
}

/** Formats one full compaction checkpoint with program metadata, agent-text mark, and quoted summaries. */
export function formatCheckpoint(cp: CompactionCheckpoint): string {
	const owner = cp.flight_id ? `flight ${cp.flight_id}` : "controller";
	const ompId = cp.omp_session_id || "unknown";
	return [
		`Checkpoint C${cp.seq} · ${stamp(cp.at)} · ${owner} · session ${ompId} (${cp.session_key}) · entry ${cp.compaction_entry_id} · reason ${cp.reason} · tokens ${cp.tokens_before} -> ${cp.tokens_after ?? "?"}`,
		AGENT_TEXT_MARK,
		...(cp.short_summary !== null && cp.short_summary !== undefined ? ["Short summary:", ...quoted(cp.short_summary)] : []),
		"Summary:",
		...quoted(cp.summary),
	].join("\n");
}

/** Validates `checkpoint`/`limit` parameters and reads either one checkpoint or the list from `store`. */
export async function readCheckpoints(
	store: SessionStore,
	space: string,
	opts: { flight?: string; checkpoint?: number; limit?: number },
): Promise<string> {
	const { flight, checkpoint, limit } = opts;
	if (checkpoint !== undefined && (!Number.isInteger(checkpoint) || checkpoint < 1)) {
		throw new AirportError("checkpoint must be a positive integer");
	}
	if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
		throw new AirportError("limit must be an integer from 1 to 200");
	}
	if (checkpoint !== undefined) {
		return formatCheckpoint(await store.getCheckpoint(space, checkpoint));
	}
	const query = {
		...(flight ? { flight } : {}),
		...(limit !== undefined ? { limit } : {}),
	};
	return formatCheckpointList(await store.listCheckpoints(space, query));
}
