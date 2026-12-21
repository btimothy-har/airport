import { afterEach, expect, test } from "bun:test";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

async function seedTicketPageFixture() {
	const f = await createCliFixture({ server: true });
	const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	const tower = await admin.agents.createTower({ place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	await admin.agents.upsertFlight(tower.id, "a", {
		id: "a",
		title: "Fix parser",
		charter: "Fix the parser",
		repo: { key: f.placeKey, label: "alpha", main: f.repo },
		terminal: "t1",
		launched: 1,
		copy: { kind: "full", path: f.repo, branch: "feat/parser", base: "main" },
	});
	const ctrlToken = await admin.http.mintToken({ role: "controller", tower_id: tower.id, flight_id: null, terminal_key: `controller:${tower.id}` });
	const ctrl = createClient({ baseUrl: f.server!.url, tokenFile: ctrlToken.token_file });
	const pilotToken = await admin.http.mintToken({ role: "pilot", tower_id: tower.id, flight_id: "a", terminal_key: "t1" });
	const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotToken.token_file });

	const held = await ctrl.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Held task", body: "Line one\nLine two" });
	await ctrl.tickets.postUpdate(held.id, { state: "ready", text: "ready" });
	await pilot.tickets.postUpdate(held.id, { state: "claimed", text: "Starting work" });
	await pilot.tickets.postUpdate(held.id, { state: "claimed", text: "Progress note", pull: "HTTPS://GITHUB.COM/o/r/pull/40" });

	const nonHttps = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Unsafe pull", body: "Body" });
	await admin.tickets.postUpdate(nonHttps.id, { state: "ready", text: "ready" });
	await pilot.tickets.postUpdate(nonHttps.id, { state: "claimed", text: "claiming" });
	await pilot.tickets.postUpdate(nonHttps.id, { state: "done", text: "Finished", pull: "javascript:alert(1)" });
	await admin.tickets.postUpdate(nonHttps.id, { state: "closed", closed_as: "merged", text: "Merged" });

	return { f, towerId: tower.id, held, nonHttps };
}

describeCli("airport ticket --json behaviour specs", target => {
	test("ticket --json links only HTTPS pulls and refuses malformed arguments without calling Herdr", async () => {
		const { f, towerId, held, nonHttps } = await seedTicketPageFixture();

		const withSpace = await f.run(target, ["ticket", String(held.id), "--json", "--space", towerId], { env: { TZ: "UTC" } });
		expect(withSpace.code).toBe(0);
		expect(withSpace.stderr).toBe("");
		const page = JSON.parse(withSpace.stdout);
		expect(page).toMatchObject({
			id: held.id,
			title: "Held task",
			pull: "https://github.com/o/r/pull/40",
			body: "Line one\nLine two",
		});
		expect(page.facts).toContainEqual({ label: "Pull request", value: "#40", url: "https://github.com/o/r/pull/40" });

		const noSpace = await f.run(target, ["ticket", `#${held.id}`, "--json"], { env: { TZ: "UTC" } });
		expect(noSpace.code).toBe(0);
		expect(JSON.parse(noSpace.stdout).id).toBe(held.id);

		const unsafeRes = await f.run(target, ["ticket", String(nonHttps.id), "--json", "--space", towerId], { env: { TZ: "UTC" } });
		expect(unsafeRes.code).toBe(0);
		const unsafePage = JSON.parse(unsafeRes.stdout);
		expect(unsafePage.pull).toBeUndefined();
		const unsafePull = unsafePage.facts.find((fact: { label: string }) => fact.label === "Pull request");
		expect(unsafePull).toMatchObject({ value: "javascript:alert(1)" });
		expect(unsafePull).not.toHaveProperty("url");

		for (const [argv, err] of [
			[["ticket", "--json"], "ticket needs a ticket number\n"],
			[["ticket", "0", "--json"], "ticket needs a ticket number\n"],
			[["ticket", "-1", "--json"], "ticket needs a ticket number\n"],
			[["ticket", "##1", "--json"], "ticket needs a ticket number\n"],
			[["ticket", "x", "--json"], "ticket needs a ticket number\n"],
			[["ticket", "99999", "--json"], "no ticket #99999\n"],
			[["ticket", String(held.id), "--json", "--space"], "--space needs a value\n"],
		] as [string[], string][]) {
			const res = await f.run(target, argv);
			expect(res.code).toBe(1);
			expect(res.stdout).toBe("");
			expect(res.stderr).toBe(err);
		}
		expect(f.world.calls).toEqual([]);
	});

	test("ticket --json refuses airport sessions and agent shells before HTTP or hc", async () => {
		const f = await createCliFixture({ server: true });
		const inSession = await f.run(target, ["ticket", "1", "--json"], { env: { AIRPORT_ROLE: "flight" } });
		expect(inSession.code).toBe(1);
		expect(inSession.stderr).toBe("airport sessions read tickets with the ticket tool\n");

		const inAgent = await f.run(target, ["ticket", "1", "--json"], { env: { OMPCODE: "1" } });
		expect(inAgent.code).toBe(1);
		expect(inAgent.stderr).toBe(
			"the ticket board's data is for the board: in an agent's shell use airport tickets and airport ticket <n>, which mark agents' text\n",
		);
		expect(f.world.calls).toEqual([]);
	});
});
