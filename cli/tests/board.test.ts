import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli, resolveCliTargets } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

async function seedBoardFixture() {
	const f = await createCliFixture({ server: true });
	const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	const addFlight = async (id: string, title: string, terminal: string) => {
		await admin.agents.upsertFlight("sp1", id, {
			id, title, charter: title,
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal, launched: 1, copy: { kind: "full", path: f.repo, branch: `feat/${id}`, base: "main" },
		});
		const tok = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: id, terminal_key: terminal });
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
		labels: ["idea", "bug", "ux", "docs"],
	});
	await admin.tickets.updateLabelColour("idea", "cyan");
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

	const closedTicket = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Closed merged", body: "CL", parent: parent.id });
	await admin.tickets.postUpdate(closedTicket.id, { state: "closed", closed_as: "merged", text: "merged" });

	const newTicket = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "--assignee", body: "N", parent: parent.id });

	const otherPlace = "/tmp/other-alpha-place";
	const otherTicket = await admin.tickets.create({ place_key: otherPlace, place_label: "alpha", title: "Other place ticket", body: "O" });
	await admin.tickets.postUpdate(otherTicket.id, { state: "ready", text: "ready" });

	return { f, blocker, parent, childReady, claimedB, blockedA, doneTicket, closedTicket, newTicket, otherPlace, otherTicket };
}

