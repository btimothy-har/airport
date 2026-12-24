/**
 * A session's life in the extension: its name, `/park` and the footer notice for a newer install.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Build } from "../../../core/host/build.ts";
import { footerNotice } from "../../shared/lifecycle.ts";
import { gitSandbox } from "../../../testing/world.ts";
import { ALPHA, NOW, CONTROLLER_ENV, SERVER_FLIGHT_ENV, TOWER_NAME, OLD_NAME, STARTED, INSTALLED, NOTICE, type Timer, type Ctx, type Rig, boot, closeRigs } from "../../../testing/extension-rig.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("session names", () => {
	const marks = (rig: Rig): object[] => rig.session.entries.filter(entry => (entry as { customType?: string }).customType === "airport-name");
	const flightRecord = (id: string, title = "t") => ({
		callsign: id,
		title,
		charter: "c",
		repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main },
		terminal: "t7",
		launched: NOW,
		copy: { kind: "full" as const, path: "/s/wt", branch: "wt/20260101-000000", base: "refs/remotes/origin/main" },
	});

	test("a controller's session is named after its workspace in capitals, the home tower's HOME, and a flight's after its id in capitals and its title, at start and after a switch, each name marked once", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.fire("session_start");
		expect(controller.session.name).toBe(TOWER_NAME);
		// `/new` starts a session with no name and no entries.
		controller.session = { entries: [] };
		await controller.fire("session_switch");
		expect(controller.session.name).toBe(TOWER_NAME);
		await controller.fire("session_switch");
		expect(marks(controller)).toEqual([{ type: "custom", customType: "airport-name", data: { name: TOWER_NAME } }]);

		const homeTower = (await controller.server!.admin.agents.createTower({
			place_key: `${ALPHA.main}/home`,
			label: "~",
		})).id;
		const home = await boot({ ...CONTROLLER_ENV, AIRPORT_SPACE: homeTower }, { server: { running: controller.server!.running } });
		await home.fire("session_start");
		expect(home.session.name).toBe("\u{f084b} TOWER: HOME");

		const named = await boot({ ...SERVER_FLIGHT_ENV, AIRPORT_FLIGHT: "linnet-41" }, { server: { flightTitle: "Reading a transcript" } });
		await named.fire("session_start");
		expect(named.session.name).toBe("\u{f001d} LINNET-41: Reading a transcript");
	});

	test("a flight's session the tower does not list yet is named from the title its launch gave", async () => {
		const rig = await boot({ ...SERVER_FLIGHT_ENV, AIRPORT_FLIGHT: "linnet-41", AIRPORT_FLIGHT_TITLE: "Reading a transcript" });
		const listed = (await rig.server!.admin.agents.listFlights(rig.space)).find(f => f.callsign === "linnet-41");
		if (listed) await rig.server!.admin.agents.deleteFlight(rig.space, listed.id);
		rig.session = { name: "MERGE: Merge main into a stack", source: "auto", entries: [] };
		await rig.fire("session_start");
		expect(rig.session.name).toBe("\u{f001d} LINNET-41: Reading a transcript");
	});

	test("a generated title and a name the airport gave are replaced; a name the person gave, a subagent's session and a session with no tower, an unreachable server or no flight of that id are left alone", async () => {
		const named = async (env: Record<string, string>, session: Rig["session"], prepare: (rig: Rig) => void | Promise<void> = () => {}, ctx?: Partial<Ctx>, opts?: { tower?: boolean }): Promise<string | undefined> => {
			const rig = await boot(env, opts);
			rig.session = session;
			await prepare(rig);
			await rig.fire("session_start", {}, rig.ctx(ctx));
			return rig.session.name;
		};
		const ours = (name: string): object => ({ type: "custom", customType: "airport-name", data: { name } });
		expect(await named(CONTROLLER_ENV, { name: "PROMPT: Print system prompt", source: "auto", entries: [] })).toBe(TOWER_NAME);
		// The workspace was renamed since the airport named the session.
		expect(await named(CONTROLLER_ENV, { name: OLD_NAME, source: "user", entries: [ours(OLD_NAME)] })).toBe(TOWER_NAME);
		// The person renamed it after the airport did.
		expect(await named(CONTROLLER_ENV, { name: "My tower", source: "user", entries: [ours(OLD_NAME)] })).toBe("My tower");
		// Only the latest mark counts: renamed twice, the name of the second mark is the airport's, that of the first is not.
		const mid = "\u{f084b} TOWER: MID";
		expect(await named(CONTROLLER_ENV, { name: mid, source: "user", entries: [ours(OLD_NAME), ours(mid)] })).toBe(TOWER_NAME);
		expect(await named(CONTROLLER_ENV, { name: OLD_NAME, source: "user", entries: [ours(OLD_NAME), ours(mid)] })).toBe(OLD_NAME);
		expect(await named(CONTROLLER_ENV, { name: "NOTES: MY OWN TOWER", source: "user", entries: [] })).toBe("NOTES: MY OWN TOWER");
		// A name of no recorded source counts as the person's.
		expect(await named(CONTROLLER_ENV, { name: "Mine", entries: [] })).toBe("Mine");
		expect(await named(CONTROLLER_ENV, { entries: [] }, () => {}, { agent: { kind: "sub" } })).toBeUndefined();
		expect(await named(CONTROLLER_ENV, { entries: [] }, () => {}, undefined, { tower: false })).toBeUndefined();
		expect(await named(CONTROLLER_ENV, { entries: [] }, rig => rig.server!.running.stop())).toBeUndefined();
		expect(await named(SERVER_FLIGHT_ENV, { entries: [] }, async rig => {
			const listedA = (await rig.server!.admin.agents.listFlights(rig.space)).find(f => f.callsign === "a");
			if (listedA) await rig.server!.admin.agents.deleteFlight(rig.space, listedA.id);
			await rig.server!.admin.agents.createFlight(rig.space, flightRecord("b"));
		})).toBeUndefined();
		expect(await named({ ...SERVER_FLIGHT_ENV, AIRPORT_FLIGHT_ID: "" }, { entries: [] })).toBeUndefined();
	}, 15_000);
});

describe("the /park command", () => {
	test("a flight's /park posts to the machine park route without spawning the CLI, notifies info or scrubbed refusal warning, and hides 500 details", async () => {
		const rig = await boot(SERVER_FLIGHT_ENV);
		const flightId = (await rig.server!.admin.agents.listFlights(rig.space)).find(f => f.callsign === "a")!.id;
		const park = rig.commands.get("park")!;
		const realFetch = globalThis.fetch;
		const seen: { url: string; method?: string }[] = [];
		const responses = [
			() => new Response(JSON.stringify({ terminal: "t7", text: "parked t7: its tab is gone" }), { status: 200, headers: { "content-type": "application/json" } }),
			() => new Response(JSON.stringify({ error: "conflict", message: "t7 is in no tab: nothing to park\u0007" }), { status: 409, headers: { "content-type": "application/json" } }),
			() => new Response(JSON.stringify({ error: "herdr_app_error", message: "herdr-app failed: no window" }), { status: 502, headers: { "content-type": "application/json" } }),
			() => new Response(JSON.stringify({ error: "internal_error", message: "SECRET-RAW-500" }), { status: 500, headers: { "content-type": "application/json" } }),
		];
		let index = 0;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith(`/api/v1/machine/towers/${rig.space}/flights/${flightId}/park`)) {
				seen.push({ url, method: init?.method });
				return responses[index++]!();
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			for (let i = 0; i < responses.length; i++) await park.handler("", rig.ctx());
			await park.handler("", rig.ctx({ agent: { kind: "sub" } }));
			expect(seen).toEqual(Array(responses.length).fill({ url: `${rig.server!.running.url}/api/v1/machine/towers/${rig.space}/flights/${flightId}/park`, method: "POST" }));
			expect(rig.notifications).toEqual([
				["parked t7: its tab is gone", "info"],
				["t7 is in no tab: nothing to park\uFFFD", "warning"],
				["herdr-app failed: no window", "warning"],
				["the airport server returned an error", "warning"],
			]);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test.each([
		["controller", CONTROLLER_ENV, "park is a flight's command: a tower's terminal is a tab"],
		["pilot without a flight id", { ...SERVER_FLIGHT_ENV, AIRPORT_FLIGHT_ID: "" }, "this session has no flight id (AIRPORT_FLIGHT_ID is not set): start the flight again"],
	])("/park warns a %s without calling the server or spawning the CLI", async (_role, env, warning) => {
		const rig = await boot(env);
		const park = rig.commands.get("park")!;
		const realFetch = globalThis.fetch;
		const machineCalls: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/machine/")) machineCalls.push(url);
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			await park.handler("", rig.ctx());
			expect(rig.notifications).toEqual([[warning, "warning"]]);
			expect(machineCalls).toEqual([]);
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});

describe("the footer notice", () => {
	const writeVersion = (rig: Rig, text: string): void => fs.writeFileSync(path.join(rig.dir, "version"), text);
	const live = (rig: Rig): Timer => {
		const found = rig.footer.filter(timer => !timer.cleared);
		expect(found).toHaveLength(1);
		return found[0];
	};
	/** Runs the live timer's callback once and gives the status calls it made. */
	const check = async (rig: Rig): Promise<[string, string | undefined][]> => {
		const before = rig.statuses.length;
		await live(rig).run();
		return rig.statuses.slice(before);
	};

	test("a main session's start starts one timer at 60 s, in either role, and a subagent's starts none", async () => {
		for (const env of [CONTROLLER_ENV, SERVER_FLIGHT_ENV]) {
			const rig = await boot(env);
			expect(rig.footer).toEqual([]);
			await rig.fire("session_start");
			expect(rig.footer.map(timer => [timer.ms, timer.cleared, typeof timer.run])).toEqual([[60_000, false, "function"]]);
			expect(rig.statuses).toEqual([]);

			const sub = await boot(env);
			await sub.fire("session_start", {}, sub.ctx({ agent: { kind: "sub" } }));
			expect(sub.footer).toEqual([]);
			expect(sub.statuses).toEqual([]);
		}
	});

	test("a second session start clears the first timer and starts another", async () => {
		for (const env of [CONTROLLER_ENV, SERVER_FLIGHT_ENV]) {
			const rig = await boot(env);
			await rig.fire("session_start");
			await rig.fire("session_start");
			expect(rig.footer.map(timer => [timer.ms, timer.cleared])).toEqual([[60_000, true], [60_000, false]]);
		}
	});

	test("the callback clears the notice while the install is the build the session loaded, shows it when the install holds another version or commit, clears it when it is back, and does nothing while the file is missing or empty", async () => {
		for (const env of [CONTROLLER_ENV, SERVER_FLIGHT_ENV]) {
			const rig = await boot(env);
			await rig.fire("session_start");
			expect(await check(rig)).toEqual([["airport", undefined]]);

			writeVersion(rig, INSTALLED);
			expect(await check(rig)).toEqual([["airport", NOTICE]]);
			expect(await check(rig)).toEqual([["airport", NOTICE]]);
			writeVersion(rig, STARTED);
			expect(await check(rig)).toEqual([["airport", undefined]]);

			// A new commit of the same version, and a new version of the same commit, are each another build.
			writeVersion(rig, "0.2.0 abcdef1234567890\n");
			expect(await check(rig)).toEqual([["airport", NOTICE]]);
			writeVersion(rig, "0.3.0 0123456789abcdef\n");
			expect(await check(rig)).toEqual([["airport", NOTICE]]);

			// An install in the middle of its rewrite leaves no file, or an empty one: the notice stays as it is.
			fs.rmSync(path.join(rig.dir, "version"));
			expect(await check(rig)).toEqual([]);
			writeVersion(rig, "");
			expect(await check(rig)).toEqual([]);
			writeVersion(rig, INSTALLED);
			expect(await check(rig)).toEqual([["airport", NOTICE]]);
		}
	});

	const DEV_NEW: Build = { version: "dev", commit: "abcdef1234567890" };
	const DEV_OLD: Build = { version: "dev", commit: "0123456789abcdef" };
	const REL_NEW: Build = { version: "0.3.0", commit: "abcdef1234567890" };
	const REL_OLD: Build = { version: "0.2.0", commit: "0123456789abcdef" };
	const DEV_UNKNOWN: Build = { version: "dev", commit: "unknown" };

	test.each<[string, Build, Build | undefined, string | undefined, Build | undefined, string | undefined]>([
		["matching builds produce no notice", DEV_NEW, DEV_NEW, DEV_NEW.commit, DEV_NEW, undefined],
		[
			"session only differs",
			REL_NEW,
			REL_OLD,
			REL_NEW.commit,
			REL_NEW,
			"airport was updated: /restart this session when the input box is empty",
		],
		[
			"server only differs with a matching installed server binary",
			DEV_NEW,
			DEV_NEW,
			DEV_OLD.commit,
			DEV_NEW,
			"airport was updated: run `airport server-agent restart` in a plain terminal",
		],
		[
			"server only differs with a stale installed server binary",
			DEV_NEW,
			DEV_NEW,
			DEV_OLD.commit,
			DEV_OLD,
			"airport was updated: in a terminal, run `make airport SERVER=1` then `airport server-agent restart`",
		],
		[
			"server only differs when no server-version file was recorded",
			DEV_NEW,
			DEV_NEW,
			DEV_OLD.commit,
			undefined,
			"airport was updated: run `airport server-agent restart` in a plain terminal",
		],
		[
			"server only differs when server-version commit is unknown",
			DEV_NEW,
			DEV_NEW,
			DEV_OLD.commit,
			DEV_UNKNOWN,
			"airport was updated: run `airport server-agent restart` in a plain terminal",
		],
		[
			"both session and server differ with a fresh installed server binary",
			REL_NEW,
			REL_OLD,
			REL_OLD.commit,
			REL_NEW,
			"airport was updated: /restart (empty input); terminal: `airport server-agent restart`",
		],
		[
			"both session and server differ with a stale installed server binary",
			DEV_NEW,
			DEV_OLD,
			DEV_OLD.commit,
			DEV_OLD,
			"airport updated: /restart (no draft); shell: make airport SERVER=1 then airport server-agent restart",
		],
		["unreachable server commit is undefined", DEV_NEW, DEV_NEW, undefined, DEV_NEW, undefined],
		["empty server commit produces no notice", DEV_NEW, DEV_NEW, "", DEV_NEW, undefined],
		["unknown server commit produces no notice", DEV_NEW, DEV_NEW, "unknown", DEV_NEW, undefined],
		["unknown installed commit suppresses server mismatch", DEV_UNKNOWN, DEV_UNKNOWN, DEV_OLD.commit, DEV_OLD, undefined],
	])("footerNotice: %s", (_label, installed, started, serverCommit, installedServer, expected) => {
		const notice = footerNotice(installed, started, serverCommit, installedServer);
		if (expected !== undefined) expect(notice?.length).toBeLessThanOrEqual(100);
		expect(notice).toBe(expected);
	});
});
