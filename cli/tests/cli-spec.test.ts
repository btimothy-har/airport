import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { AGENT_TEXT_MARK } from "../../core/store/tickets/types.ts";
import { cleanupCliFixtures, createCliFixture, describeCli, resolveCliTargets, RUST_CLI_BIN_ENV } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

describeCli("airport CLI behaviour specs", target => {
	test("version prints the build text and unknown commands print usage without calling Herdr", async () => {
		const f = await createCliFixture();
		const ver = await f.run(target, ["version"]);
		expect(ver.code).toBe(0);
		expect(ver.stdout).toBe("none (no version file)\n");
		expect(ver.stderr).toBe("");

		const bad = await f.run(target, ["nope"]);
		expect(bad.code).toBe(1);
		expect(bad.stdout).toBe("");
		expect(bad.stderr).toStartWith("usage: airport ");
		expect(f.world.calls).toEqual([]);
	});

	test("tickets lists open and closed tickets, ticket reads one with or without workspace, and OMPCODE marks agent text", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const terminal = sp.tabs[0].terminals[0];

		const client = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await client.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const ready = await client.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Ready one", body: "about ready" });
		await client.tickets.postUpdate(ready.id, { state: "ready", text: "ready" });
		const fresh = await client.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "New one", body: "about new" });
		const old = await client.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Old one", body: "about old" });
		await client.tickets.postUpdate(old.id, { state: "closed", closed_as: "merged", text: "merged" });

		const expectedOpen = `Tickets of alpha\n\nalpha\n  ready, in queue order:\n    #${ready.id} Ready one\n  new:\n    #${fresh.id} New one\n`;
		expect(await f.run(target, ["tickets"], { env: { HC_TERMINAL_ID: terminal } })).toEqual({ code: 0, stdout: expectedOpen, stderr: "" });
		expect(f.world.ran("hc", "get")).toHaveLength(1);
		expect(f.world.ran("hc", "ls")).toEqual([]);

		expect(await f.run(target, ["tickets", "--closed"], { env: { HC_TERMINAL_ID: terminal } })).toEqual({
			code: 0,
			stdout: `${expectedOpen}  closed:\n    #${old.id} merged Old one\n`,
			stderr: "",
		});

		const one = await f.run(target, ["ticket", `#${ready.id}`]);
		expect(one.code).toBe(0);
		expect(one.stderr).toBe("");
		expect(one.stdout).toStartWith(`#${ready.id} ready Ready one\nin alpha · filed by human\n\nabout ready\n\nlog and notes:\n`);

		const marked = await f.run(target, ["ticket", `${ready.id}`], { env: { OMPCODE: "1" } });
		expect(marked.code).toBe(0);
		expect(marked.stdout).toStartWith(`${AGENT_TEXT_MARK}\n#${ready.id} ready Ready one\n`);

		expect(await f.run(target, ["ticket", "999"])).toEqual({ code: 1, stdout: "", stderr: "no ticket #999\n" });
		expect(await f.run(target, ["ticket", "bad"])).toEqual({ code: 1, stdout: "", stderr: "ticket needs a ticket number\n" });

		f.world.calls.length = 0;
		expect(await f.run(target, ["tickets"], { env: { HC_TERMINAL_ID: terminal, AIRPORT_ROLE: "flight" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport sessions read tickets with the ticket tool\n",
		});
		expect(f.world.calls).toEqual([]);
	});

	test("scratchpad prints standing and struck entries with evidence, supports --space, and refuses agents", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const terminal = sp.tabs[0].terminals[0];

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const minted = await admin.http.mintToken({ role: "controller", tower_id: "sp1", flight_id: null, terminal_key: "controller:sp1" });
		const ctrl = createClient({ baseUrl: f.server!.url, tokenFile: minted.token_file });
		await ctrl.scratchpad.create("sp1", { text: "Keep diffs small.", standing_rule: true, evidence: "Agreed in review." });
		const old = await ctrl.scratchpad.create("sp1", { text: "Old reminder.", standing_rule: false });
		await ctrl.scratchpad.strike("sp1", old.id, "done");

		const standing = await f.run(target, ["scratchpad"], { env: { HC_TERMINAL_ID: terminal } });
		expect(standing.code).toBe(0);
		expect(standing.stdout).toContain("Scratchpad of alpha (workspace sp1): 1 entry stands, 1 of them a standing rule; 1 struck.\n\nS1 ");
		expect(standing.stdout).toContain(", standing rule\n  Keep diffs small.\n  Evidence:\n    Agreed in review.\n");
		expect(standing.stdout).not.toContain("Old reminder.");

		const withStruck = await f.run(target, ["scratchpad", "--struck", "--space", "sp1"]);
		expect(withStruck.code).toBe(0);
		expect(withStruck.stdout).toContain("  ~~Old reminder.~~ [done]\n");

		expect(await f.run(target, ["scratchpad"], { env: { OMPCODE: "1" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "the scratchpad is the controller's tool: a person reads it with airport scratchpad in a terminal of their own\n",
		});
	});
});

