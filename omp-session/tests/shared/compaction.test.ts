/**
 * Unit tests for automatic compaction capture decisions in `registerCompactionCheckpoints`.
 */
import { describe, expect, test } from "bun:test";
import type { CompactionEntry, ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { CompactionCheckpoint, CreateCompactionCheckpointRequest } from "../../../client/index.ts";
import { registerCompactionCheckpoints } from "../../shared/compaction.ts";
import type { AirportSession } from "../../shared/session.ts";
import type { SessionStore } from "../../shared/store.ts";

const COMPACTION_ACTIONS = ["context-full", "remote", "handoff", "shake", "spotlight", "smolscan", "snapcompact"] as const;
const COMPACTION_REASONS = ["threshold", "overflow", "idle", "incomplete"] as const;

type AutoCompactionConfig = {
	reason?: (typeof COMPACTION_REASONS)[number];
	action?: (typeof COMPACTION_ACTIONS)[number];
	entry?: Partial<CompactionEntry>;
	result?: { summary: string; shortSummary?: string; firstKeptEntryId: string; tokensBefore: number; details?: unknown };
	aborted?: boolean;
	skipped?: boolean;
	kind?: "main" | "sub";
	interrupt?: "session_switch" | "session_shutdown";
};

interface StubSession {
	registered: Map<string, ((event: unknown, ctx: unknown) => unknown)[]>;
	calls: { space: string; req: CreateCompactionCheckpointRequest }[];
	notifications: [string, string | undefined][];
	messages: unknown[][];
	sent: unknown[][];
	setSessionId: (next: string) => void;
	emitSync: (event: string, payload: object, kind?: "main" | "sub") => unknown[];
	emit: (event: string, payload: object, kind?: "main" | "sub") => Promise<void>;
	fireAutoSync: (cfg?: AutoCompactionConfig) => Promise<unknown[]>;
}

function makeEntry(over: Partial<CompactionEntry> = {}): CompactionEntry {
	return {
		type: "compaction",
		id: "e1",
		parentId: "p0",
		timestamp: "2026-12-23T12:00:00.000Z",
		firstKeptEntryId: "k1",
		tokensBefore: 25_200,
		tokensAfter: 15_199,
		shortSummary: "Short summary",
		summary: "Full summary",
		...over,
	};
}

function makeStubSession(opts: {
	role?: "controller" | "flight";
	flight?: string;
	space?: string;
	sessionId?: string;
	createCheckpoint?: SessionStore["createCheckpoint"];
} = {}): StubSession {
	const role = opts.role ?? "controller";
	const space = opts.space ?? "tw_1";
	const flight = opts.flight ?? "kestrel-1";
	const self = role === "controller" ? `controller:${space}` : `${space}/${flight}@t1`;
	const registered = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const calls: { space: string; req: CreateCompactionCheckpointRequest }[] = [];
	const notifications: [string, string | undefined][] = [];
	const messages: unknown[][] = [];
	const sent: unknown[][] = [];
	let sessionId = opts.sessionId ?? "omp-1";

	const store = {
		createCheckpoint:
			opts.createCheckpoint ??
			(async (towerId: string, req: CreateCompactionCheckpointRequest): Promise<CompactionCheckpoint> => {
				calls.push({ space: towerId, req });
				return { tower_id: towerId, seq: calls.length, at: 1_735_000_000_000, ...req } as unknown as CompactionCheckpoint;
			}),
	} as unknown as SessionStore;

	const pi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			registered.set(event, [...(registered.get(event) ?? []), handler]);
		},
		sendMessage: (...args: unknown[]) => messages.push(args),
		sendUserMessage: (...args: unknown[]) => sent.push(args),
	} as unknown as ExtensionAPI;

	registerCompactionCheckpoints({
		pi,
		role,
		controller: role === "controller",
		home: "/tmp/home",
		space,
		terminal: role === "flight" ? "t1" : "",
		self,
		runId: "run_0123456789abcdef",
		value: (name: string) => (name === "AIRPORT_FLIGHT" ? flight : name === "AIRPORT_FLIGHT_ID" ? "fl_0123456789abcdef" : ""),
		store,
	} as unknown as AirportSession);

	const ctx = (kind: "main" | "sub" = "main") => ({
		agent: { kind },
		sessionManager: { getSessionId: () => sessionId },
		ui: { notify: (message: string, type?: string) => notifications.push([message, type]) },
	});

	const emitSync = (event: string, payload: object, kind: "main" | "sub" = "main"): unknown[] =>
		(registered.get(event) ?? []).map(handler => handler(payload, ctx(kind)));

	const emit = async (event: string, payload: object, kind: "main" | "sub" = "main"): Promise<void> => {
		await Promise.all(emitSync(event, payload, kind));
	};

	const fireAutoSync = (cfg: AutoCompactionConfig = {}): Promise<unknown[]> => {
		const entry = makeEntry(cfg.entry);
		const action = cfg.action ?? "context-full";
		const reason = cfg.reason ?? "threshold";
		const kind = cfg.kind ?? "main";
		const result =
			"result" in cfg
				? cfg.result
				: { summary: entry.summary, shortSummary: entry.shortSummary, firstKeptEntryId: entry.firstKeptEntryId, tokensBefore: entry.tokensBefore };
		// Invoke all events synchronously without awaiting between them.
		const pending = [
			...emitSync("auto_compaction_start", { type: "auto_compaction_start", reason, action }, kind),
			...emitSync("session_compact", { type: "session_compact", compactionEntry: entry, fromExtension: false }, kind),
			...(cfg.interrupt ? emitSync(cfg.interrupt, { type: cfg.interrupt }, kind) : []),
			...emitSync(
				"auto_compaction_end",
				{ type: "auto_compaction_end", action, result, aborted: cfg.aborted ?? false, skipped: cfg.skipped ?? false, willRetry: false },
				kind,
			),
		];
		return Promise.all(pending);
	};

	return {
		registered,
		calls,
		notifications,
		messages,
		sent,
		setSessionId: next => {
			sessionId = next;
		},
		emitSync,
		emit,
		fireAutoSync,
	};
}

