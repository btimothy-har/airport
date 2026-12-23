/**
 * The controller's `/scratchpad` command.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as path from "node:path";
import { createClient } from "../../../client/index.ts";
import { entryHead, scratchpadSummary } from "../../../core/format/text.ts";
import { type Entry } from "../../../core/store/scratchpad.ts";
import { toScratchpadEntry } from "../../../core/store/server-map.ts";
import { mintTokenFile } from "../../../testing/server.ts";
import { gitSandbox } from "../../../testing/world.ts";
import { SPACE, TOWER, CONTROLLER_ENV, FLIGHT_ENV, OMP_NODE_MODULES, type Command, type Rig, boot, closeRigs } from "../../../testing/extension-rig.ts";

gitSandbox();
beforeAll(async () => {
	// Sibling server tests mock the bare decoder specifier globally in the same bun test process; restore the real decoder from pinned omp.
	if (!OMP_NODE_MODULES) return;
	const realDecoder = await import(path.join(OMP_NODE_MODULES, "@oh-my-pi", "pi-tui", "src", "driver", "input", "decoder.ts"));
	mock.module("@oh-my-pi/pi-tui/driver/input/decoder", () => realDecoder);
});
afterEach(closeRigs);
afterAll(closeRigs);

describe("the /scratchpad command", () => {
	const ONLY_INTERACTIVE: [string, string] = ["scratchpad: only in the interactive session", "warning"];
	const command = (rig: Rig): Command => rig.commands.get("scratchpad")!;
	/** The rows of the `at`th view mounted, wide enough for no wrapping, as one text. */
	const shown = (rig: Rig, at = 0): string => rig.overlays[at].component.render(200).join("\n");
	const padFor = async (rig: Rig) => {
		const { token } = await mintTokenFile(rig.server!.running, { role: "controller", tower_id: rig.space });
		return createClient({ baseUrl: rig.server!.running.url, token }).scratchpad;
	};
	const openView = async (rig: Rig, args = "", baseCtx = rig.ctx()): Promise<{ closed: Promise<void> }> => {
		const mounted = Promise.withResolvers<void>();
		const ctx = {
			...baseCtx,
			ui: {
				...baseCtx.ui,
				custom: (...customArgs: Parameters<typeof baseCtx.ui.custom>) => {
					const promise = baseCtx.ui.custom(...customArgs);
					mounted.resolve();
					return promise;
				},
			},
		};
		const closed = command(rig).handler(args, ctx);
		await mounted.promise;
		return { closed };
	};
	const allEntries = async (rig: Rig): Promise<Entry[]> => (await (await padFor(rig)).list(rig.space, { all: true })).entries.map(toScratchpadEntry);
	/** A standing rule, a plain entry and a struck entry; the entries as the store has them. */
	const seed = async (rig: Rig): Promise<{ rule: Entry; plain: Entry; struck: Entry }> => {
		const pad = await padFor(rig);
		await pad.create(rig.space, { text: "Merge docs on green.", standing_rule: true });
		await pad.create(rig.space, { text: "Wait for kestrel-42's report.", standing_rule: false });
		const old = await pad.create(rig.space, { text: "An old yes for the parser.", standing_rule: false });
		await pad.strike(rig.space, old.id, "done");
		const [rule, plain, struck] = await allEntries(rig);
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
		const { rule, plain, struck } = await seed(rig);
		const summary = scratchpadSummary(rig.space, TOWER.label, await allEntries(rig));
		expect(summary).toStartWith(`Scratchpad of alpha (workspace ${rig.space}): `);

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
		const mounted = Promise.withResolvers<void>();
		const baseCtx = rig.ctx();
		const ctx = {
			...baseCtx,
			ui: {
				...baseCtx.ui,
				custom: (...customArgs: Parameters<typeof baseCtx.ui.custom>) => {
					const promise = baseCtx.ui.custom(...customArgs);
					mounted.resolve();
					return promise;
				},
			},
		};
		const first = command(rig).handler("", ctx);
		const second = command(rig).handler("", rig.ctx());
		await second;
		await mounted.promise;
		expect(rig.overlays).toHaveLength(1);
		expect(rig.notifications).toEqual([["scratchpad: it is open already", "warning"]]);
		rig.overlays[0].component.handleInput("q");
		await first;
	});

	test("outside the interactive main session it notifies one line and opens nothing, and its arguments change nothing", async () => {
		const rig = await boot(CONTROLLER_ENV);
		const { struck } = await seed(rig);
		for (const over of [{ mode: "print" }, { mode: "rpc" }, { agent: { kind: "sub" as const } }, { mode: "print", agent: { kind: "sub" as const } }]) {
			await command(rig).handler("struck", rig.ctx(over));
			await command(rig).handler("", rig.ctx(over));
		}
		expect(rig.notifications).toEqual(Array.from({ length: 8 }, () => ONLY_INTERACTIVE));
		expect(rig.overlays).toHaveLength(0);

		const { closed } = await openView(rig, "struck");
		expect(rig.overlays).toHaveLength(1);
		expect(shown(rig)).not.toContain(entryHead(struck));
		rig.overlays[0].component.handleInput("q");
		await closed;
	});

	test("when the scratchpad cannot be read from the server it notifies one warning line and opens nothing, and a later call opens the view once it recovers", async () => {
		const rig = await boot(CONTROLLER_ENV);
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/scratchpad")) {
				return new Response(JSON.stringify({ code: "internal", message: "scratchpad unavailable" }), { status: 500, headers: { "content-type": "application/json" } });
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			await command(rig).handler("", rig.ctx());
		} finally {
			globalThis.fetch = realFetch;
		}
		expect(rig.notifications).toHaveLength(1);
		expect(rig.notifications[0][0]).toStartWith("scratchpad: ");
		expect(rig.notifications[0][1]).toBe("warning");
		expect(rig.overlays).toHaveLength(0);

		const { closed } = await openView(rig);
		expect(rig.overlays).toHaveLength(1);
		expect(rig.notifications).toHaveLength(1);
		rig.overlays[0].component.handleInput("q");
		await closed;
	});

	test("a boot with no tower opens the view, headed by the workspace alone, with no notification", async () => {
		const rig = await boot(CONTROLLER_ENV);
		const db = new Database(path.join(rig.server!.running.home, "airport.db"), { create: false });
		try {
			db.run("PRAGMA foreign_keys = OFF");
			db.run("DELETE FROM tower_state WHERE tower_id = ?", [rig.space]);
			db.run("DELETE FROM towers WHERE id = ?", [rig.space]);
		} finally {
			db.close();
		}
		const { closed } = await openView(rig);
		expect(rig.overlays).toHaveLength(1);
		expect(rig.overlays[0].component.render(200)[0]).toStartWith(`Scratchpad of workspace ${rig.space}: `);
		expect(rig.notifications).toEqual([]);
		rig.overlays[0].component.handleInput("q");
		await closed;
	});

	test("the view shows the entries as they were when it opened, and an entry written while it is open shows in the next view", async () => {
		const rig = await boot(CONTROLLER_ENV);
		await seed(rig);
		const { closed } = await openView(rig);
		await (await padFor(rig)).create(rig.space, { text: "A late entry.", standing_rule: false });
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
		await seed(rig);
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
