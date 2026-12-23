/** Captures completed automatic compactions of controller and pilot main sessions as tower checkpoints. */
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent";
import type { CompactionReason, CreateCompactionCheckpointRequest } from "../../client/index.ts";
import type { AirportSession } from "./session.ts";

const MAX_SUMMARY_CHARS = 32_000;
const MAX_SHORT_SUMMARY_CHARS = 2_000;

type PendingAutoCompaction = {
	reason: CompactionReason;
	entry?: CompactionEntry;
};

/** Truncates `text` to at most `maxChars` Unicode code points, appending `…` when cut. */
function truncateCodePoints(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const chars = Array.from(text);
	if (chars.length <= maxChars) return text;
	return `${chars.slice(0, maxChars - 1).join("")}…`;
}

/** Subscribes a main controller or pilot session to omp's automatic compaction events and saves summaries to the tower. */
export function registerCompactionCheckpoints(s: AirportSession): void {
	const { pi, space, self, role, store, value } = s;
	let pending: PendingAutoCompaction | undefined;

	pi.on("auto_compaction_start", (event, ctx) => {
		if (ctx.agent?.kind !== "main") return;
		pending = { reason: event.reason };
	});

	pi.on("session_compact", (event, ctx) => {
		if (ctx.agent?.kind !== "main") return;
		if (!pending) return;
		pending.entry = event.compactionEntry;
	});

	pi.on("session_switch", (_event, ctx) => {
		if (ctx.agent?.kind !== "main") return;
		pending = undefined;
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.agent?.kind !== "main") return;
		pending = undefined;
	});

	pi.on("auto_compaction_end", async (event, ctx) => {
		if (ctx.agent?.kind !== "main") return;
		// Consume and clear synchronously before any `await` so back-to-back unawaited emits cannot race.
		const captured = pending;
		pending = undefined;
		const entry = captured?.entry;
		if (!captured || !entry) return;
		if (event.aborted || event.skipped || event.result === undefined) return;
		if ([entry.details, event.result.details].some(d => typeof d === "object" && d !== null && "kind" in d && d.kind === "experimental-context-rollover")) return;

		const rawSummary = (entry.summary ?? event.result.summary ?? "").trim();
		if (rawSummary === "") return;
		const compactionEntryId = entry.id?.trim();
		if (!compactionEntryId) return;

		const rawShort = (entry.shortSummary ?? event.result.shortSummary ?? "").trim();
		const firstKept = (entry.firstKeptEntryId ?? event.result.firstKeptEntryId ?? "").trim() || undefined;
		const ompSessionId = ctx.sessionManager?.getSessionId?.()?.trim() || undefined;
		const rawTokensBefore = entry.tokensBefore ?? event.result.tokensBefore;
		if (typeof rawTokensBefore !== "number" || !Number.isFinite(rawTokensBefore)) return;
		const rawTokensAfter = entry.tokensAfter;
		const tokensAfter =
			typeof rawTokensAfter === "number" && Number.isFinite(rawTokensAfter) && rawTokensAfter >= 0
				? Math.trunc(rawTokensAfter)
				: undefined;

		const req: CreateCompactionCheckpointRequest = {
			session_key: self,
			...(role === "flight" ? { flight_id: value("AIRPORT_FLIGHT") } : {}),
			...(ompSessionId ? { omp_session_id: ompSessionId } : {}),
			compaction_entry_id: compactionEntryId,
			...(firstKept ? { first_kept_entry_id: firstKept } : {}),
			reason: captured.reason,
			tokens_before: Math.max(0, Math.trunc(rawTokensBefore)),
			...(tokensAfter !== undefined ? { tokens_after: tokensAfter } : {}),
			...(rawShort ? { short_summary: truncateCodePoints(rawShort, MAX_SHORT_SUMMARY_CHARS) } : {}),
			summary: truncateCodePoints(rawSummary, MAX_SUMMARY_CHARS),
		};

		try {
			await store.createCheckpoint(space, req);
		} catch {
			// Best-effort capture: swallow storage errors with no retries, UI notices, or model messages.
		}
	});
}
