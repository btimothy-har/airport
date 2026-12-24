/**
 * Interface test for pinning compaction checkpoints to the session row that was live when compaction ended.
 */
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { cleanupTestServers } from "../../../testing/server.ts";
import { gitSandbox } from "../../../testing/world.ts";

// Stand in the two TUI view imports before loading the rig so production files keep static imports.
mock.module("@oh-my-pi/pi-coding-agent/config/keybindings/keybindings", () => ({
	KeybindingsManager: { inMemory: () => ({ matches: () => false }) },
}));
mock.module("@oh-my-pi/pi-tui/driver/input/decoder", () => ({
	decodeInput: () => [],
}));

const { CONTROLLER_ENV, SERVER_FLIGHT_ENV, boot, closeRigs } = await import("../../../testing/extension-rig.ts");

gitSandbox();
afterEach(async () => {
	closeRigs();
	await cleanupTestServers();
});
afterAll(async () => {
	closeRigs();
	await cleanupTestServers();
});
describe("compaction checkpoint session pinning", () => {
	test.each([
		["flight", SERVER_FLIGHT_ENV],
		["controller", CONTROLLER_ENV],
	])("a delayed %s checkpoint after session_switch lands on the first session row with the first conversation's host session id", async (role, env) => {
		const rig = await boot(env, { server: true });
		const admin = rig.server!.admin;
		rig.sessionId = "omp-first-conv";
		await rig.fire("session_start");

		const initialSessions = await admin.agents.listSessions(rig.space);
		const firstRow = initialSessions.find(row => row.omp_session_id === "omp-first-conv");
		expect(firstRow).toBeDefined();

		// Hold only the POST /checkpoints request so session_switch registers a second session row first.
		const realFetch = globalThis.fetch;
		const { promise: seenCheckpoint, resolve: checkpointInFlight } = Promise.withResolvers<void>();
		const { promise: gate, resolve: releaseCheckpoint } = Promise.withResolvers<void>();
		const { promise: checkpointResponse, resolve: resolveCheckpoint } = Promise.withResolvers<Response>();
		globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
			if (method === "POST" && url.endsWith(`/api/v1/towers/${rig.space}/checkpoints`)) {
				checkpointInFlight();
				await gate;
				const res = await realFetch(input, init);
				resolveCheckpoint(res);
				return res;
			}
			return realFetch(input, init);
		}) as typeof fetch;

		try {
			const entry = {
				type: "compaction",
				id: "entry-1",
				parentId: "p0",
				timestamp: "2026-12-24T12:00:00.000Z",
				firstKeptEntryId: "k1",
				tokensBefore: 20_000,
				tokensAfter: 8_000,
				shortSummary: "First summary",
				summary: `First conversation summary for ${role}`,
			};
			await rig.fire("auto_compaction_start", { reason: "threshold", action: "context-full" });
			await rig.fire("session_compact", { compactionEntry: entry });
			await rig.fire("auto_compaction_end", {
				aborted: false,
				skipped: false,
				result: {
					summary: entry.summary,
					shortSummary: entry.shortSummary,
					firstKeptEntryId: entry.firstKeptEntryId,
					tokensBefore: entry.tokensBefore,
				},
			});

			await seenCheckpoint;

			// Switch to a second conversation and register its new session row before releasing the checkpoint POST.
			rig.sessionId = "omp-second-conv";
			await rig.fire("session_switch", {}, rig.ctx());

			const afterSwitch = await admin.agents.listSessions(rig.space);
			const secondRow = afterSwitch.find(row => row.omp_session_id === "omp-second-conv");
			expect(secondRow).toBeDefined();
			expect(secondRow!.id).not.toBe(firstRow!.id);

			releaseCheckpoint();
			const res = await checkpointResponse;
			expect(res.status).toBe(201);

			const listed = await admin.checkpoints.list(rig.space);
			expect(listed.checkpoints).toHaveLength(1);
			expect(listed.checkpoints[0]!.session_id).toBe(firstRow!.id);
			expect(listed.checkpoints[0]!.omp_session_id).toBe("omp-first-conv");
		} finally {
			releaseCheckpoint();
			globalThis.fetch = realFetch;
		}
	});
});
