/**
 * Checkpoint formatting, `flight checkpoints` tool dispatch and parameter validation,
 * and `before_agent_start` non-injection for controller and pilot sessions.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent";
import type { CompactionCheckpoint, CompactionCheckpointListResponse } from "../../../client/index.ts";
import { stamp } from "../../../core/format/text.ts";
import { AGENT_TEXT_MARK } from "../../../core/store/tickets/types.ts";
import { ALPHA, boot, closeRigs, CONTROLLER_ENV, CRITICAL, refused, SERVER_FLIGHT_ENV, type Handler, type Rig } from "../../../testing/extension-rig.ts";
import { cleanupTestServers } from "../../../testing/server.ts";
import { formatCheckpoint, formatCheckpointList } from "../../shared/checkpoint-format.ts";

afterEach(async () => {
	closeRigs();
	await cleanupTestServers();
});

function fireAutoCompactionSync(
	rig: Rig,
	opts: { reason?: "threshold" | "overflow" | "idle" | "incomplete"; entry?: Partial<CompactionEntry> } = {},
): Promise<unknown[]> {
	const entry: CompactionEntry = {
		type: "compaction",
		id: "e1",
		parentId: "p0",
		timestamp: "2026-12-23T12:00:00.000Z",
		firstKeptEntryId: "k1",
		tokensBefore: 25_200,
		tokensAfter: 15_199,
		shortSummary: "Short summary",
		summary: "Full summary",
		...opts.entry,
	};
	const invoke = (event: string, payload: object): unknown[] =>
		(rig.handlers.get(event) ?? []).map((handler: Handler) => handler(payload, rig.ctx()));
	const reason = opts.reason ?? "threshold";
	const result = { summary: entry.summary, shortSummary: entry.shortSummary, firstKeptEntryId: entry.firstKeptEntryId, tokensBefore: entry.tokensBefore };
	return Promise.all([
		...invoke("auto_compaction_start", { type: "auto_compaction_start", reason, action: "context-full" }),
		...invoke("session_compact", { type: "session_compact", compactionEntry: entry, fromExtension: false }),
		...invoke("auto_compaction_end", { type: "auto_compaction_end", action: "context-full", result, aborted: false, skipped: false, willRetry: false }),
	]);
}

describe("checkpoint formatting", () => {
	test("formats empty lists, multi-session lists with more counts, and single checkpoints with AGENT_TEXT_MARK and quoted lines", () => {
		expect(formatCheckpointList({ checkpoints: [], more: 0 })).toBe("No compaction checkpoints recorded.");

		const at1 = 1_735_000_000_000;
		const at2 = 1_735_000_060_000;
		const list: CompactionCheckpointListResponse = {
			checkpoints: [
				{
					tower_id: "tw_1",
					seq: 4,
					at: at1,
					session_key: "controller:tw_1",
					flight_id: null,
					omp_session_id: "omp-1",
					compaction_entry_id: "e4",
					first_kept_entry_id: "k4",
					reason: "threshold",
					tokens_before: 25_200,
					tokens_after: 15_199,
					short_summary: "First preview",
					summary_preview: "First preview",
				},
				{
					tower_id: "tw_1",
					seq: 5,
					at: at2,
					session_key: "controller:tw_1",
					flight_id: null,
					omp_session_id: null,
					compaction_entry_id: "e5",
					first_kept_entry_id: null,
					reason: "overflow",
					tokens_before: 30_000,
					tokens_after: null,
					short_summary: null,
					summary_preview: "Second preview",
				},
			],
			more: 3,
		};
		expect(formatCheckpointList(list)).toBe(
			[
				AGENT_TEXT_MARK,
				"Session omp-1 (controller:tw_1):",
				`  C4 ${stamp(at1)} [threshold, 25200->15199 tokens, entry e4]: First preview`,
				"Session unknown (controller:tw_1):",
				`  C5 ${stamp(at2)} [overflow, 30000->? tokens, entry e5]: Second preview`,
				"(3 earlier checkpoints)",
			].join("\n"),
		);

		const single: CompactionCheckpoint = {
			tower_id: "tw_1",
			seq: 2,
			at: at1,
			session_key: "tw_1/kestrel-1@t1",
			flight_id: "kestrel-1",
			omp_session_id: "omp-p1",
			compaction_entry_id: "pe1",
			first_kept_entry_id: "pk1",
			reason: "threshold",
			tokens_before: 20_000,
			tokens_after: 11_000,
			short_summary: "Short line 1\nShort line 2",
			summary: "Summary line 1\nSummary line 2",
		};
		expect(formatCheckpoint(single)).toBe(
			[
				`Checkpoint C2 · ${stamp(at1)} · flight kestrel-1 · session omp-p1 (tw_1/kestrel-1@t1) · entry pe1 · reason threshold · tokens 20000 -> 11000`,
				AGENT_TEXT_MARK,
				"Short summary:",
				"| Short line 1",
				"| Short line 2",
				"Summary:",
				"| Summary line 1",
				"| Summary line 2",
			].join("\n"),
		);
	});
});

describe("flight checkpoints tool", () => {
	test("dispatches controller and pilot reads, validates parameters, and never injects checkpoints into before_agent_start", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		expect(await controller.run("flight", { op: "checkpoints" })).toEqual({ text: "No compaction checkpoints recorded." });

		const sentinel1 = "UNIQUE_CONTROLLER_CHECKPOINT_ONE";
		const sentinel2 = "UNIQUE_CONTROLLER_CHECKPOINT_TWO";
		const pilotSentinel = "UNIQUE_PILOT_CHECKPOINT_ALPHA";

		controller.sessionId = "omp-1";
		await fireAutoCompactionSync(controller, {
			reason: "threshold",
			entry: { id: "ctrl-e1", tokensBefore: 25_000, tokensAfter: 12_000, shortSummary: "Short ctrl 1", summary: `${sentinel1}\nLine two of ctrl 1` },
		});

		controller.sessionId = "omp-2";
		await controller.fire("session_switch");
		await fireAutoCompactionSync(controller, {
			reason: "overflow",
			entry: { id: "ctrl-e2", tokensBefore: 31_000, tokensAfter: undefined, shortSummary: undefined, summary: sentinel2 },
		});

		await controller.server!.admin.agents.upsertFlight(controller.space, "a", {
			id: "a",
			title: "Alpha flight",
			charter: "Test compaction",
			repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main },
			terminal: "t7",
			launched: 1_000,
			copy: { path: `${controller.dir}/wt-a`, branch: "wt/a", base: "main" },
		});
		const pilot = await boot({ ...SERVER_FLIGHT_ENV, AIRPORT_SPACE: controller.space }, { server: { running: controller.server!.running } });
		pilot.sessionId = "omp-pilot-1";
		await pilot.fire("session_start");
		await fireAutoCompactionSync(pilot, {
			reason: "idle",
			entry: { id: "pilot-e1", tokensBefore: 22_000, tokensAfter: 9_500, shortSummary: "Pilot short", summary: `${pilotSentinel}\nPilot line two` },
		});

		// Controller lists own checkpoints grouped by omp_session_id, excluding pilot.
		const ctrlList = await controller.run("flight", { op: "checkpoints" });
		expect(ctrlList.isError).toBeUndefined();
		expect(ctrlList.text.startsWith(AGENT_TEXT_MARK)).toBe(true);
		expect(ctrlList.text).toContain(`Session omp-1 (controller:${controller.space}):`);
		expect(ctrlList.text).toContain(`Session omp-2 (controller:${controller.space}):`);
		expect(ctrlList.text).toContain("[threshold, 25000->12000 tokens, entry ctrl-e1]: Short ctrl 1");
		expect(ctrlList.text).toContain(`[overflow, 31000->? tokens, entry ctrl-e2]: ${sentinel2}`);
		expect(ctrlList.text).not.toContain(pilotSentinel);

		// Tail slicing with limit=1 reports earlier count.
		const ctrlLimited = await controller.run("flight", { op: "checkpoints", limit: 1 });
		expect(ctrlLimited.text).toContain("C2 ");
		expect(ctrlLimited.text).not.toContain("C1 ");
		expect(ctrlLimited.text).toContain("(1 earlier checkpoints)");

		// Controller reads flight a's list and full checkpoint C1.
		const ctrlFlightList = await controller.run("flight", { op: "checkpoints", flight: "a" });
		expect(ctrlFlightList.text).toContain(`Session omp-pilot-1 (${controller.space}/a@t7):`);
		expect(ctrlFlightList.text).toContain("C3 ");
		expect(ctrlFlightList.text).toContain("[idle, 22000->9500 tokens, entry pilot-e1]: Pilot short");

		const ctrlSingle = await controller.run("flight", { op: "checkpoints", checkpoint: 1 });
		expect(ctrlSingle.text).toContain(`· controller · session omp-1 (controller:${controller.space}) · entry ctrl-e1 · reason threshold · tokens 25000 -> 12000`);
		expect(ctrlSingle.text.indexOf(AGENT_TEXT_MARK)).toBeGreaterThan(0);
		expect(ctrlSingle.text.indexOf(AGENT_TEXT_MARK)).toBeLessThan(ctrlSingle.text.indexOf(sentinel1));
		expect(ctrlSingle.text).toContain(`Short summary:\n| Short ctrl 1\nSummary:\n| ${sentinel1}\n| Line two of ctrl 1`);

		// Pilot reads own list (ignoring flight param) and own single checkpoint.
		const pilotList = await pilot.run("flight", { op: "checkpoints", flight: "controller" });
		expect(pilotList.text).toContain("C3 ");
		expect(pilotList.text).not.toContain("C1 ");

		const pilotSingle = await pilot.run("flight", { op: "checkpoints", checkpoint: 3 });
		expect(pilotSingle.text).toContain(`· flight a · session omp-pilot-1 (${controller.space}/a@t7) · entry pilot-e1 · reason idle · tokens 22000 -> 9500`);
		expect(pilotSingle.text).toContain(`Short summary:\n| Pilot short\nSummary:\n| ${pilotSentinel}\n| Pilot line two`);

		// Parameter validation on both controller and pilot.
		for (const rig of [controller, pilot]) {
			for (const badCheckpoint of [0, -1, 1.5, Number.NaN]) {
				expect(await rig.run("flight", { op: "checkpoints", checkpoint: badCheckpoint })).toEqual(refused("checkpoint must be a positive integer"));
			}
			for (const badLimit of [0, -5, 201, 1.5, Number.NaN]) {
				expect(await rig.run("flight", { op: "checkpoints", limit: badLimit })).toEqual(refused("limit must be an integer from 1 to 200"));
			}
		}

		// Prompt non-injection: before_agent_start contains zero text from any stored checkpoint.
		const ctrlBefore = (await controller.fire("before_agent_start", { systemPrompt: [`base\n\n${CRITICAL}`] })) as { systemPrompt?: string[] } | undefined;
		const pilotBefore = (await pilot.fire("before_agent_start", { systemPrompt: ["base"] })) as { systemPrompt?: string[] } | undefined;
		const combined = [
			...(ctrlBefore?.systemPrompt ?? []),
			...(pilotBefore?.systemPrompt ?? []),
			JSON.stringify(controller.messages),
			JSON.stringify(controller.sent),
			JSON.stringify(pilot.messages),
			JSON.stringify(pilot.sent),
		].join("\n");
		for (const needle of [sentinel1, sentinel2, pilotSentinel, "Short ctrl 1", "Pilot short"]) {
			expect(combined).not.toContain(needle);
		}
	});
});