describeCli("airport board behaviour specs", target => {
	test("board groups, nests, formats rows, truncates labels, filters, disambiguates places, and handles errors without calling hc", async () => {
		const { f, blocker, parent, childReady, claimedB, blockedA, doneTicket, newTicket, otherPlace, otherTicket } = await seedBoardFixture();

		const base = await f.run(target, ["board", "sp1"], { env: { TZ: "UTC" } });
		expect(base.code).toBe(0);
		expect(base.stderr).toBe("");
		const board = JSON.parse(base.stdout);
		expect(board).toMatchObject({ label: "alpha", watch: "", watchFile: "", multiRepo: false });
		expect(board.empty).toBeUndefined();
		expect(board.filters).toMatchObject([
			{ id: "scope", chosen: "tower", set: false },
			{ id: "assignee", chosen: "", set: false },
			{ id: "label", chosen: "", set: false },
		]);
		const q = (id: string) => board.queues.find((x: { id: string }) => x.id === id);
		expect(q("new").rows).toEqual([
			expect.objectContaining({ id: newTicket.id, parent: parent.id, parentText: `under #${parent.id} Parent epic`, depth: 0 }),
		]);

		// Ready queue: parent with nested child (depth 1), positionText numbered across full scope, 4 labels truncated to 3 + "+1 more".
		const readyRows = q("ready").rows;
		expect(readyRows.map((r: { id: number; depth: number }) => [r.id, r.depth])).toEqual([
			[parent.id, 0],
			[childReady.id, 1],
			[blocker.id, 0],
		]);
		const parentRow = readyRows.find((r: { id: number }) => r.id === parent.id);
		expect(parentRow.labels).toHaveLength(4);
		expect(parentRow.labels[3]).toEqual({ text: "+1 more", tone: "dim" });
		expect(parentRow.underText).toBe("1/4 under it closed");
		expect(parentRow.positionText).toBe("#2 in queue");
		const childRow = readyRows.find((r: { id: number }) => r.id === childReady.id);
		expect(childRow.afterText).toBe(`waits for #${blocker.id}`);
		expect(childRow.parentText).toBeUndefined();

		// Progress queue: sorted by short holder ("a" before "b"), parent in another queue gets parentText, normalized https pull + pullText.
		const progRows = q("progress").rows;
		expect(progRows.map((r: { id: number }) => r.id)).toEqual([blockedA.id, claimedB.id]);
		expect(progRows[0]).toMatchObject({
			assignee: "a · Fix parser",
			pull: "https://github.com/o/r/pull/40",
			pullText: "#40",
			parentText: `under #${parent.id} Parent epic`,
		});

		// Done queue: non-https pull omits both pull and pullText.
		const doneRow = q("done").rows[0];
		expect(doneRow.id).toBe(doneTicket.id);
		expect(doneRow.pull).toBeUndefined();
		expect(doneRow.pullText).toBeUndefined();

		// Scope all: multiRepo true and duplicate "alpha" place labels disambiguated with folder.
		const allRes = await f.run(target, ["board", "sp1", "--scope", "all"], { env: { TZ: "UTC" } });
		expect(allRes.code).toBe(0);
		const allBoard = JSON.parse(allRes.stdout);
		expect(allBoard.multiRepo).toBe(true);
		const allReady = allBoard.queues.find((x: { id: string }) => x.id === "ready").rows;
		expect(allReady.find((r: { id: number }) => r.id === otherTicket.id).repo).toBe(`alpha (${otherPlace})`);

		// Filters: --scope all --label " Idea " (trimmed, folded), --assignee a, --assignee -, --find (incl. option-like value), --limit non-valued, and unchosen filter text.
		const byLabel = JSON.parse((await f.run(target, ["board", "sp1", "--scope", "all", "--label", " Idea "], { env: { TZ: "UTC" } })).stdout);
		expect(byLabel.filters.find((x: { id: string }) => x.id === "label")).toMatchObject({ chosen: "idea", set: true });
		const labeledRow = byLabel.queues.find((x: { id: string }) => x.id === "ready").rows[0];
		expect(labeledRow.id).toBe(parent.id);
		expect(labeledRow.positionText).toBe("#2 in queue");
		expect(labeledRow.labels).toContainEqual({ text: "idea", tone: "ansi6" });

		const byAssignee = JSON.parse((await f.run(target, ["board", "sp1", "--assignee", "a"], { env: { TZ: "UTC" } })).stdout);
		expect(byAssignee.queues.find((x: { id: string }) => x.id === "progress").rows.map((r: { id: number }) => r.id)).toEqual([blockedA.id]);

		const unassigned = JSON.parse((await f.run(target, ["board", "sp1", "--assignee", "-"], { env: { TZ: "UTC" } })).stdout);
		expect(unassigned.filters.find((x: { id: string }) => x.id === "assignee")).toMatchObject({ chosen: "-", text: "nobody", set: true });
		expect(unassigned.queues.find((x: { id: string }) => x.id === "progress").count).toBe(0);
		expect(unassigned.queues.find((x: { id: string }) => x.id === "ready").rows.map((r: { id: number }) => r.id)).toEqual([parent.id, childReady.id, blocker.id]);

		const byFind = JSON.parse((await f.run(target, ["board", "sp1", "--find", `#${parent.id}`], { env: { TZ: "UTC" } })).stdout);
		expect(byFind.queues.find((x: { id: string }) => x.id === "ready").rows.map((r: { id: number }) => r.id)).toEqual([parent.id]);

		const findFlag = JSON.parse((await f.run(target, ["board", "sp1", "--find", "--assignee"], { env: { TZ: "UTC" } })).stdout);
		expect(findFlag.queues.find((x: { id: string }) => x.id === "new").rows.map((r: { id: number }) => r.id)).toEqual([newTicket.id]);
		expect(findFlag.filters.find((x: { id: string }) => x.id === "assignee")).toMatchObject({ chosen: "", set: false });

		const unvaluedOpt = JSON.parse((await f.run(target, ["board", "sp1", "--limit", "--scope", "all"], { env: { TZ: "UTC" } })).stdout);
		expect(unvaluedOpt.multiRepo).toBe(true);
		expect(unvaluedOpt.filters.find((x: { id: string }) => x.id === "scope")).toMatchObject({ chosen: "all", set: true });

		const ghost = JSON.parse((await f.run(target, ["board", "sp1", "--assignee", "ghost", "--label", "Ghost"], { env: { TZ: "UTC" } })).stdout);
		expect(ghost.filters.find((x: { id: string }) => x.id === "assignee")).toMatchObject({ chosen: "ghost", text: "ghost", set: true });
		expect(ghost.filters.find((x: { id: string }) => x.id === "label")).toMatchObject({ chosen: "ghost", text: "ghost", set: true });

		// Errors.
		for (const [argv, err] of [
			[["board"], "board needs <space id>\n"],
			[["board", "sp1", "--scope"], "--scope needs a value\n"],
			[["board", "sp1", "--assignee"], "--assignee needs a value\n"],
			[["board", "sp1", "--label"], "--label needs a value\n"],
			[["board", "sp1", "--find"], "--find needs a value\n"],
			[["board", "sp9"], "this workspace has no tower yet\n"],
			[["board", "sp1", "--scope", "/nope"], "no repository /nope has tickets\n"],
		] as [string[], string][]) {
			const res = await f.run(target, argv);
			expect(res.code).toBe(1);
			expect(res.stdout).toBe("");
			expect(res.stderr).toBe(err);
		}
		expect(f.world.calls).toEqual([]);
	});

	test("board --scope all reports empty when no repository has tickets and refuses sessions/agent shells", async () => {
		const f = await createCliFixture({ server: true });
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });

		const emptyAll = await f.run(target, ["board", "sp1", "--scope", "all"], { env: { TZ: "UTC" } });
		expect(emptyAll.code).toBe(0);
		expect(JSON.parse(emptyAll.stdout).empty).toBe("no repository has tickets yet");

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

describe("board byte-for-byte parity", () => {
	test.skipIf(resolveCliTargets().targets.length < 2)(
		"Rust and TypeScript commands emit identical JSON bytes for board across scopes and filters",
		async () => {
			const [ts, rust] = resolveCliTargets().targets;
			const { f, otherPlace } = await seedBoardFixture();
			for (const argv of [
				["board", "sp1"],
				["board", "sp1", "--scope", "all"],
				["board", "sp1", "--scope", otherPlace],
				["board", "sp1", "--assignee", "a", "--find", "blocked"],
				["board", "sp1", "--assignee", "-", "--label", "IDEA"],
			]) {
				const a = await f.run(ts!, argv);
				const b = await f.run(rust!, argv);
				expect(b).toEqual(a);
			}
		},
	);
});