describe("automatic compaction capture", () => {
	test.each([
		["controller", "controller:tw_sync", {}],
		["flight", "tw_sync/kestrel-1@t1", { flight_id: "fl_0123456789abcdef" }],
	] as const)("captures %s automatic compaction on synchronous back-to-back unawaited emits", async (role, sessionKey, extra) => {
		const stub = makeStubSession({ role, space: "tw_sync", flight: "kestrel-1", sessionId: "omp-sync-1" });
		await stub.fireAutoSync({ entry: { shortSummary: "Short", summary: "Full summary" } });

		expect(stub.calls).toEqual([
			{
				space: "tw_sync",
				req: {
					session_key: sessionKey,
					...extra,
					omp_session_id: "omp-sync-1",
					compaction_entry_id: "e1",
					first_kept_entry_id: "k1",
					reason: "threshold",
					tokens_before: 25_200,
					tokens_after: 15_199,
					short_summary: "Short",
					summary: "Full summary",
				},
			},
		]);
	});

	test("keeps back-to-back compactions separate across a session switch while a write is pending", async () => {
		const gate = Promise.withResolvers<void>();
		const received: CreateCompactionCheckpointRequest[] = [];
		const stub = makeStubSession({
			space: "tw_race",
			sessionId: "omp-first",
			createCheckpoint: async (space, req) => {
				received.push(req);
				if (received.length === 1) await gate.promise;
				return { tower_id: space, seq: received.length, at: 1_735_000_000_000, ...req } as unknown as CompactionCheckpoint;
			},
		});

		const first = stub.fireAutoSync({ entry: { id: "e-first", summary: "First summary" } });
		stub.setSessionId("omp-second");
		stub.emitSync("session_switch", { type: "session_switch" });
		const second = stub.fireAutoSync({ reason: "overflow", action: "handoff", entry: { id: "e-second", summary: "Second summary" } });

		gate.resolve();
		await Promise.all([first, second]);

		expect(received).toHaveLength(2);
		expect(received[0]).toMatchObject({ compaction_entry_id: "e-first", omp_session_id: "omp-first", reason: "threshold", summary: "First summary" });
		expect(received[1]).toMatchObject({ compaction_entry_id: "e-second", omp_session_id: "omp-second", reason: "overflow", summary: "Second summary" });
	});

	test("never registers a session_before_compact listener", () => {
		const registeredEvents = [...makeStubSession().registered.keys()];
		expect(registeredEvents).not.toContain("session_before_compact");
	});

	test.each<[string, (stub: StubSession) => Promise<unknown>]>([
		["manual /compact without auto_compaction_start", stub => stub.emit("session_compact", { type: "session_compact", compactionEntry: makeEntry({ id: "manual-1" }), fromExtension: false })],
		[
			"light auto action with no compaction result",
			async stub => {
				await stub.emit("auto_compaction_start", { type: "auto_compaction_start", reason: "threshold", action: "shake" });
				await stub.emit("auto_compaction_end", { type: "auto_compaction_end", action: "shake", result: undefined, aborted: false, willRetry: false });
			},
		],
		["experimental context-rollover on compactionEntry.details", stub => stub.fireAutoSync({ entry: { id: "roll-1", details: { kind: "experimental-context-rollover", version: 1 } } })],
		[
			"experimental context-rollover on result.details",
			stub => stub.fireAutoSync({ entry: { id: "roll-2" }, result: { summary: "Rollover", firstKeptEntryId: "k1", tokensBefore: 25_000, details: { kind: "experimental-context-rollover", version: 1 } } }),
		],
		["aborted auto_compaction_end", stub => stub.fireAutoSync({ entry: { id: "aborted-1" }, aborted: true })],
		["skipped auto_compaction_end", stub => stub.fireAutoSync({ reason: "idle", entry: { id: "skipped-1" }, skipped: true })],
		["whitespace-only summary", stub => stub.fireAutoSync({ entry: { id: "blank-1", summary: "   \n\t  " } })],
		["interrupted by session_switch", stub => stub.fireAutoSync({ entry: { id: "int-switch" }, interrupt: "session_switch" })],
		["interrupted by session_shutdown", stub => stub.fireAutoSync({ entry: { id: "int-shutdown" }, interrupt: "session_shutdown" })],
		["subagent compaction events", stub => stub.fireAutoSync({ entry: { id: "sub-1" }, kind: "sub" })],
	])("ignores %s", async (_label, run) => {
		const stub = makeStubSession();
		await run(stub);
		expect(stub.calls).toHaveLength(0);
	});

	test.each([
		["summary", "a".repeat(35_000), `${"a".repeat(31_999)}…`],
		["shortSummary", "🚀".repeat(2_500), `${"🚀".repeat(1_999)}…`],
	] as const)("truncates oversized %s by Unicode code points and flags the capture", async (field, text, expected) => {
		const stub = makeStubSession();
		await stub.fireAutoSync({ entry: { [field]: text } });
		expect(stub.calls[0]?.req).toMatchObject({
			[field === "summary" ? "summary" : "short_summary"]: expected,
			summary_truncated: true,
		});
	});

	test("repairs lone surrogates in both summaries without marking them truncated", async () => {
		const stub = makeStubSession();
		await stub.fireAutoSync({ entry: { summary: "before\uD800after", shortSummary: "before\uDC00after" } });
		expect(stub.calls[0]?.req).toMatchObject({ summary: "before\uFFFDafter", short_summary: "before\uFFFDafter" });
		expect(stub.calls[0]?.req.summary_truncated ?? false).toBe(false);
	});

	test("finishes emitting compaction events even if checkpoint storage never settles", async () => {
		const never = new Promise<CompactionCheckpoint>(() => {});
		let received: CreateCompactionCheckpointRequest | undefined;
		const stub = makeStubSession({
			createCheckpoint: (_space, req) => {
				received = req;
				return never;
			},
		});
		const finished = await Promise.race([
			stub.fireAutoSync().then(() => true),
			nextTurn(false),
		]);
		expect(received?.summary).toBe("Full summary");
		expect(finished).toBe(true);
	});

	test.each(["throws", "rejects"])("silently ignores a storage call that %s without retries or messages", async failure => {
		let attempts = 0;
		const stub = makeStubSession({
			createCheckpoint: () => {
				attempts++;
				const error = new Error("the airport server could not be reached");
				if (failure === "throws") throw error;
				return Promise.reject(error);
			},
		});
		await stub.fireAutoSync({ reason: "overflow", entry: { id: "fail-1" } });
		// Let Bun report any unhandled rejection before this test completes.
		await nextTurn();
		expect(attempts).toBe(1);
		expect(stub.notifications).toEqual([]);
		expect(stub.messages).toEqual([]);
		expect(stub.sent).toEqual([]);
	});
});