// Commands not yet ported to Rust stay on the TypeScript target until their pieces land.
describe("airport CLI behaviour specs (ts only until ported)", () => {
	const target = resolveCliTargets({ [RUST_CLI_BIN_ENV]: "" }).targets[0]!;

	test("open tickets-tab closes a popup board, creates or selects the Tickets tab, and refuses with no workspace shown", async () => {
		const f = await createCliFixture();
		const sp = f.world.space("sp1", f.repo);
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		f.world.overlays.push("airport-tickets");

		const opened = await f.run(target, ["open", "tickets-tab"]);
		expect(opened.code).toBe(0);
		expect(opened.stdout).toBe("");
		expect(opened.stderr).toBe("");
		expect(f.world.overlays).toEqual([]);
		const ticketsTab = sp.tabs.find(tab => tab.name === "Tickets");
		expect(ticketsTab).toBeDefined();
		expect(f.world.treeOf(ticketsTab!.id)).toMatchObject({ kind: "mod", mod: "airport-tickets", props: { space: "sp1" } });
		expect(f.world.shown).toEqual({ space: "sp1", tab: ticketsTab!.id });
		expect(f.world.calls.at(-1)).toEqual(["herdr-app", "do", "airport-tickets.focus"]);

		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		const selected = await f.run(target, ["open", "tickets-tab"]);
		expect(selected.code).toBe(0);
		expect(sp.tabs.filter(tab => tab.name === "Tickets")).toHaveLength(1);
		expect(f.world.shown).toEqual({ space: "sp1", tab: ticketsTab!.id });

		f.world.closeTab(ticketsTab!.id);
		const popup = await f.run(target, ["open", "tickets"]);
		expect(popup.code).toBe(0);
		expect(f.world.overlays).toEqual(["airport-tickets"]);

		f.world.shown = { space: null, tab: null };
		const none = await f.run(target, ["open", "tickets-tab"]);
		expect(none.code).toBe(1);
		expect(none.stdout).toBe("");
		expect(none.stderr).toBe("open tickets needs a workspace\n");
	});
});

describe("cli-spec harness contract", () => {
	test("an unknown stand-in command fails the test hard even when the command under test exits 0", async () => {
		const f = await createCliFixture();
		await expect(
			f.run({ name: "probe", cmd: ["/bin/sh", "-c", "hc bogus-subcommand; exit 0"] }, []),
		).rejects.toThrow("unexpected stand-in command(s): unexpected command: hc bogus-subcommand");
		expect(f.unexpected).toEqual(["unexpected command: hc bogus-subcommand"]);
	});

	test("resolveCliTargets resolves relative, absolute, and default Rust paths, skips empty or absent default, and throws on explicit missing paths", () => {
		const rel = "program/cli/cli.ts";
		const resolved = resolveCliTargets({ [RUST_CLI_BIN_ENV]: rel });
		expect(resolved.skippedRust).toBeUndefined();
		expect(resolved.targets.map(t => t.name)).toEqual(["ts", "rust"]);
		expect(resolved.targets[1]?.cmd).toEqual([path.resolve(rel)]);

		const empty = resolveCliTargets({ [RUST_CLI_BIN_ENV]: "  " });
		expect(empty.targets.map(t => t.name)).toEqual(["ts"]);
		expect(empty.skippedRust).toContain("is empty");

		const existingDefault = path.resolve(import.meta.dir, "../../program/cli/cli.ts");
		const present = resolveCliTargets({}, existingDefault);
		expect(present.skippedRust).toBeUndefined();
		expect(present.targets.map(t => t.name)).toEqual(["ts", "rust"]);
		expect(present.targets[1]?.cmd).toEqual([existingDefault]);

		const absent = resolveCliTargets({}, "/nonexistent/default-airport-bin");
		expect(absent.targets.map(t => t.name)).toEqual(["ts"]);
		expect(absent.skippedRust).toContain("rust binary absent at /nonexistent/default-airport-bin");

		expect(() => resolveCliTargets({ [RUST_CLI_BIN_ENV]: "/nonexistent/airport-cli-bin" })).toThrow(
			"AIRPORT_RUST_CLI_BIN points to missing binary: /nonexistent/airport-cli-bin",
		);
	});
});
