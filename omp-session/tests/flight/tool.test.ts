import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { AGENT_TEXT_MARK } from "../../../core/store/tickets/types.ts";
import { createToolFixture, FLIGHT_ID, json, makePlan, makeStep } from "./tool-fixture.ts";

describe("flightplan tool", () => {
	const { isolateGitConfig, cleanup, setupTool } = createToolFixture();
	let restoreGitConfig: () => void;
	beforeAll(() => {
		restoreGitConfig = isolateGitConfig();
	});
	afterEach(cleanup);
	afterAll(() => restoreGitConfig());

	test("file refuses review and files flight-keyed steps with estimate_lines without requiring flight-validator", async () => {
		const w = setupTool();
		const bad = await w.run({ op: "file", objectives: ["Ship it"], steps: [{ step: "review", goal: "Review it" }] });
		expect(bad).toEqual({
			isError: true,
			text: 'step "review" is not kind or kind:id (kinds: research, design, spec, build; id: lowercase letters, digits, hyphens)',
		});

		const ok = await w.run({
			op: "file",
			objectives: ["Ship it"],
			steps: [{ step: "build", goal: "Build it", criteria: ["tests pass"], estimate_lines: 120 }],
		});
		expect(ok.isError).toBe(false);
		expect(ok.text.startsWith("plan 5 filed.")).toBe(true);
		expect(ok.text).toContain(AGENT_TEXT_MARK);
		const fileCall = w.seen.find(c => c.path === "/api/v1/plans/flight");
		expect(fileCall?.body).toMatchObject({
			flight_id: FLIGHT_ID,
			steps: [{ id: "build", kind: "build", goal: "Build it", criteria: ["tests pass"], estimate_lines: 120 }],
		});
	});

	test("start delivers the server-provided prompt verbatim, repeats cleanly on an already-open step, and surfaces server refusals without sending", async () => {
		const w = setupTool({
			plan: makePlan([makeStep("build", "build", "planned")]),
			startPrompt: "Server build prompt for build.",
		});
		const first = await w.run({ op: "start", id: "build", spec: "local://s.md" });
		expect(first).toEqual({ isError: false, text: "build open" });
		expect(w.sent).toEqual(["Server build prompt for build."]);

		const second = await w.run({ op: "start", id: "build" });
		expect(second).toEqual({ isError: false, text: "build is open: its instructions are sent again, as it was started" });
		expect(w.sent).toEqual(["Server build prompt for build.", "Server build prompt for build."]);

		const refused = setupTool({
			plan: makePlan([makeStep("design", "design", "planned"), makeStep("build", "build", "planned")]),
			onStart: () => json({ error: "conflict", message: "step build cannot start before design is completed" }, 409),
		});
		const badStart = await refused.run({ op: "start", id: "build" });
		expect(badStart).toEqual({ isError: true, text: "step build cannot start before design is completed" });
		expect(refused.sent).toEqual([]);
	});
});
