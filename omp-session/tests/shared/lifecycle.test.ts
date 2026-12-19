/**
 * A session's life in the extension: its name, `/park` and the footer notice for a newer install.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { paths } from "../../../core/store/store.ts";
import type { Build } from "../../../core/host/build.ts";
import { footerNotice } from "../../shared/lifecycle.ts";
import { gitSandbox, flight } from "../../../testing/world.ts";
import { SPACE, CONTROLLER_ENV, FLIGHT_ENV, TOWER_NAME, OLD_NAME, STARTED, INSTALLED, NOTICE, type Timer, type Ctx, type Rig, boot, closeRigs } from "../../../testing/extension-rig.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("session names", () => {
	const marks = (rig: Rig): object[] => rig.session.entries.filter(entry => (entry as { customType?: string }).customType === "airport-name");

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

		const home = await boot(CONTROLLER_ENV);
		home.tower({ label: "~" });
		await home.fire("session_start");
		expect(home.session.name).toBe("\u{f084b} TOWER: HOME");

		const named = await boot({ ...FLIGHT_ENV, AIRPORT_FLIGHT: "linnet-41" });
		named.tower({ flights: [flight("linnet-41", { title: "Reading a transcript" })] });
		await named.fire("session_start");
		expect(named.session.name).toBe("\u{f001d} LINNET-41: Reading a transcript");
	});

	test("a flight's session the tower does not list yet is named from the title its launch gave", async () => {
		const rig = await boot({ ...FLIGHT_ENV, AIRPORT_FLIGHT: "linnet-41", AIRPORT_FLIGHT_TITLE: "Reading a transcript" });
		rig.session = { name: "MERGE: Merge main into a stack", source: "auto", entries: [] };
		await rig.fire("session_start");
		expect(rig.session.name).toBe("\u{f001d} LINNET-41: Reading a transcript");
	});

	test("a generated title and a name the airport gave are replaced; a name the person gave, a subagent's session and a session with no tower, an unreadable one or no flight of that id are left alone", async () => {
		const named = async (env: Record<string, string>, session: Rig["session"], prepare: (rig: Rig) => void = () => {}, ctx?: Partial<Ctx>): Promise<string | undefined> => {
			const rig = await boot(env);
			rig.session = session;
			prepare(rig);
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
		expect(await named(CONTROLLER_ENV, { entries: [] }, rig => rig.tower(null))).toBeUndefined();
		expect(await named(CONTROLLER_ENV, { entries: [] }, rig => fs.writeFileSync(paths(rig.home, SPACE).store, "{ not json"))).toBeUndefined();
		expect(await named(FLIGHT_ENV, { entries: [] }, rig => rig.tower({ flights: [flight("b")] }))).toBeUndefined();
	});
});

describe("the /park command", () => {
	test("it runs the program's park in the session's terminal and tells the person what the program said, as a warning when the program refused", async () => {
		const rig = await boot(FLIGHT_ENV);
		const park = rig.commands.get("park")!;
		rig.program({ out: "parked t7: its tab is gone\n" });
		await park.handler("", rig.ctx());
		rig.program({ err: "t7 is in no tab: nothing to park", exit: 1 });
		await park.handler("", rig.ctx());
		expect(rig.calls().map(call => call.args)).toEqual([["park"], ["park"]]);
		expect(rig.notifications).toEqual([["parked t7: its tab is gone", "info"], ["t7 is in no tab: nothing to park", "warning"]]);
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
		for (const env of [CONTROLLER_ENV, FLIGHT_ENV]) {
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
		for (const env of [CONTROLLER_ENV, FLIGHT_ENV]) {
			const rig = await boot(env);
			await rig.fire("session_start");
			await rig.fire("session_start");
			expect(rig.footer.map(timer => [timer.ms, timer.cleared])).toEqual([[60_000, true], [60_000, false]]);
		}
	});

	test("the callback clears the notice while the install is the build the session loaded, shows it when the install holds another version or commit, clears it when it is back, and does nothing while the file is missing or empty", async () => {
		for (const env of [CONTROLLER_ENV, FLIGHT_ENV]) {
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
			expect(await check(rig)).toEqual([["airport", "airport 0.2.0 (abcdef1) is installed; this session runs 0.2.0 (0123456): /restart when the input box is empty"]]);
			writeVersion(rig, "0.3.0 0123456789abcdef\n");
			expect(await check(rig)).toEqual([["airport", "airport 0.3.0 (0123456) is installed; this session runs 0.2.0 (0123456): /restart when the input box is empty"]]);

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
			"airport 0.3.0 (abcdef1) is installed; this session runs 0.2.0 (0123456): /restart when the input box is empty",
		],
		[
			"server only differs with a matching installed server binary",
			DEV_NEW,
			DEV_NEW,
			DEV_OLD.commit,
			DEV_NEW,
			"airport dev (abcdef1) is installed; the server runs 0123456: run `airport server-agent restart` in a plain terminal",
		],
		[
			"server only differs with a stale installed server binary",
			DEV_NEW,
			DEV_NEW,
			DEV_OLD.commit,
			DEV_OLD,
			"airport dev (abcdef1) is installed; the server runs 0123456: run `make airport SERVER=1` then `airport server-agent restart` in a plain terminal",
		],
		[
			"server only differs when no server-version file was recorded",
			DEV_NEW,
			DEV_NEW,
			DEV_OLD.commit,
			undefined,
			"airport dev (abcdef1) is installed; the server runs 0123456: run `airport server-agent restart` in a plain terminal",
		],
		[
			"server only differs when server-version commit is unknown",
			DEV_NEW,
			DEV_NEW,
			DEV_OLD.commit,
			DEV_UNKNOWN,
			"airport dev (abcdef1) is installed; the server runs 0123456: run `airport server-agent restart` in a plain terminal",
		],
		[
			"both session and server differ with a fresh installed server binary",
			REL_NEW,
			REL_OLD,
			REL_OLD.commit,
			REL_NEW,
			"airport 0.3.0 (abcdef1) is installed; this session runs 0.2.0 (0123456): /restart when the input box is empty; the server runs 0123456: run `airport server-agent restart` in a plain terminal",
		],
		[
			"both session and server differ with a stale installed server binary",
			DEV_NEW,
			DEV_OLD,
			DEV_OLD.commit,
			DEV_OLD,
			"airport dev (abcdef1) is installed; this session runs dev (0123456): /restart when the input box is empty; the server runs 0123456: run `make airport SERVER=1` then `airport server-agent restart` in a plain terminal",
		],
		["unreachable server commit is undefined", DEV_NEW, DEV_NEW, undefined, DEV_NEW, undefined],
		["empty server commit produces no notice", DEV_NEW, DEV_NEW, "", DEV_NEW, undefined],
		["unknown server commit produces no notice", DEV_NEW, DEV_NEW, "unknown", DEV_NEW, undefined],
		["unknown installed commit suppresses server mismatch", DEV_UNKNOWN, DEV_UNKNOWN, DEV_OLD.commit, DEV_OLD, undefined],
	])("footerNotice: %s", (_label, installed, started, serverCommit, installedServer, expected) => {
		expect(footerNotice(installed, started, serverCommit, installedServer)).toBe(expected);
	});
});
