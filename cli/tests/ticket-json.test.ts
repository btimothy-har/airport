import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli, resolveCliTargets } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

async function seedTicketPageFixture() {
	const f = await createCliFixture({ server: true });
	const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	await admin.agents.upsertFlight("sp1", "a", {
		id: "a",
		title: "Fix parser",
		charter: "Fix the parser",
		repo: { key: f.placeKey, label: "alpha", main: f.repo },
		terminal: "t1",
		launched: 1,
		copy: { kind: "full", path: f.repo, branch: "feat/parser", base: "main" },
	});
	const ctrlToken = await admin.http.mintToken({ role: "controller", tower_id: "sp1", flight_id: null, terminal_key: "controller:sp1" });
	const ctrl = createClient({ baseUrl: f.server!.url, tokenFile: ctrlToken.token_file });
	const pilotToken = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "a", terminal_key: "t1" });
	const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotToken.token_file });

	const blocker = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Blocker", body: "Blocker body" });
	await admin.tickets.postUpdate(blocker.id, { state: "ready", text: "ready" });

	const parent = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Parent epic", body: "Parent body" });
	await admin.tickets.postUpdate(parent.id, { state: "ready", text: "ready" });

	const held = await ctrl.tickets.create({
		place_key: f.placeKey,
		place_label: "alpha",
		title: "Held task",
		body: "Line one\nLine two",
		parent: parent.id,
		labels: ["idea", "bug", "ux", "docs"],
		waits_for: [blocker.id],
	});
	await admin.tickets.updateLabelColour("idea", "cyan");
	await ctrl.tickets.postUpdate(held.id, { state: "ready", text: "ready" });
	await pilot.tickets.postUpdate(held.id, { state: "claimed", text: "Starting work", branch: "feat/parser" });
	await pilot.tickets.postUpdate(held.id, { state: "claimed", text: "Progress note", pull: "HTTPS://GITHUB.COM/o/r/pull/40" });

	const nonHttps = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Unsafe pull", body: "Body" });
	await admin.tickets.postUpdate(nonHttps.id, { state: "ready", text: "ready" });
	await pilot.tickets.postUpdate(nonHttps.id, { state: "claimed", text: "claiming" });
	await pilot.tickets.postUpdate(nonHttps.id, { state: "done", text: "Finished", pull: "javascript:alert(1)" });
	await admin.tickets.postUpdate(nonHttps.id, { state: "closed", closed_as: "merged", text: "Merged" });

	return { f, blocker, parent, held, nonHttps };
}

describeCli("airport ticket --json behaviour specs", target => {
	test("ticket --json prints page facts, timeline, normalized https pull, non-https pull fallback, and errors without calling hc", async () => {
		const { f, blocker, parent, held, nonHttps } = await seedTicketPageFixture();

		const withSpace = await f.run(target, ["ticket", String(held.id), "--json", "--space", "sp1"], { env: { TZ: "UTC" } });
		expect(withSpace.code).toBe(0);
		expect(withSpace.stderr).toBe("");
		const page = JSON.parse(withSpace.stdout);
		expect(page).toMatchObject({
			id: held.id,
			title: "Held task",
			branch: "feat/parser",
			pull: "https://github.com/o/r/pull/40",
			body: "Line one\nLine two",
		});
		expect(page.labels.map((l: { text: string }) => l.text)).toEqual(["bug", "docs", "idea", "ux"]);
		expect(page.labels).toContainEqual({ text: "idea", tone: "ansi6" });
		expect(page.facts).toContainEqual({ label: "Held by", value: "a · Fix parser" });
		expect(page.facts).toContainEqual({ label: "Branch", value: "feat/parser" });
		expect(page.facts).toContainEqual({ label: "Pull request", value: "#40", url: "https://github.com/o/r/pull/40" });
		expect(page.facts).toContainEqual({ label: "Under", value: `#${parent.id} Parent epic`, ticket: parent.id });
		expect(page.facts).toContainEqual({ label: "Waits for", value: `#${blocker.id} Blocker (ready)`, ticket: blocker.id });
		expect(page.facts).toContainEqual({ label: "Filed by", value: "controller" });
		expect(page.timeline.map((e: { author: string }) => e.author).sort()).toEqual(["a", "a", "a", "controller", "controller", "controller"]);

		const noSpace = await f.run(target, ["ticket", `#${held.id}`, "--json"], { env: { TZ: "UTC" } });
		expect(noSpace.code).toBe(0);
		const plain = JSON.parse(noSpace.stdout);
		expect(plain.facts).toContainEqual({ label: "Held by", value: "sp1/a@t1" });
		expect(plain.facts).toContainEqual({ label: "Filed by", value: "controller:sp1" });

		const unknownSpace = await f.run(target, ["ticket", String(held.id), "--json", "--space", "sp9"], { env: { TZ: "UTC" } });
		expect(unknownSpace.code).toBe(0);
		expect(JSON.parse(unknownSpace.stdout).facts).toContainEqual({ label: "Held by", value: "sp1/a@t1" });

		const parentRes = await f.run(target, ["ticket", String(parent.id), "--json", "--space", "sp1"], { env: { TZ: "UTC" } });
		expect(parentRes.code).toBe(0);
		expect(JSON.parse(parentRes.stdout).under).toEqual([
			{ id: held.id, title: "Held task", badge: expect.objectContaining({ text: "in progress", tone: "working" }) },
		]);

		const unsafeRes = await f.run(target, ["ticket", String(nonHttps.id), "--json", "--space", "sp1"], { env: { TZ: "UTC" } });
		expect(unsafeRes.code).toBe(0);
		const unsafePage = JSON.parse(unsafeRes.stdout);
		expect(unsafePage.pull).toBeUndefined();
		expect(unsafePage.facts).toContainEqual({ label: "Pull request", value: "javascript:alert(1)" });
		expect(unsafePage.facts).toContainEqual({ label: "Closed as", value: "merged", tone: "ansi5" });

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

describe("ticket --json byte-for-byte parity", () => {
	test.skipIf(resolveCliTargets().targets.length < 2)(
		"Rust and TypeScript commands emit identical JSON bytes for ticket --json",
		async () => {
			const [ts, rust] = resolveCliTargets().targets;
		const { f, parent, held, nonHttps } = await seedTicketPageFixture();
		for (const [argv, tz] of [
			[["ticket", String(held.id), "--json", "--space", "sp1"], "UTC"],
			[["ticket", `#${held.id}`, "--json"], "Asia/Kolkata"],
			[["ticket", String(parent.id), "--json", "--space", "sp1"], "UTC"],
			[["ticket", String(nonHttps.id), "--json", "--space", "sp1"], "UTC"],
		] as [string[], string][]) {
			const a = await f.run(ts!, argv, { env: { TZ: tz } });
			const b = await f.run(rust!, argv, { env: { TZ: tz } });
			expect(b).toEqual(a);
		}
	});
});
