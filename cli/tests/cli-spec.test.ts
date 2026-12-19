import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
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

	test("tickets lists open and closed tickets, ticket reads full metadata/timeline with or without workspace, and OMPCODE marks agent text", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const terminal = sp.tabs[0].terminals[0];

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const ctrlTok = await admin.http.mintToken({ role: "controller", tower_id: "sp1", flight_id: null, terminal_key: "controller:sp1" });
		const ctrl = createClient({ baseUrl: f.server!.url, tokenFile: ctrlTok.token_file });
		const pilotTok = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "owl-1", terminal_key: "t9" });
		const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotTok.token_file });
		await ctrl.agents.upsertFlight("sp1", "owl-1", {
			id: "owl-1",
			title: "Mend roof",
			charter: "fix it",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal: "t9",
			launched: 1000,
			copy: { kind: "full", path: f.repo, branch: "feat/x", base: "main" },
		});

		const dep = await ctrl.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Dep one", body: "dep body" });
		const ready = await ctrl.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Ready one", body: "about ready", labels: ["bug"], waits_for: [dep.id] });
		await ctrl.tickets.postUpdate(ready.id, { state: "ready", text: "" });
		await pilot.tickets.postUpdate(ready.id, { state: "claimed", text: "", branch: "feat/x" });
		await pilot.tickets.postUpdate(ready.id, { state: "claimed", text: "starting\nline two" });
		const queued = await ctrl.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Queued one", body: "queued" });
		await ctrl.tickets.postUpdate(queued.id, { state: "ready", text: "" });
		const old = await ctrl.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Old one", body: "about old" });
		await ctrl.tickets.postUpdate(old.id, { state: "closed", closed_as: "merged", text: "merged" });

		const expectedOpen = `Tickets of alpha\n\nalpha\n  ready, in queue order:\n    #${queued.id} Queued one\n  claimed and done:\n    #${ready.id} claimed Ready one · labels bug · waits for #${dep.id} · held by owl-1 · Mend roof · branch feat/x\n  new:\n    #${dep.id} Dep one\n`;
		expect(await f.run(target, ["tickets"], { env: { HC_TERMINAL_ID: terminal } })).toEqual({ code: 0, stdout: expectedOpen, stderr: "" });
		expect(f.world.ran("hc", "get")).toHaveLength(1);
		expect(f.world.ran("hc", "ls")).toEqual([]);
		expect(await f.run(target, ["tickets"], { env: { HC_TERMINAL_ID: terminal, OMPCODE: "1" } })).toEqual({ code: 0, stdout: `${AGENT_TEXT_MARK}\n${expectedOpen}`, stderr: "" });

		expect(await f.run(target, ["tickets", "--closed"], { env: { HC_TERMINAL_ID: terminal } })).toEqual({
			code: 0,
			stdout: `${expectedOpen}  closed:\n    #${old.id} merged Old one\n`,
			stderr: "",
		});

		const norm = (s: string) => s.replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/g, "<t>");
		const inWorkspace = await f.run(target, ["ticket", `#${ready.id}`], { env: { HC_TERMINAL_ID: terminal } });
		expect(inWorkspace.code).toBe(0);
		expect(inWorkspace.stderr).toBe("");
		const normalized = norm(inWorkspace.stdout);
		expect(normalized).toStartWith(
			[
				`#${ready.id} claimed Ready one`,
				"in alpha · filed by controller · held by owl-1 · Mend roof",
				"labels bug",
				`waits for #${dep.id} new`,
				"branch feat/x",
				"",
				"about ready",
				"",
				"log and notes:",
			].join("\n"),
		);
		expect(normalized).toContain("  <t> filed by controller\n");
		expect(normalized).toContain("  <t> promoted into the queue by controller\n");
		expect(normalized).toContain("  <t> claimed by owl-1\n");
		expect(normalized).toContain("  <t> note by owl-1\n    starting\n    line two\n");

		// Without a workspace (or when hc get fails), names stay whole and OMPCODE marks agent text.
		const marked = await f.run(target, ["ticket", `${ready.id}`], { env: { HC_TERMINAL_ID: "missing-term", OMPCODE: "1" } });
		expect(marked.code).toBe(0);
		expect(marked.stdout).toStartWith(`${AGENT_TEXT_MARK}\n#${ready.id} claimed Ready one\nin alpha · filed by controller:sp1 · held by sp1/owl-1@t9\n`);

		expect(await f.run(target, ["ticket", "99999"])).toEqual({ code: 1, stdout: "", stderr: "no ticket #99999\n" });
		expect(await f.run(target, ["ticket", "bad"])).toEqual({ code: 1, stdout: "", stderr: "ticket needs a ticket number\n" });

		f.world.calls.length = 0;
		expect(await f.run(target, ["tickets"], { env: { HC_TERMINAL_ID: terminal, AIRPORT_ROLE: "flight" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport sessions read tickets with the ticket tool\n",
		});
		expect(f.world.calls).toEqual([]);
	});

	test("place set, list, show, remove, controller default show, warnings, clears, and role refusals", async () => {
		const f = await createCliFixture({ server: true });
		const sub = path.join(f.repo, "areas", "team-a");
		const missingWt = path.join(path.dirname(f.repo), "wt-missing");
		fs.mkdirSync(sub, { recursive: true });

		expect(await f.run(target, ["place", "list"])).toEqual({ code: 0, stdout: "No place settings configured.\n", stderr: "" });
		expect(await f.run(target, ["place", "show", sub])).toEqual({ code: 0, stdout: `No place settings apply to ${sub}.\n`, stderr: "" });

		const first = await f.run(target, [
			"place", "set", f.repo,
			"--worktree-folder", missingWt,
			"--extra-path", "tools/meta",
			"--setup-command", "bin/setup",
		]);
		expect(first).toEqual({
			code: 0,
			stdout: `Saved place settings for ${f.placeKey}:\n  worktree folder: ${missingWt}\n  extra paths: tools/meta\n  setup command: bin/setup\nWarning: worktree folder ${missingWt} does not exist yet.\n`,
			stderr: "",
		});

		fs.mkdirSync(missingWt);
		const updated = await f.run(target, ["place", "set", "--setup-command", "bin/new-setup"]);
		expect(updated).toEqual({
			code: 0,
			stdout: `Saved place settings for ${f.placeKey}:\n  worktree folder: ${missingWt}\n  extra paths: tools/meta\n  setup command: bin/new-setup\n`,
			stderr: "",
		});

		const shown = await f.run(target, ["place", "show", sub]);
		expect(shown.code).toBe(0);
		expect(shown.stdout).toContain(`Place settings for ${sub} (from ${f.placeKey}):\n`);
		expect(await f.run(target, ["place", "show", f.repo])).toEqual({
			code: 0,
			stdout: `Place settings for ${f.placeKey}:\n  worktree folder: ${missingWt}\n  extra paths: tools/meta\n  setup command: bin/new-setup\n`,
			stderr: "",
		});

		// Controller `place show` with no folder defaults to its tower's own folder.
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp-nested", place_key: sub, place_path: sub, repo_label: "team-a" });
		const minted = await admin.http.mintToken({ role: "controller", tower_id: "sp-nested", flight_id: null, terminal_key: "controller:sp-nested" });
		const ctrlShow = await f.run(target, ["place", "show"], {
			env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp-nested", AIRPORT_TOKEN_FILE: minted.token_file, AIRPORT_ADMIN_TOKEN_FILE: "" },
		});
		expect(ctrlShow).toEqual({
			code: 0,
			stdout: `Place settings for ${sub} (from ${f.placeKey}):\n  worktree folder: ${missingWt}\n  extra paths: tools/meta\n  setup command: bin/new-setup\n`,
			stderr: "",
		});

		const cleared = await f.run(target, ["place", "set", "--clear-extra-paths", "--clear-setup-command"]);
		expect(cleared).toEqual({
			code: 0,
			stdout: `Saved place settings for ${f.placeKey}:\n  worktree folder: ${missingWt}\n`,
			stderr: "",
		});

		const clearLast = await f.run(target, ["place", "set", "--clear-worktree-folder"]);
		expect(clearLast).toEqual({
			code: 1,
			stdout: "",
			stderr: `no place settings would remain for ${f.placeKey}; use \`airport place remove ${f.placeKey}\` to remove them\n`,
		});

		expect(await f.run(target, ["place", "list"])).toEqual({
			code: 0,
			stdout: `${f.placeKey}\n  worktree folder: ${missingWt}\n`,
			stderr: "",
		});
		expect(await f.run(target, ["place", "remove"])).toEqual({
			code: 0,
			stdout: `Removed place settings for ${f.placeKey}.\n`,
			stderr: "",
		});

		const missingPlace = path.join(path.dirname(f.repo), "place-missing");
		const onMissing = await f.run(target, ["place", "set", missingPlace, "--setup-command", "bin/setup"]);
		expect(onMissing.code).toBe(0);
		expect(onMissing.stdout).toContain(`Warning: place folder ${missingPlace} does not exist yet.\n`);
		expect((await f.run(target, ["place", "remove", missingPlace])).code).toBe(0);

		// Controller `place show` with missing tower falls back to cwd: refused for a controller token of another folder, succeeds with a host token.
		expect(
			await f.run(target, ["place", "show"], {
				env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp-missing", AIRPORT_TOKEN_FILE: minted.token_file, AIRPORT_ADMIN_TOKEN_FILE: "" },
			}),
		).toEqual({
			code: 1,
			stdout: "",
			stderr: "controllers can only resolve place settings for their own tower's folder\n",
		});
		expect(
			await f.run(target, ["place", "show"], {
				env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp-missing", AIRPORT_TOKEN_FILE: f.server!.humanTokenFile, AIRPORT_ADMIN_TOKEN_FILE: "" },
			}),
		).toEqual({
			code: 0,
			stdout: `No place settings apply to ${f.placeKey}.\n`,
			stderr: "",
		});

		expect(await f.run(target, ["place", "set", "--setup-command", "x"], { env: { AIRPORT_ROLE: "controller" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport place set runs in a terminal of yours, not in a controller's or flight's session\n",
		});
		expect(await f.run(target, ["place", "remove"], { env: { AIRPORT_ROLE: "controller" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport place remove runs in a terminal of yours, not in a controller's or flight's session\n",
		});
		expect(await f.run(target, ["place", "list"], { env: { OMPCODE: "1" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport place list runs in a terminal of yours, not in a controller's or flight's session\n",
		});
		expect(await f.run(target, ["place", "show"], { env: { AIRPORT_ROLE: "flight" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport place show runs in a terminal of yours or a controller's session, not in a flight's session\n",
		});
		expect(await f.run(target, ["place", "show"], { env: { AIRPORT_FLIGHT: "owl-1" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport place show runs in a terminal of yours or a controller's session, not in a flight's session\n",
		});
	});

	test("scratchpad prints standing and struck entries, --space without tower, empty state, and refuses agent shells", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const terminal = sp.tabs[0].terminals[0];

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const ctrlTok = await admin.http.mintToken({ role: "controller", tower_id: "sp1", flight_id: null, terminal_key: "controller:sp1" });
		const ctrl = createClient({ baseUrl: f.server!.url, tokenFile: ctrlTok.token_file });

		expect(await f.run(target, ["scratchpad"], { env: { HC_TERMINAL_ID: terminal } })).toEqual({
			code: 0,
			stdout: "Scratchpad of alpha (workspace sp1): 0 entries stand, 0 of them standing rules; 0 struck.\nNo entries.\n",
			stderr: "",
		});

		await ctrl.scratchpad.create("sp1", { text: "Keep diffs small.", standing_rule: true, evidence: "Agreed in review." });
		const old = await ctrl.scratchpad.create("sp1", { text: "Old line 1\n\nOld line 3", standing_rule: false });
		await ctrl.scratchpad.strike("sp1", old.id, "done");

		const standing = await f.run(target, ["scratchpad"], { env: { HC_TERMINAL_ID: terminal } });
		expect(standing.code).toBe(0);
		expect(standing.stdout).toContain("Scratchpad of alpha (workspace sp1): 1 entry stands, 1 of them a standing rule; 1 struck.\n\nS1 ");
		expect(standing.stdout).toContain(", standing rule\n  Keep diffs small.\n  Evidence:\n    Agreed in review.\n");
		expect(standing.stdout).not.toContain("Old line 1");

		const withStruck = await f.run(target, ["scratchpad", "--struck", "--space", "sp1"]);
		expect(withStruck.code).toBe(0);
		expect(withStruck.stdout).toContain("  ~~Old line 1~~\n\n  ~~Old line 3~~ [done]\n");

		expect(await f.run(target, ["scratchpad", "--space", "sp-unknown"])).toEqual({
			code: 0,
			stdout: "Scratchpad of workspace sp-unknown: 0 entries stand, 0 of them standing rules; 0 struck.\nNo entries.\n",
			stderr: "",
		});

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
