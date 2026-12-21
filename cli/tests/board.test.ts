import { afterEach, expect, test } from "bun:test";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

async function seedBoardFixture() {
	const f = await createCliFixture({ server: true });
	const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	const tower = await admin.agents.createTower({ place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	const towerId = tower.id;
	const addFlight = async (id: string, title: string, terminal: string) => {
		await admin.agents.upsertFlight(towerId, id, {
			id, title, charter: title,
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal, launched: 1, copy: { kind: "full", path: f.repo, branch: `feat/${id}`, base: "main" },
		});
		const tok = await admin.http.mintToken({ role: "pilot", tower_id: towerId, flight_id: id, terminal_key: terminal });
		return createClient({ baseUrl: f.server!.url, tokenFile: tok.token_file });
	};
	const pilotA = await addFlight("a", "Fix parser", "t1");
	const pilotB = await addFlight("b", "Add tests", "t2");

	const blocker = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Blocker", body: "B" });
	await admin.tickets.postUpdate(blocker.id, { state: "ready", text: "ready" });

	const parent = await admin.tickets.create({
		place_key: f.placeKey,
		place_label: "alpha",
		title: "Parent epic",
		body: "P",
		labels: ["idea"],
	});
	await admin.tickets.postUpdate(parent.id, { state: "ready", text: "ready" });

	const childReady = await admin.tickets.create({
		place_key: f.placeKey,
		place_label: "alpha",
		title: "Child ready",
		body: "CR",
		parent: parent.id,
		waits_for: [blocker.id],
	});
	await admin.tickets.postUpdate(childReady.id, { state: "ready", text: "ready" });

	const claimedB = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Claimed by b", body: "CB" });
	await admin.tickets.postUpdate(claimedB.id, { state: "ready", text: "ready" });
	await pilotB.tickets.postUpdate(claimedB.id, { state: "claimed", text: "on it", branch: "feat/b" });

	const blockedA = await admin.tickets.create({
		place_key: f.placeKey,
		place_label: "alpha",
		title: "Blocked by a",
		body: "BA",
		parent: parent.id,
	});
	await admin.tickets.postUpdate(blockedA.id, { state: "ready", text: "ready" });
	await pilotA.tickets.postUpdate(blockedA.id, { state: "claimed", text: "taking", branch: "feat/a" });
	await pilotA.tickets.postUpdate(blockedA.id, { state: "blocked", text: "waiting", pull: "HTTPS://GITHUB.COM/o/r/pull/40" });

	const doneTicket = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Done unsafe pull", body: "D" });
	await admin.tickets.postUpdate(doneTicket.id, { state: "ready", text: "ready" });
	await pilotA.tickets.postUpdate(doneTicket.id, { state: "claimed", text: "c" });
	await pilotA.tickets.postUpdate(doneTicket.id, { state: "done", text: "finished", pull: "javascript:alert(1)" });

	const newTicket = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "--assignee", body: "N", parent: parent.id });

	const otherPlace = "/tmp/other-alpha-place";
	const otherTicket = await admin.tickets.create({ place_key: otherPlace, place_label: "alpha", title: "Other place ticket", body: "O" });
	await admin.tickets.postUpdate(otherTicket.id, { state: "ready", text: "ready" });

	return { f, towerId, blocker, parent, childReady, blockedA, doneTicket, newTicket, otherPlace, otherTicket };
}

