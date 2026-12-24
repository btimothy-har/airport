/** Formatting and parameter validation for `flight checkpoints` reads across controller and pilot sessions. */
import type { CompactionCheckpoint, CompactionCheckpointListResponse } from "../../client/index.ts";
import { promptLine, promptLines, stamp } from "../../core/format/text.ts";
import { AirportError } from "../../core/store/store.ts";
import { AGENT_TEXT_MARK } from "../../core/store/tickets/types.ts";
import type { SessionStore } from "./store.ts";

const ownerOf = (cp: { flight_id?: string | null; callsign?: string | null }): string => {
	if (cp.callsign && cp.flight_id && cp.callsign !== cp.flight_id) {
		return `flight ${promptLine(cp.callsign)} (${promptLine(cp.flight_id)})`;
	}
	const name = cp.callsign || cp.flight_id;
	return name ? `flight ${promptLine(name)}` : "controller";
};

/** Formats a chronological list of compaction checkpoints grouped by session. */
export function formatCheckpointList(res: CompactionCheckpointListResponse): string {
	if (res.checkpoints.length === 0) return "No compaction checkpoints recorded.";
	const lines: string[] = [AGENT_TEXT_MARK];
	let lastGroup: string | undefined;
	for (const cp of res.checkpoints) {
		const ompId = cp.omp_session_id || "unknown";
		const group = `${ompId}\0${cp.session_key}`;
		if (group !== lastGroup) {
			lines.push(`Session ${promptLine(ompId)} (${ownerOf(cp)}, ${promptLine(cp.session_key)}):`);
			lastGroup = group;
		}
		lines.push(`  C${cp.seq} ${stamp(cp.at)} [${cp.reason}, ${cp.tokens_before}->${cp.tokens_after ?? "?"} tokens, entry ${promptLine(cp.compaction_entry_id)}${cp.summary_truncated ? ", truncated" : ""}]: ${promptLine(cp.summary_preview)}`);
	}
	if (res.more > 0) lines.push(`(${res.more} earlier checkpoints)`);
	return lines.join("\n");
}

/** Formats one full compaction checkpoint with program metadata, agent-text mark, and quoted summaries. */
export function formatCheckpoint(cp: CompactionCheckpoint): string {
	const ompId = cp.omp_session_id || "unknown";
	return [
		`Checkpoint C${cp.seq} · ${stamp(cp.at)} · ${ownerOf(cp)} · reason ${cp.reason} · tokens ${cp.tokens_before} -> ${cp.tokens_after ?? "?"}${cp.summary_truncated ? " · summary truncated" : ""}`,
		AGENT_TEXT_MARK,
		`Session: ${promptLine(ompId)} (${promptLine(cp.session_key)}) · entry ${promptLine(cp.compaction_entry_id)}`,
		...(cp.short_summary !== null && cp.short_summary !== undefined ? ["Short summary:", ...promptLines(cp.short_summary)] : []),
		"Summary:",
		...promptLines(cp.summary),
	].join("\n");
}

/** Validates `checkpoint`/`limit` parameters and reads either one checkpoint or the list from `store`. */
export async function readCheckpoints(
	store: SessionStore,
	space: string,
	opts: { flightId?: string; checkpoint?: number; limit?: number },
): Promise<string> {
	const { flightId, checkpoint, limit } = opts;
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
		...(flightId ? { flight_id: flightId } : {}),
		...(limit !== undefined ? { limit } : {}),
	};
	return formatCheckpointList(await store.listCheckpoints(space, query));
}
