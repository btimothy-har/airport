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
function truncateCodePoints(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (text.length <= maxChars) return { text, truncated: false };
	const chars = Array.from(text);
	if (chars.length <= maxChars) return { text, truncated: false };
	return { text: `${chars.slice(0, maxChars - 1).join("")}…`, truncated: true };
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

	pi.on("auto_compaction_end", (event, ctx) => {
		if (ctx.agent?.kind !== "main") return;
		// Consume and clear the latch before starting the write so the next compaction can proceed independently.
		const captured = pending;
		pending = undefined;
		const entry = captured?.entry;
		if (!captured || !entry) return;
		if (event.aborted || event.skipped || event.result === undefined) return;
		if ([entry.details, event.result.details].some(d => typeof d === "object" && d !== null && "kind" in d && d.kind === "experimental-context-rollover")) return;

		const rawSummary = (entry.summary ?? event.result.summary ?? "").trim().toWellFormed();
		if (rawSummary === "") return;
		const compactionEntryId = entry.id?.trim();
		if (!compactionEntryId) return;

		const rawShort = (entry.shortSummary ?? event.result.shortSummary ?? "").trim().toWellFormed();
		const firstKept = (entry.firstKeptEntryId ?? event.result.firstKeptEntryId ?? "").trim() || undefined;
		const ompSessionId = ctx.sessionManager?.getSessionId?.()?.trim() || undefined;
		const rawTokensBefore = entry.tokensBefore ?? event.result.tokensBefore;
		if (typeof rawTokensBefore !== "number" || !Number.isFinite(rawTokensBefore)) return;
		const rawTokensAfter = entry.tokensAfter;
		const tokensAfter =
			typeof rawTokensAfter === "number" && Number.isFinite(rawTokensAfter) && rawTokensAfter >= 0
				? Math.trunc(rawTokensAfter)
				: undefined;

		const summaryCut = truncateCodePoints(rawSummary, MAX_SUMMARY_CHARS);
		const shortCut = truncateCodePoints(rawShort, MAX_SHORT_SUMMARY_CHARS);
		const summaryTruncated = summaryCut.truncated || shortCut.truncated;
		const flightId = value("AIRPORT_FLIGHT_ID");
		const req: CreateCompactionCheckpointRequest = {
			session_key: self,
			...(role === "flight" && /^fl_[0-9a-f]{16}$/.test(flightId) ? { flight_id: flightId } : {}),
			...(ompSessionId ? { omp_session_id: ompSessionId } : {}),
			compaction_entry_id: compactionEntryId,
			...(firstKept ? { first_kept_entry_id: firstKept } : {}),
			reason: captured.reason,
			tokens_before: Math.max(0, Math.trunc(rawTokensBefore)),
			...(tokensAfter !== undefined ? { tokens_after: tokensAfter } : {}),
			...(shortCut.text ? { short_summary: shortCut.text } : {}),
			summary: summaryCut.text,
			...(summaryTruncated ? { summary_truncated: true } : {}),
		};

		try {
			void Promise.resolve(store.createCheckpoint(space, req)).catch(() => {
				// The session already has its compaction; losing the optional checkpoint is safe.
			});
		} catch {
			// Best-effort capture: swallow synchronous errors with no retries, UI notices, or model messages.
		}
	});
}