describeCli("airport board behaviour specs", target => {
	test("board scopes and filters ticket rows, links only HTTPS pulls, and refuses bad arguments without calling Herdr", async () => {
		const { f, towerId, blocker, parent, childReady, blockedA, doneTicket, newTicket, otherPlace, otherTicket } = await seedBoardFixture();

		const base = await f.run(target, ["board", towerId], { env: { TZ: "UTC" } });
		expect(base.code).toBe(0);
		expect(base.stderr).toBe("");
		const board = JSON.parse(base.stdout);
		const q = (id: string) => board.queues.find((x: { id: string }) => x.id === id);
		expect(q("ready").rows.map((r: { id: number }) => r.id)).not.toContain(otherTicket.id);

		const httpsRow = q("progress").rows.find((r: { id: number }) => r.id === blockedA.id);
		expect(httpsRow.pull).toBe("https://github.com/o/r/pull/40");

		// Done queue: non-https pull omits both pull and pullText.
		const doneRow = q("done").rows[0];
		expect(doneRow.id).toBe(doneTicket.id);
		expect(doneRow.pull).toBeUndefined();
		expect(doneRow.pullText).toBeUndefined();

		// All scope includes the other place even though both places have the same label.
		const allRes = await f.run(target, ["board", towerId, "--scope", "all"], { env: { TZ: "UTC" } });
		expect(allRes.code).toBe(0);
		const allBoard = JSON.parse(allRes.stdout);
		const allReady = allBoard.queues.find((x: { id: string }) => x.id === "ready").rows;
		expect(allReady.map((r: { id: number }) => r.id)).toEqual(expect.arrayContaining([parent.id, otherTicket.id]));
		const byPlace = JSON.parse((await f.run(target, ["board", towerId, "--scope", otherPlace])).stdout);
		expect(byPlace.queues.find((x: { id: string }) => x.id === "ready").rows.map((r: { id: number }) => r.id)).toEqual([otherTicket.id]);

		// A label value is trimmed and case-folded before matching.
		const byLabel = JSON.parse((await f.run(target, ["board", towerId, "--scope", "all", "--label", " Idea "], { env: { TZ: "UTC" } })).stdout);
		expect(byLabel.queues.find((x: { id: string }) => x.id === "ready").rows.map((r: { id: number }) => r.id)).toEqual([parent.id]);

		const byAssignee = JSON.parse((await f.run(target, ["board", towerId, "--assignee", "a"], { env: { TZ: "UTC" } })).stdout);
		expect(byAssignee.queues.find((x: { id: string }) => x.id === "progress").rows.map((r: { id: number }) => r.id)).toEqual([blockedA.id]);

		const unassigned = JSON.parse((await f.run(target, ["board", towerId, "--assignee", "-"], { env: { TZ: "UTC" } })).stdout);
		expect(unassigned.queues.find((x: { id: string }) => x.id === "progress").count).toBe(0);
		expect(unassigned.queues.find((x: { id: string }) => x.id === "ready").rows.map((r: { id: number }) => r.id).sort((a: number, b: number) => a - b)).toEqual([blocker.id, parent.id, childReady.id]);

		const byFind = JSON.parse((await f.run(target, ["board", towerId, "--find", `#${parent.id}`], { env: { TZ: "UTC" } })).stdout);
		expect(byFind.queues.find((x: { id: string }) => x.id === "ready").rows.map((r: { id: number }) => r.id)).toEqual([parent.id]);

		const findFlag = JSON.parse((await f.run(target, ["board", towerId, "--find", "--assignee"], { env: { TZ: "UTC" } })).stdout);
		expect(findFlag.queues.find((x: { id: string }) => x.id === "new").rows.map((r: { id: number }) => r.id)).toEqual([newTicket.id]);
		expect(findFlag.filters.find((x: { id: string }) => x.id === "assignee")).toMatchObject({ chosen: "", set: false });

		// Errors.
		for (const [argv, err] of [
			[["board"], "board needs <space id>\n"],
			[["board", towerId, "--scope"], "--scope needs a value\n"],
			[["board", towerId, "--assignee"], "--assignee needs a value\n"],
			[["board", towerId, "--label"], "--label needs a value\n"],
			[["board", towerId, "--find"], "--find needs a value\n"],
			[["board", "sp9"], "this workspace has no tower yet\n"],
			[["board", towerId, "--scope", "/nope"], "no repository /nope has tickets\n"],
		] as [string[], string][]) {
			const res = await f.run(target, argv);
			expect(res.code).toBe(1);
			expect(res.stdout).toBe("");
			expect(res.stderr).toBe(err);
		}
		expect(f.world.calls).toEqual([]);
	});

	test("board refuses airport sessions and agent shells without calling Herdr", async () => {
		const f = await createCliFixture({ server: true });
		const inSession = await f.run(target, ["board", "sp1"], { env: { AIRPORT_ROLE: "controller" } });
		expect(inSession.code).toBe(1);
		expect(inSession.stderr).toBe("airport sessions read tickets with the ticket tool\n");

		const inAgent = await f.run(target, ["board", "sp1"], { env: { OMPCODE: "1" } });
		expect(inAgent.code).toBe(1);
		expect(inAgent.stderr).toBe(
			"the ticket board's data is for the board: in an agent's shell use airport tickets and airport ticket <n>, which mark agents' text\n",
		);
		expect(f.world.calls).toEqual([]);
	});
});
