import { afterEach, expect, test } from "bun:test";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

describeCli("airport read-only views, scrubbing, and place edge cases", target => {
	test("read-only tickets, ticket, board, and ticket --json never release a claim whose terminal has ended", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const personTerm = sp.tabs[0].terminals[0];
		const flightTerm = f.world.shell(f.repo);
		f.world.terminal(flightTerm).status = { app: "omp", state: "idle" };

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.agents.upsertFlight("sp1", "owl-1", {
			id: "owl-1",
			title: "flight owl-1",
			charter: "work",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal: flightTerm,
			launched: Date.now() - 10_000,
			copy: { path: `${f.repo}-owl-1`, branch: "wt/owl-1", base: "main" },
		});
		const pilotMint = await admin.http.mintToken({
			role: "pilot",
			tower_id: "sp1",
			flight_id: "owl-1",
			terminal_key: flightTerm,
		});
		const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotMint.token_file });
		await pilot.agents.registerSession("sp1", { key: `sp1/owl-1@${flightTerm}`, terminal: flightTerm });

		const created = await admin.tickets.create({
			place_key: f.placeKey,
			place_label: "alpha",
			title: "held by ended terminal",
			body: "work",
		});
		await admin.tickets.postUpdate(created.id, { state: "ready", text: "" });
		await pilot.tickets.postUpdate(created.id, { state: "claimed", text: "taking it" });

		// End the holder's terminal before running every read-only view.
		f.world.terminal(flightTerm).state = "finished";
		f.world.calls.length = 0;

		const personEnv = { HC_TERMINAL_ID: personTerm };
		for (const argv of [
			["tickets"],
			["ticket", String(created.id)],
			["board", "sp1"],
			["ticket", String(created.id), "--json"],
		]) {
			const res = await f.run(target, argv, { env: personEnv });
			expect(res.stderr, argv.join(" ")).toBe("");
			expect(res.code, argv.join(" ")).toBe(0);
		}

		expect(f.world.ran("hc", "ls")).toEqual([]);
		const after = await admin.tickets.get(created.id);
		expect(after.ticket.state).toBe("claimed");
		expect(after.ticket.holder).toBe(`sp1/owl-1@${flightTerm}`);
	}, 30_000);

	test("tickets enforces workspace/tower errors, --Closed case sensitivity, ready queue order, and escape scrubbing", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const personTerm = sp.tabs[0].terminals[0];
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });

		// Outside Herdr terminal.
		f.world.calls.length = 0;
		const outside = await f.run(target, ["tickets"], { env: { HC_TERMINAL_ID: "" } });
		expect(outside.code).toBe(1);
		expect(outside.stdout).toBe("");
		expect(outside.stderr).toBe("no tower here: run this in a terminal of a Herdr workspace\n");
		expect(f.world.calls).toEqual([]);

		// In a Herdr workspace with no tower yet.
		const noTower = await f.run(target, ["tickets"], { env: { HC_TERMINAL_ID: personTerm } });
		expect(noTower.code).toBe(1);
		expect(noTower.stdout).toBe("");
		expect(noTower.stderr).toBe("this workspace has no tower yet\n");

		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const first = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "First", body: "one" });
		await admin.tickets.postUpdate(first.id, { state: "ready", text: "" });
		const second = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Second", body: "two" });
		await admin.tickets.postUpdate(second.id, { state: "ready", text: "" });
		const third = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Third", body: "three" });
		await admin.tickets.postUpdate(third.id, { state: "ready", text: "" });
		const closed = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Closed item", body: "old" });
		await admin.tickets.postUpdate(closed.id, { state: "ready", text: "" });
		await admin.tickets.postUpdate(closed.id, { state: "closed", closed_as: "dropped", text: "done" });
		const evil = await admin.tickets.create({
			place_key: f.placeKey,
			place_label: "alpha",
			title: "Evil \u202e title",
			body: "body \u001b]0;x\u0007\u001b[31mred\u001b[0m\u202e end",
		});
		await admin.tickets.postUpdate(evil.id, { state: "ready", text: "" });

		const personEnv = { HC_TERMINAL_ID: personTerm };
		const wrongCase = await f.run(target, ["tickets", "--Closed"], { env: personEnv });
		expect(wrongCase.code).toBe(0);
		expect(wrongCase.stdout).not.toContain("Closed item");
		expect(wrongCase.stdout).toContain("Evil \ufffd title");
		expect(wrongCase.stdout).not.toContain("\u202e");

		// Ready tickets appear in queue order (last promoted first).
		const posThird = wrongCase.stdout.indexOf(`#${third.id} Third`);
		const posSecond = wrongCase.stdout.indexOf(`#${second.id} Second`);
		const posFirst = wrongCase.stdout.indexOf(`#${first.id} First`);
		expect(posThird).toBeGreaterThan(-1);
		expect(posThird).toBeLessThan(posSecond);
		expect(posSecond).toBeLessThan(posFirst);

		const withClosed = await f.run(target, ["tickets", "--closed"], { env: personEnv });
		expect(withClosed.code).toBe(0);
		expect(withClosed.stdout).toContain("Closed item");

		const singleEvil = await f.run(target, ["ticket", String(evil.id)], { env: personEnv });
		expect(singleEvil.code).toBe(0);
		expect(singleEvil.stdout).toContain("Evil \ufffd title");
		expect(singleEvil.stdout).toContain("body \ufffd]0;x\ufffd\ufffd[31mred\ufffd[0m\ufffd end");
		expect(singleEvil.stdout).not.toContain("\u001b");
		expect(singleEvil.stdout).not.toContain("\u0007");
		expect(singleEvil.stdout).not.toContain("\u202e");
	}, 30_000);

	test("scratchpad scrubs control and bidi characters end to end and refuses bare --space", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const personTerm = sp.tabs[0].terminals[0];
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const ctrlMint = await admin.http.mintToken({ role: "controller", tower_id: "sp1", terminal_key: personTerm });
		const ctrl = createClient({ baseUrl: f.server!.url, tokenFile: ctrlMint.token_file });

		await ctrl.scratchpad.create("sp1", {
			text: "\u001b]0;title\u0007\u001b[31mred\u001b[0m\u202eevil",
			standing_rule: false,
		});
		const struck = await ctrl.scratchpad.create("sp1", {
			text: "old note",
			standing_rule: false,
		});
		await ctrl.scratchpad.strike("sp1", struck.id, "\u009bdone\u0001");
		const res = await f.run(target, ["scratchpad", "--struck"], { env: { HC_TERMINAL_ID: personTerm } });
		expect(res.code).toBe(0);
		expect(res.stderr).toBe("");
		expect(res.stdout).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
		expect(res.stdout).toContain("\ufffd]0;title\ufffd\ufffd[31mred\ufffd[0m\ufffdevil");
		expect(res.stdout).toContain("  ~~old note~~ [\ufffddone\ufffd]");

		const badSpace = await f.run(target, ["scratchpad", "--space"], { env: { HC_TERMINAL_ID: personTerm } });
		expect(badSpace.code).toBe(1);
		expect(badSpace.stderr).toBe("--space needs a value\n");
	}, 30_000);

	test("place show defaults to cwd, clear on unconfigured folder omits remove hint, and second remove says no place settings", async () => {
		const f = await createCliFixture({ server: true });

		const setRes = await f.run(target, ["place", "set", f.repo, "--setup-command", "bin/setup"]);
		expect(setRes.code).toBe(0);

		const showCwd = await f.run(target, ["place", "show"]);
		expect(showCwd.code).toBe(0);
		expect(showCwd.stdout).toContain(`Place settings for ${f.repo}:`);
		expect(showCwd.stdout).toContain("setup command: bin/setup");

		const unconfigured = path.join(f.repo, "unconfigured-sub");
		const clearUnconfigured = await f.run(target, ["place", "set", unconfigured, "--clear-setup-command"]);
		expect(clearUnconfigured.code).toBe(1);
		expect(clearUnconfigured.stderr).toBe(`no place settings exist for ${unconfigured}; give at least one setting to save\n`);

		const firstRemove = await f.run(target, ["place", "remove", f.repo]);
		expect(firstRemove.code).toBe(0);
		expect(firstRemove.stdout).toBe(`Removed place settings for ${f.repo}.\n`);

		const secondRemove = await f.run(target, ["place", "remove", f.repo]);
		expect(secondRemove.code).toBe(1);
		expect(secondRemove.stderr).toBe(`no place settings for '${f.repo}'\n`);
	}, 30_000);
});
