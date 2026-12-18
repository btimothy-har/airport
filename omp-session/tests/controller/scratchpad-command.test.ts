/**
 * The controller's `/scratchpad` command.
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { paths } from "../../../core/store/store.ts";
import { entryHead, scratchpadSummary } from "../../../core/format/text.ts";
import { gitSandbox } from "../../../testing/world.ts";
import { type Entry, SCRATCHPAD_FILE } from "../../../core/store/scratchpad.ts";
import { SPACE, TOWER, CONTROLLER_ENV, FLIGHT_ENV, type Command, type Rig, boot, closeRigs } from "../../../testing/extension-rig.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("the /scratchpad command", () => {
	const START = 1_700_000_000_000;
	const ONLY_INTERACTIVE: [string, string] = ["scratchpad: only in the interactive session", "warning"];
	const command = (rig: Rig): Command => rig.commands.get("scratchpad")!;
	/** The rows of the `at`th view mounted, wide enough for no wrapping, as one text. */
	const shown = (rig: Rig, at = 0): string => rig.overlays[at].component.render(200).join("\n");
	const openView = async (rig: Rig, args = "", ctx = rig.ctx()): Promise<{ closed: Promise<void> }> => {
		const before = rig.overlays.length;
		const closed = command(rig).handler(args, ctx);
		for (let i = 0; i < 10 && rig.overlays.length === before; i++) await Promise.resolve();
		return { closed };
	};
	/** A standing rule, a plain entry and a struck entry; the entries as the store has them. */
	const seed = (rig: Rig): { rule: Entry; plain: Entry; struck: Entry } => {
		rig.scratchpad.write(SPACE, "Merge docs on green.", true, START);
		rig.scratchpad.write(SPACE, "Wait for kestrel-42's report.", false, START + 1);
		const old = rig.scratchpad.write(SPACE, "An old yes for the parser.", false, START + 2);
		rig.scratchpad.strike(SPACE, old.id, "done", START + 3);
		const [rule, plain, struck] = rig.scratchpad.all(SPACE);
		return { rule, plain, struck };
	};

	test("a controller registers it with a description beside /park, a flight registers only /park, and a boot without a role registers none", async () => {
		const controller = await boot(CONTROLLER_ENV);
		expect([...controller.commands.keys()]).toEqual(["park", "scratchpad"]);
		expect(command(controller).description).toBe("Show this tower's scratchpad (s shows or hides struck entries, q closes)");
		expect([...(await boot(FLIGHT_ENV)).commands.keys()]).toEqual(["park"]);
		expect((await boot({ AIRPORT_ROLE: undefined, AIRPORT_SPACE: SPACE })).commands.size).toBe(0);
	});

	test("it opens a full-screen view that shows the count line, the rule and the plain entry, shows the struck entry on `s`, closes on `q` and opens again", async () => {
		const rig = await boot(CONTROLLER_ENV);
		const { rule, plain, struck } = seed(rig);
		const summary = scratchpadSummary(SPACE, TOWER.label, rig.scratchpad.all(SPACE));
		expect(summary).toStartWith(`Scratchpad of alpha (workspace ${SPACE}): `);

		const { closed } = await openView(rig);
		expect(rig.overlays).toHaveLength(1);
		expect(rig.overlays[0].options).toEqual({ overlay: true, fullscreen: true, mouse: "off" });
		const first = shown(rig);
		expect(first).toContain(summary);
		for (const text of [entryHead(rule), "Merge docs on green.", entryHead(plain), "Wait for kestrel-42's report."]) expect(first).toContain(text);
		expect(first).not.toContain(entryHead(struck));

		const view = rig.overlays[0].component;
		view.handleInput("s");
		expect(shown(rig)).toContain(entryHead(struck));
		view.handleInput("s");
		expect(shown(rig)).not.toContain(entryHead(struck));
		view.handleInput("q");
		await closed;

		const { closed: again } = await openView(rig);
		expect(rig.overlays).toHaveLength(2);
		rig.overlays[1].component.handleInput("\x1b");
		await again;
		expect(rig.notifications).toEqual([]);
	});

	test("a call while the view is open notifies that it is open and mounts no second view", async () => {
		const rig = await boot(CONTROLLER_ENV);
		const { closed } = await openView(rig);
		await command(rig).handler("", rig.ctx());
		expect(rig.notifications).toEqual([["scratchpad: it is open already", "warning"]]);
		expect(rig.overlays).toHaveLength(1);
		rig.overlays[0].component.handleInput("q");
		await closed;
	});

	test("two calls with no await between them mount one view and notify that it is open already", async () => {
		const rig = await boot(CONTROLLER_ENV);
		const first = command(rig).handler("", rig.ctx());
		const second = command(rig).handler("", rig.ctx());
		await second;
		for (let i = 0; i < 10 && rig.overlays.length === 0; i++) await Promise.resolve();
		expect(rig.overlays).toHaveLength(1);
		expect(rig.notifications).toEqual([["scratchpad: it is open already", "warning"]]);
		rig.overlays[0].component.handleInput("q");
		await first;
	});

	test("outside the interactive main session it notifies one line and opens nothing, and its arguments change nothing", async () => {
		const rig = await boot(CONTROLLER_ENV);
		seed(rig);
		for (const over of [{ mode: "print" }, { mode: "rpc" }, { agent: { kind: "sub" as const } }, { mode: "print", agent: { kind: "sub" as const } }]) {
			await command(rig).handler("struck", rig.ctx(over));
			await command(rig).handler("", rig.ctx(over));
		}
		expect(rig.notifications).toEqual(Array.from({ length: 8 }, () => ONLY_INTERACTIVE));
		expect(rig.overlays).toHaveLength(0);

		const { closed } = await openView(rig, "struck");
		expect(rig.overlays).toHaveLength(1);
		expect(shown(rig)).not.toContain(entryHead(rig.scratchpad.all(SPACE)[2]));
		rig.overlays[0].component.handleInput("q");
		await closed;
	});

	test("a scratchpad file that cannot be read notifies one plain line and opens nothing, and the call after it is repaired opens the view", async () => {
		const rig = await boot(CONTROLLER_ENV, { before: home => fs.writeFileSync(path.join(home, SCRATCHPAD_FILE), "this is not a database, only text") });
		await command(rig).handler("", rig.ctx());
		expect(rig.notifications).toEqual([["scratchpad: the scratchpad could not be read", "warning"]]);
		expect(rig.overlays).toHaveLength(0);

		fs.rmSync(path.join(rig.home, SCRATCHPAD_FILE));
		const { closed } = await openView(rig);
		expect(rig.overlays).toHaveLength(1);
		expect(rig.notifications).toHaveLength(1);
		rig.overlays[0].component.handleInput("q");
		await closed;
	});

	test("a scratchpad file of a newer version notifies the refusal's own line and opens nothing", async () => {
		const rig = await boot(CONTROLLER_ENV, {
			before: home => {
				const db = new Database(path.join(home, SCRATCHPAD_FILE));
				db.exec("PRAGMA user_version = 99");
				db.close();
			},
		});
		await command(rig).handler("", rig.ctx());
		expect(rig.notifications).toEqual([["scratchpad: scratchpad.db has version 99, which this airport does not read (it reads 1): restart this session if a newer airport is installed", "warning"]]);
		expect(rig.overlays).toHaveLength(0);
	});

	test("a boot with no tower file and one with a tower file that cannot be read both open the view, headed by the workspace alone, with no notification", async () => {
		const rigs = [await boot(CONTROLLER_ENV, { tower: false }), await boot(CONTROLLER_ENV)];
		fs.writeFileSync(paths(rigs[1].home, SPACE).store, "{ not json");
		for (const rig of rigs) {
			const { closed } = await openView(rig);
			expect(rig.overlays).toHaveLength(1);
			expect(rig.overlays[0].component.render(200)[0]).toStartWith(`Scratchpad of workspace ${SPACE}: `);
			expect(rig.notifications).toEqual([]);
			rig.overlays[0].component.handleInput("q");
			await closed;
		}
	});

	test("the view shows the entries as they were when it opened, and an entry written while it is open shows in the next view", async () => {
		const rig = await boot(CONTROLLER_ENV);
		seed(rig);
		const { closed } = await openView(rig);
		rig.scratchpad.write(SPACE, "A late entry.", false, START + 10);
		expect(shown(rig, 0)).not.toContain("A late entry.");
		rig.overlays[0].component.handleInput("q");
		await closed;

		const { closed: again } = await openView(rig);
		expect(shown(rig, 1)).toContain("A late entry.");
		rig.overlays[1].component.handleInput("q");
		await again;
	});

	test("an empty scratchpad still opens the view, which says there are no entries", async () => {
		const rig = await boot(CONTROLLER_ENV);
		const { closed } = await openView(rig);
		expect(rig.overlays).toHaveLength(1);
		const text = shown(rig);
		expect(text).toContain("No entries.");
		expect(text).toContain("0 entries stand");
		expect(rig.notifications).toEqual([]);
		rig.overlays[0].component.handleInput("q");
		await closed;
	});

	test("nothing reaches the model: no message, no user message, no entry in the session", async () => {
		const rig = await boot(CONTROLLER_ENV);
		seed(rig);
		const { closed } = await openView(rig);
		const view = rig.overlays[0].component;
		for (const key of ["s", "\x1b[B", "\x1b[6~", "g", "s"]) view.handleInput(key);
		view.handleInput("q");
		await closed;
		expect(rig.messages).toEqual([]);
		expect(rig.sent).toEqual([]);
		expect(rig.session.entries).toEqual([]);
	});

	test("a view that cannot be shown notifies one line and the next call still works", async () => {
		const rig = await boot(CONTROLLER_ENV);
		const failing = rig.ctx();
		await command(rig).handler("", { ...failing, ui: { ...failing.ui, custom: () => Promise.reject(new Error("no screen")) } });
		expect(rig.notifications).toEqual([["scratchpad: the view could not be shown", "warning"]]);
		expect(rig.overlays).toHaveLength(0);

		const { closed } = await openView(rig);
		expect(rig.overlays).toHaveLength(1);
		rig.overlays[0].component.handleInput("q");
		await closed;
		expect(rig.notifications).toHaveLength(1);
	});
});
