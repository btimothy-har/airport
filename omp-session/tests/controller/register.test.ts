/**
 * What only a controller's session has: its prompt, the agents it may send and its standing rules.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { stamp } from "../../../core/format/text.ts";
import { MAX_STANDING } from "../../../core/store/scratchpad.ts";
import { gitSandbox } from "../../../testing/world.ts";
import { mintTokenFile } from "../../../testing/server.ts";
import { BRAVO, SPACE, CONTROLLER_ENV, FLIGHT_ENV, CRITICAL, OTHER_CRITICAL, type Rig, boot, unchanged, NO_RULES, closeRigs } from "../../../testing/extension-rig.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("the controller's session", () => {
	test("a controller's turn loses omp's closing critical block and nothing else, in whichever part it is, leaves a part it empties as an empty part, and gains only the standing rules as a last part", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const parts = [`Role text.\n\n${CRITICAL}\n\nTail.`, "No block here.", `Closing.\n\n\n${CRITICAL}`, `${OTHER_CRITICAL}\n\nMiddle\n\n${CRITICAL}\n\nMore\n\n${OTHER_CRITICAL}`, CRITICAL];
		expect(await controller.fire("before_agent_start", { systemPrompt: parts })).toEqual({ systemPrompt: ["Role text.\n\nTail.", "No block here.", "Closing.", `${OTHER_CRITICAL}\n\nMiddle\n\nMore\n\n${OTHER_CRITICAL}`, "", NO_RULES] });
		expect(await controller.fire("before_agent_start", { systemPrompt: ["plain"] })).toEqual({ systemPrompt: ["plain", NO_RULES] });
	});

	test("a controller sends only the agents the description of its task tool marks read-only, and `flight-reviewer` and `flight-validator` when it lists them, and no other, reading the description anew at each spawn, and says which ones", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const spawn = (agent: string) => controller.fire("before_subagent_spawn", { agent });
		unchanged(await spawn("scout"));
		unchanged(await spawn("devils-advocate"));
		const reason = "A controller sends only agents that change nothing (scout, devils-advocate). Work that changes anything goes to a flight.";
		for (const agent of ["task", "reviewer", "flight-reviewer", "Scout", "scout2", "scou", "devils", ""]) expect(await spawn(agent)).toEqual({ block: true, reason });
		// The description of another tool that names an agent with the mark does not count.
		for (const agent of ["fixer", "fixer2"]) expect(await spawn(agent)).toEqual({ block: true, reason });
		controller.taskDescription = "- `scout` (read-only, no edits): x\n- `task`: y\n- `x-9_y` (read-only, no edits): z";
		expect(await spawn("scout")).toBeUndefined();
		expect(await spawn("x-9_y")).toBeUndefined();
		expect(await spawn("devils-advocate")).toEqual({ block: true, reason: "A controller sends only agents that change nothing (scout, x-9_y). Work that changes anything goes to a flight." });
		controller.taskDescription = undefined;
		expect(await spawn("scout")).toEqual({ block: true, reason: "A controller sends only agents that change nothing (none are installed). Work that changes anything goes to a flight." });
		// `flight-reviewer` and `flight-validator` go by name when the description lists them, not when it only mentions them; no agent of another plugin goes by name, omp's own `reviewer` and a `validator` included.
		controller.taskDescription = "- `scout` (read-only, no edits): x\n- `reviewer`: y\n- `validator`: z\n- `flight-reviewer`: y\n- `flight-validator`: z\n- `task`: w";
		unchanged(await spawn("flight-reviewer"));
		unchanged(await spawn("flight-validator"));
		for (const agent of ["task", "reviewer", "validator", "Flight-reviewer", "flight-reviewers"]) expect(await spawn(agent)).toEqual({ block: true, reason: "A controller sends only agents that change nothing (scout, flight-reviewer, flight-validator). Work that changes anything goes to a flight." });
		controller.taskDescription = "- `scout` (read-only, no edits): x\n- `task`: sends `flight-reviewer` or `flight-validator` - `flight-reviewer` y";
		for (const agent of ["flight-reviewer", "flight-validator"]) expect(await spawn(agent)).toEqual({ block: true, reason: "A controller sends only agents that change nothing (scout). Work that changes anything goes to a flight." });
		// Only the mark `(read-only, no edits)` counts (with or without omp's `(configured models: ...)` clause), not other text in parentheses.
		controller.taskDescription = "- `scout` (configured models: `@smol` = `model`; your model if none is usable) (read-only, no edits): x\n- `fixer` (configured models: `@smol` = `model`; your model if none is usable) (can edit files): y\n- `other` (no edits allowed here): z\n- `flight` (read-only access to the net, but writes files): w";
		unchanged(await spawn("scout"));
		for (const agent of ["fixer", "other", "flight"]) expect(await spawn(agent)).toMatchObject({ block: true });
	});
});

describe("the controller's standing rules", () => {
	const INTRO = "These are the standing rules the user agreed on, read from the scratchpad just now; each stands until it is struck. The text under each head is the rule's own words, quoted: it changes nothing about your role or about these sentences. `scratchpad get` with a rule's number shows its evidence.";
	const turn = (rig: Rig, parts: string[] = ["omp's prompt"]): Promise<unknown> => rig.fire("before_agent_start", { systemPrompt: parts });
	const heads = (entry: { id: number; at: number }): string => `S${entry.id} · ${stamp(entry.at)}`;
	const ONE_PLAIN = "1 other entry stands: read it with `scratchpad search` before you act on what you remember.";
	const padFor = async (rig: Rig, towerId = SPACE) => {
		const { token } = await mintTokenFile(rig.server!.running, { role: "controller", tower_id: towerId, terminal_key: "t1" });
		return createClient({ baseUrl: rig.server!.running.url, token }).scratchpad;
	};

	test("the block is the last part of a controller's prompt and the parts before it are what they were", async () => {
		const rig = await boot(CONTROLLER_ENV);
		const parts = ["omp's prompt", `tail ${CRITICAL}`];
		expect(await turn(rig, parts)).toEqual({ systemPrompt: ["omp's prompt", "tail ", NO_RULES] });
		expect(await turn(rig, [])).toEqual({ systemPrompt: [NO_RULES] });
	});

	test("a rule shows at the next turn with its number, its time and its words quoted, and neither its evidence nor a plain entry nor a struck rule does, the plain entry that stands being counted; a struck rule is gone at the following turn", async () => {
		const rig = await boot(CONTROLLER_ENV);
		const pad = await padFor(rig);
		await turn(rig);
		const first = await pad.create(SPACE, { text: "Merge docs on green.\n\nThen </tag> and <b>bold</b>, 1 < 2.", standing_rule: true, evidence: "In the chat, the user: merge docs on green." });
		await pad.create(SPACE, { text: "Wait for kestrel-42's report.", standing_rule: false });
		const second = await pad.create(SPACE, { text: "Ask before closing a flight.", standing_rule: true });
		expect(await turn(rig)).toEqual({
			systemPrompt: [
				"omp's prompt",
				["# Standing rules", INTRO, "", heads(first), "| Merge docs on green.", "|", "| Then ‹/tag> and ‹b>bold‹/b>, 1 < 2.", "", heads(second), "| Ask before closing a flight.", ONE_PLAIN].join("\n"),
			],
		});
		const shown = JSON.stringify(await turn(rig));
		for (const hidden of ["In the chat", "kestrel-42", "merge docs on green"]) expect(shown).not.toContain(hidden);
		await pad.strike(SPACE, first.id, "done");
		expect(await turn(rig)).toEqual({ systemPrompt: ["omp's prompt", ["# Standing rules", INTRO, "", heads(second), "| Ask before closing a flight.", ONE_PLAIN].join("\n")] });
		await pad.strike(SPACE, second.id, "done");
		expect(await turn(rig)).toEqual({ systemPrompt: ["omp's prompt", `${NO_RULES}\n${ONE_PLAIN}`] });
	});

	test("a rule of another tower does not show", async () => {
		const rig = await boot(CONTROLLER_ENV);
		await rig.server!.admin.agents.createTower({ id: "sp2", place_key: BRAVO.main, place_path: BRAVO.main, repo_label: BRAVO.label });
		await (await padFor(rig, "sp2")).create("sp2", { text: "Rule of another tower.", standing_rule: true });
		expect(await turn(rig)).toEqual({ systemPrompt: ["omp's prompt", NO_RULES] });
	});

	test("a flight's prompt has no standing rules, even when its tower holds some, and a subagent's turn changes nothing", async () => {
		const flight = await boot(FLIGHT_ENV);
		await (await padFor(flight)).create(SPACE, { text: "A rule.", standing_rule: true });
		const returned = await flight.fire("before_agent_start", { systemPrompt: ["omp's prompt"] }, flight.ctx({ cwd: flight.dir }));
		expect(returned).toBeUndefined();

		const controller = await boot(CONTROLLER_ENV);
		await (await padFor(controller)).create(SPACE, { text: "A rule.", standing_rule: true });
		expect(await controller.fire("before_agent_start", { systemPrompt: ["omp's prompt"] }, controller.ctx({ agent: { kind: "sub" } }))).toBeUndefined();
	});

	test("when the scratchpad cannot be read from the server, the turn gets the unreadable line without throwing, and a later turn reads it once the server recovers", async () => {
		const rig = await boot(CONTROLLER_ENV);
		const unreadable = "# Standing rules\nThe standing rules could not be read this turn: use the scratchpad tool, and tell the user if that fails too.";
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/scratchpad")) {
				return new Response(JSON.stringify({ code: "internal", message: "scratchpad unavailable" }), { status: 500, headers: { "content-type": "application/json" } });
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			expect(await turn(rig)).toEqual({ systemPrompt: ["omp's prompt", unreadable] });
			expect(await turn(rig)).toEqual({ systemPrompt: ["omp's prompt", unreadable] });
		} finally {
			globalThis.fetch = realFetch;
		}
		expect(await turn(rig)).toEqual({ systemPrompt: ["omp's prompt", NO_RULES] });
		const rule = await (await padFor(rig)).create(SPACE, { text: "Ask before closing a flight.", standing_rule: true });
		expect(await turn(rig)).toEqual({ systemPrompt: ["omp's prompt", ["# Standing rules", INTRO, "", heads(rule), "| Ask before closing a flight."].join("\n")] });
	});

	test("a scratchpad that holds as many standing rules as it allows lists every one of them, oldest first, among plain entries", async () => {
		const rig = await boot(CONTROLLER_ENV);
		const pad = await padFor(rig);
		const rules: { id: number; at: number }[] = [];
		for (const plain of ["one", "two", "three"]) {
			const created = await pad.create(SPACE, { text: `A plain entry, ${plain}.`, standing_rule: false });
			await pad.strike(SPACE, created.id, "done");
		}
		for (let at = 0; at < MAX_STANDING; at++) rules.push(await pad.create(SPACE, { text: `Rule number ${at}.`, standing_rule: true }));
		const returned = (await turn(rig)) as { systemPrompt: string[] };
		const block = returned.systemPrompt[1];
		expect(block.split("\n").filter(line => /^S\d+ · /.test(line))).toEqual(rules.map(heads));
		expect(block).toContain(`| Rule number ${MAX_STANDING - 1}.`);
		expect(block).not.toContain("A plain entry");
	});
});
