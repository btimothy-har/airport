/**
 * The ticket tool's operations, a flight's and the controller's.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient, type AirportClient } from "../../../client/index.ts";
import { git, gitSandbox } from "../../../testing/world.ts";
import { mintTokenFile, type RunningServer } from "../../../testing/server.ts";
import { PULL, LABEL_ERROR, ALPHA, BRAVO, CONTROLLER_ENV, SERVER_FLIGHT_ENV, type Ctx, type Rig, boot, refused, makeRepo, closeRigs } from "../../../testing/extension-rig.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

const serverClients = new WeakMap<RunningServer, Map<string, AirportClient>>();
const foreignTowers = new WeakMap<RunningServer, Map<string, string>>();
const controllerOf = (rig: Rig): string => `controller:${rig.space}`;
const sessionOf = (rig: Rig, flight = "a", terminal = "t7"): string => `${rig.space}/${flight}@${terminal}`;

async function foreignTower(rig: Rig, label: string, place = ALPHA.main): Promise<string> {
	const srv = rig.server!;
	let map = foreignTowers.get(srv.running);
	if (!map) foreignTowers.set(srv.running, (map = new Map()));
	const existing = map.get(label);
	if (existing) return existing;
	const created = await srv.admin.agents.createTower({
		place_key: `${ALPHA.main}/foreign-${label}`,
		folder: place,
		label: path.basename(place),
	});
	map.set(label, created.id);
	return created.id;
}

async function asClient(rig: Rig, who: string, place = ALPHA.main): Promise<AirportClient> {
	const srv = rig.server!;
	if (who === "human") return srv.admin;
	let cache = serverClients.get(srv.running);
	if (!cache) serverClients.set(srv.running, (cache = new Map()));
	const existing = cache.get(who);
	if (existing) return existing;
	const match = who.match(/^([^/]+)\/([^@]+)@(.+)$/);
	const towerId = who.startsWith("controller:") ? who.slice("controller:".length) : match?.[1];
	if (!towerId) throw new Error(`unsupported actor: ${who}`);
	let flightId: string | undefined;
	if (match) {
		const existing = (await srv.admin.agents.listFlights(towerId)).find(f => f.callsign === match[2]);
		if (existing) {
			flightId = existing.id;
		} else {
			const created = await srv.admin.agents.createFlight(towerId, {
				callsign: match[2],
				title: `Flight ${match[2]}`,
				charter: "Work",
				repo: { key: place, label: path.basename(place), main: place, folder: null },
				effort: "med",
				terminal: match[3],
				launched: Date.now(),
				copy: { kind: "full", path: `/work/wt/${match[2]}`, branch: `wt/${match[2]}`, base: "main" },
			});
			flightId = created.id;
		}
	}
	const minted = await mintTokenFile(srv.running, match
		? { role: "pilot", tower_id: towerId, flight_id: flightId! }
		: { role: "controller", tower_id: towerId });
	if (towerId !== rig.space) {
		const db = new Database(path.join(srv.running.home, "airport.db"));
		try {
			db.run("PRAGMA busy_timeout = 5000");
			db.run("UPDATE towers SET place_key = ? WHERE id = ?", [place, towerId]);
			db.run("UPDATE tower_state SET ended_at = 1 WHERE tower_id = ?", [towerId]);
		} finally {
			db.close();
		}
	}
	const client = createClient({ baseUrl: srv.running.url, token: minted.token });
	cache.set(who, client);
	return client;
}

async function fileTicket(rig: Rig, over: Partial<{ place: string; label: string; title: string; body: string; by: string; parent: number }> = {}): Promise<number> {
	const place = over.place ?? ALPHA.main;
	const client = await asClient(rig, over.by ?? controllerOf(rig), place);
	const created = await client.tickets.create({
		place_key: place,
		place_label: over.label ?? ALPHA.label,
		title: over.title ?? "Fix the parser",
		body: over.body ?? "Make it accept tabs.",
		...(over.parent !== undefined ? { parent: over.parent } : {}),
	});
	return created.id;
}

function setFlightTerminal(dbPath: string, towerId: string, callsign: string, terminal: string): void {
	const db = new Database(dbPath);
	try {
		db.run("PRAGMA busy_timeout = 5000");
		db.run(
			"UPDATE agent_state SET terminal = ? WHERE agent_id IN (SELECT a.id FROM agents a JOIN flights f ON f.id = a.flight_id JOIN flight_state fs ON fs.flight_id = f.id WHERE f.tower_id = ? AND f.callsign = ? AND fs.status = 'open' AND a.kind = 'pilot')",
			[terminal, towerId, callsign],
		);
	} finally {
		db.close();
	}
}

async function claimTicket(rig: Rig, holder = sessionOf(rig), over: Parameters<typeof fileTicket>[1] = {}): Promise<number> {
	const id = await fileTicket(rig, over);
	const place = over.place ?? ALPHA.main;
	const ctrl = await asClient(rig, controllerOf(rig), place);
	await ctrl.tickets.postUpdate(id, { state: "ready", text: "" });
	const srv = rig.server!;
	const match = holder.match(/^([^/]+)\/([^@]+)@(.+)$/);
	const existing = match ? (await srv.admin.agents.listFlights(match[1])).find(f => f.callsign === match[2]) : undefined;
	const dbPath = path.join(srv.running.home, "airport.db");
	const pilot = await asClient(rig, holder, place);
	const changedTerminal = Boolean(match && existing && existing.terminal !== match[3]);
	if (changedTerminal && match) setFlightTerminal(dbPath, match[1], match[2], match[3]);
	try {
		await pilot.tickets.postUpdate(id, { state: "claimed", text: "" });
	} finally {
		if (changedTerminal && match && existing) setFlightTerminal(dbPath, match[1], match[2], existing.terminal);
		if (match && !existing) {
			const created = (await srv.admin.agents.listFlights(match[1])).find(f => f.callsign === match[2]);
			if (created) await srv.admin.agents.deleteFlight(match[1], created.id);
			serverClients.get(srv.running)?.delete(holder);
		}
	}
	return id;
}

describe("ticket: a flight's operations", () => {
	test("a flight files a new ticket in its own place, by its name, whatever repo it names, and is told the controller decides", async () => {
		const flight = await boot({ ...SERVER_FLIGHT_ENV, AIRPORT_REPO_LABEL: "rr" });
		const admin = flight.server!.admin;
		expect(await flight.run("ticket", { op: "file", title: "  Add a flag  ", text: "Why.\nHow.", repo: BRAVO.main })).toEqual({ text: "filed #1: the controller decides when it is ready" });
		expect(await flight.run("ticket", { op: "file", title: "Second", text: "b" })).toEqual({ text: "filed #2: the controller decides when it is ready" });
		const view = await admin.tickets.get(1);
		expect(view.ticket).toMatchObject({ place_key: ALPHA.main, place_label: "rr", title: "Add a flag", body: "Why.\nHow.", state: "new", filed_by: sessionOf(flight), holder: null, rank: null });
		expect(view.updates.map(u => [u.state, u.author])).toEqual([["new", sessionOf(flight)]]);
		expect(flight.gitCalls()).toEqual([]);
		expect(await flight.run("ticket", { op: "file", title: "", text: "b" })).toEqual(refused("file needs title, text"));
		expect(await flight.run("ticket", { op: "file", title: "a\nb", text: "b" })).toEqual(refused("a ticket needs a title of one line, 1 to 120 characters"));
		expect(await admin.tickets.list({ place: [ALPHA.main, BRAVO.main] })).toHaveLength(2);
	});

	test("a flight files a follow-up under a ticket, or beside it when that ticket is under a parent, and is told where it went; a parent of another place or a closed one is refused", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const admin = flight.server!.admin;
		const top = await fileTicket(flight);
		const abroad = await fileTicket(flight, { place: BRAVO.main, label: "o", by: "human" });
		const closed = await fileTicket(flight);
		await admin.tickets.postUpdate(closed, { state: "closed", closed_as: "dropped", text: "" });
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", parent: top })).toEqual({ text: `filed #4 under #${top}: the controller decides when it is ready` });
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", parent: 4 })).toEqual({ text: `filed #5 under #${top}: the controller decides when it is ready` });
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", parent: abroad })).toEqual(refused(`ticket #${abroad} is in another place`));
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", parent: closed })).toEqual(refused(`ticket #${closed} is closed`));
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", parent: 99 })).toEqual(refused("parent ticket #99 not found"));
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b" })).toEqual({ text: "filed #6: the controller decides when it is ready" });
		const parents = await Promise.all([4, 5, 6].map(async id => (await admin.tickets.get(id)).ticket.parent));
		expect(parents).toEqual([top, top, null]);
		expect(await admin.tickets.list({ place: [ALPHA.main, BRAVO.main] })).toHaveLength(6);
	});

	test("a flight files a ticket that waits for others, in any place, and is told which; one that is not a ticket is refused", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const admin = flight.server!.admin;
		const top = await fileTicket(flight);
		const abroad = await fileTicket(flight, { place: BRAVO.main, label: "o", by: "human" });
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", after: [abroad, top] })).toEqual({ text: `filed #3, waiting for #${top}, #${abroad}: the controller decides when it is ready` });
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", parent: top, after: [3] })).toEqual({ text: `filed #4 under #${top}, waiting for #3: the controller decides when it is ready` });
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", after: [99] })).toEqual(refused("waits_for ticket #99 not found"));
		expect((await admin.tickets.get(3)).waits_for.map(ref => ref.id)).toEqual([top, abroad]);
		expect(await admin.tickets.list({ place: [ALPHA.main, BRAVO.main] })).toHaveLength(4);
	});

	test("a flight and the controller file a ticket with labels and are told how many; a label that may not be is refused and files nothing", async () => {
		for (const env of [SERVER_FLIGHT_ENV, CONTROLLER_ENV]) {
			const said = env === CONTROLLER_ENV ? "" : ": the controller decides when it is ready";
			const rig = await boot(env);
			const admin = rig.server!.admin;
			expect(await rig.run("ticket", { op: "file", title: "a", text: "b", labels: ["Idea", "bug", "idea"] })).toEqual({ text: `filed #1, with 2 labels${said}` });
			expect(await rig.run("ticket", { op: "file", title: "a", text: "b", labels: ["bug"] })).toEqual({ text: `filed #2, with 1 label${said}` });
			expect(await rig.run("ticket", { op: "file", title: "a", text: "b", parent: 1, after: [2], labels: ["bug"] })).toEqual({ text: `filed #3 under #1, waiting for #2, with 1 label${said}` });
			expect(await rig.run("ticket", { op: "file", title: "a", text: "b", labels: [] })).toEqual({ text: `filed #4${said}` });
			const got = await Promise.all([1, 2, 4].map(async id => (await admin.tickets.get(id)).labels.map(label => label.name)));
			expect(got).toEqual([["bug", "idea"], ["bug"], []]);
			expect(await rig.run("ticket", { op: "file", title: "a", text: "b", labels: ["two words"] })).toEqual(refused(LABEL_ERROR));
			expect(await rig.run("ticket", { op: "file", title: "a", text: "b", labels: Array.from({ length: 9 }, (_, n) => `l${n}`) })).toEqual(refused("a ticket has at most 8 labels"));
			expect(await admin.tickets.list({ place: [ALPHA.main, BRAVO.main] })).toHaveLength(4);
		}
	});

	test("a flight sets the labels of a ticket of its place and the controller of a ticket in any state; they clear them with none and are told how many; a label that may not be, a missing ticket and a missing field are refused", async () => {
		for (const env of [SERVER_FLIGHT_ENV, CONTROLLER_ENV]) {
			const rig = await boot(env);
			const admin = rig.server!.admin;
			const mine = await fileTicket(rig);
			const second = await fileTicket(rig);
			const shut = await fileTicket(rig);
			await admin.tickets.postUpdate(shut, { state: "closed", closed_as: "dropped", text: "" });
			expect(await rig.run("ticket", { op: "label", ticket: mine, labels: ["idea", "Bug"] })).toEqual({ text: `#${mine} has 2 labels now: \`ticket read\` shows them` });
			expect(await rig.run("ticket", { op: "label", ticket: second, labels: ["bug"] })).toEqual({ text: `#${second} has 1 label now: \`ticket read\` shows them` });
			expect(await rig.run("ticket", { op: "label", ticket: shut, labels: ["bug"] })).toEqual({ text: `#${shut} has 1 label now: \`ticket read\` shows them` });
			const [mineView, secondView, shutView] = await Promise.all([mine, second, shut].map(id => admin.tickets.get(id)));
			expect([mineView, secondView, shutView].map(v => v.labels.map(label => label.name))).toEqual([["bug", "idea"], ["bug"], ["bug"]]);
			// A label's colour is the same on every ticket that has it.
			expect(mineView.labels[0]).toEqual(secondView.labels[0]);
			// The labels replace each other.
			expect(await rig.run("ticket", { op: "label", ticket: mine, labels: ["idea"] })).toEqual({ text: `#${mine} has 1 label now: \`ticket read\` shows them` });
			expect((await admin.tickets.get(mine)).labels.map(label => label.name)).toEqual(["idea"]);
			expect(await rig.run("ticket", { op: "label", ticket: mine })).toEqual({ text: `#${mine} has no labels now` });
			expect(await rig.run("ticket", { op: "label", ticket: second, labels: [] })).toEqual({ text: `#${second} has no labels now` });
			expect([(await admin.tickets.get(mine)).labels, (await admin.tickets.get(second)).labels]).toEqual([[], []]);
			// No extra update is added for label edits.
			expect((await admin.tickets.get(mine)).updates.map(u => u.state)).toEqual(["new"]);

			expect(await rig.run("ticket", { op: "label", labels: ["bug"] })).toEqual(refused("label needs ticket"));
			expect(await rig.run("ticket", { op: "label", ticket: 99, labels: ["bug"] })).toEqual(refused("not found on the airport server"));
			expect(await rig.run("ticket", { op: "label", ticket: shut, labels: ["bug", "two words"] })).toEqual(refused(LABEL_ERROR));
			expect(await rig.run("ticket", { op: "label", ticket: shut, labels: Array.from({ length: 9 }, (_, n) => `l${n}`) })).toEqual(refused("a ticket has at most 8 labels"));
			expect((await admin.tickets.get(shut)).labels.map(label => label.name)).toEqual(["bug"]);
		}
	});

	test("a flight is refused the labels of a ticket of another place, as claim is, and the ticket keeps its labels", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const admin = flight.server!.admin;
		const abroad = await fileTicket(flight, { place: BRAVO.main, label: "o", by: "human" });
		await admin.tickets.updateMetadata(abroad, { labels: ["keep"] });
		expect(await flight.run("ticket", { op: "label", ticket: abroad, labels: ["bug"] })).toEqual(refused(`ticket #${abroad} is in another place`));
		expect(await flight.run("ticket", { op: "label", ticket: abroad })).toEqual(refused(`ticket #${abroad} is in another place`));
		expect((await admin.tickets.get(abroad)).labels.map(label => label.name)).toEqual(["keep"]);
	});

	test("label and file given the singular label for labels are refused and change nothing; with labels given too it is not read", async () => {
		const said = "`labels` is the list of a ticket's labels; `label` names the label `colour` recolours";
		for (const env of [SERVER_FLIGHT_ENV, CONTROLLER_ENV]) {
			const rig = await boot(env);
			const admin = rig.server!.admin;
			const id = await fileTicket(rig);
			await admin.tickets.updateMetadata(id, { labels: ["bug"] });
			expect(await rig.run("ticket", { op: "label", ticket: id, label: "idea" })).toEqual(refused(said));
			expect(await rig.run("ticket", { op: "file", title: "a", text: "b", label: "idea" })).toEqual(refused(said));
			expect(await admin.tickets.list({ place: [ALPHA.main, BRAVO.main] })).toHaveLength(1);
			expect((await admin.tickets.get(id)).labels.map(l => l.name)).toEqual(["bug"]);
			expect((await admin.tickets.listLabels(ALPHA.main)).map(found => found.name)).toEqual(["bug"]);
			expect(await rig.run("ticket", { op: "label", ticket: id, label: "idea", labels: [] })).toEqual({ text: `#${id} has no labels now` });
		}
	});

	test("a flight cannot recolour a label, whatever else it gives, and the label keeps its colour", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const admin = flight.server!.admin;
		const id = await fileTicket(flight);
		await admin.tickets.updateMetadata(id, { labels: ["bug"] });
		await admin.tickets.updateLabelColour("bug", "red");
		expect(await flight.run("ticket", { op: "colour", label: "bug", colour: "blue" })).toEqual(refused("a flight cannot recolour a label"));
		expect(await flight.run("ticket", { op: "colour", ticket: id, label: "bug", colour: "blue" })).toEqual(refused("a flight cannot recolour a label"));
		expect((await admin.tickets.get(id)).labels).toEqual([{ name: "bug", colour: "red" }]);
	});

	test("a flight claims a ready ticket of its place for itself, and nothing else: not a new or closed one, nor one of another place", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const admin = flight.server!.admin;
		const fresh = await fileTicket(flight);
		const ready = await fileTicket(flight);
		const closed = await fileTicket(flight);
		const abroad = await fileTicket(flight, { place: BRAVO.main, label: "o", by: "human" });
		const abroadReady = await fileTicket(flight, { place: BRAVO.main, label: "o", by: "human" });
		await admin.tickets.postUpdate(ready, { state: "ready", text: "" });
		await admin.tickets.postUpdate(abroadReady, { state: "ready", text: "" });
		await admin.tickets.postUpdate(closed, { state: "closed", closed_as: "dropped", text: "" });
		const sp2 = await foreignTower(flight, "sp2", BRAVO.main);
		const abroadHeld = await claimTicket(flight, `${sp2}/b@t3`, { place: BRAVO.main, label: "o", by: "human" });
		const namesake = await fileTicket(flight, { place: BRAVO.main, label: ALPHA.label, by: "human" });
		const renamed = await fileTicket(flight, { label: "an old name" });
		await admin.tickets.postUpdate(renamed, { state: "ready", text: "" });
		const refusedIds = [fresh, closed, abroad, abroadReady, abroadHeld, namesake];
		const before = await Promise.all(refusedIds.map(id => admin.tickets.get(id)));

		expect(await flight.run("ticket", { op: "claim", ticket: fresh })).toEqual(refused(`ticket #${fresh} is new; promote to ready first`));
		expect(await flight.run("ticket", { op: "claim", ticket: ready })).toEqual({ text: `claimed #${ready}` });
		expect((await admin.tickets.get(ready)).ticket).toMatchObject({ state: "claimed", holder: sessionOf(flight) });
		expect(await flight.run("ticket", { op: "claim", ticket: closed })).toEqual(refused(`ticket #${closed} is closed`));
		for (const id of [abroad, abroadReady, abroadHeld, namesake]) expect(await flight.run("ticket", { op: "claim", ticket: id })).toEqual(refused(`ticket #${id} is in another place`));
		// The place is told by its key: a ticket of another one with this one's label is not this one's, and one of this one under an old label is.
		expect(await flight.run("ticket", { op: "claim", ticket: renamed })).toEqual({ text: `claimed #${renamed}` });
		expect(await flight.run("ticket", { op: "claim", ticket: 99 })).toEqual(refused("not found on the airport server"));
		expect(await Promise.all(refusedIds.map(id => admin.tickets.get(id)))).toEqual(before);
	});

	test("a flight that claims a ticket it holds is told so and nothing is written", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const admin = flight.server!.admin;
		const id = await claimTicket(flight);
		const before = await admin.tickets.get(id);
		expect(await flight.run("ticket", { op: "claim", ticket: id })).toEqual({ text: `claimed #${id}` });
		expect(await admin.tickets.get(id)).toEqual(before);
	});

	test("a flight takes over a ticket an earlier session of its own flight holds, and is refused one another flight holds", async () => {
		const pilot = await boot(SERVER_FLIGHT_ENV);
		const admin = pilot.server!.admin;
		const earlier = await claimTicket(pilot, sessionOf(pilot, "a", "t8"));
		const otherHolder = sessionOf(pilot, "b", "t3");
		const other = await claimTicket(pilot, otherHolder);
		const before = await admin.tickets.get(other);
		expect(await pilot.run("ticket", { op: "claim", ticket: earlier })).toEqual({ text: `claimed #${earlier}` });
		expect((await admin.tickets.get(earlier)).ticket).toMatchObject({ state: "claimed", holder: sessionOf(pilot) });
		expect(await pilot.run("ticket", { op: "claim", ticket: other })).toEqual(refused(`ticket #${other} is held by ${otherHolder}`));
		expect(await admin.tickets.get(other)).toEqual(before);
	});

	test("a flight's note and done carry the branch of the folder the call runs in, as git names it, and none when git gives none", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const admin = flight.server!.admin;
		const work = makeRepo(flight.dir, "work");
		git(work.main, "checkout", "-q", "-b", "feature/x");
		const detached = makeRepo(flight.dir, "detached");
		git(detached.main, "checkout", "-q", "--detach");
		const plain = path.join(flight.dir, "plain");
		fs.mkdirSync(plain);
		const [noted, finished, other, detachedNote, outsideNote] = [
			await claimTicket(flight),
			await claimTicket(flight),
			await claimTicket(flight),
			await claimTicket(flight),
			await claimTicket(flight),
		];
		const at = (folder: string): Ctx => flight.ctx({ cwd: folder });
		expect(await flight.run("ticket", { op: "note", ticket: noted, text: "started" }, at(work.main))).toEqual({ text: `noted on #${noted}` });
		expect(await flight.run("ticket", { op: "done", tickets: [other, finished, other], text: "finished", pull: PULL }, at(work.main))).toEqual({ text: `done: #${other}, #${finished}` });
		expect(await flight.run("ticket", { op: "note", ticket: detachedNote, text: "here" }, at(detached.main))).toEqual({ text: `noted on #${detachedNote}` });
		expect(await flight.run("ticket", { op: "note", ticket: outsideNote, text: "here" }, at(plain))).toEqual({ text: `noted on #${outsideNote}` });

		const views = await Promise.all([noted, finished, other, detachedNote, outsideNote].map(id => admin.tickets.get(id)));
		expect(views.map(v => v.ticket.branch)).toEqual(["feature/x", "feature/x", "feature/x", null, null]);
		expect([views[0].updates.at(-1), views[3].updates.at(-1)].map(u => [u?.author, u?.text])).toEqual([
			[sessionOf(flight), "started"],
			[sessionOf(flight), "here"],
		]);
		expect([views[1].ticket, views[2].ticket]).toMatchObject([{ state: "done", pull: PULL }, { state: "done", pull: PULL }]);
		const head = ["symbolic-ref", "--short", "-q", "HEAD"];
		expect(flight.gitCalls()).toEqual([work.main, work.main, detached.main, plain].map(folder => ["-C", folder, ...head]));
	});

	test("a branch the pilot names is the ticket's branch, by a note at any time, by done and by release, over the folder's; an empty or many-line one is refused", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const admin = flight.server!.admin;
		const self = await asClient(flight, sessionOf(flight));
		const work = makeRepo(flight.dir, "work");
		git(work.main, "checkout", "-q", "-b", "feature/folder");
		const [first, later, finished, letGo] = [
			await claimTicket(flight),
			await claimTicket(flight),
			await claimTicket(flight),
			await claimTicket(flight),
		];
		const at: Ctx = flight.ctx({ cwd: work.main });

		expect(await flight.run("ticket", { op: "note", ticket: first, text: "started", branch: "feature/second" }, at)).toEqual({ text: `noted on #${first}` });
		expect(await flight.run("ticket", { op: "note", ticket: later, text: "started" }, at)).toEqual({ text: `noted on #${later}` });
		expect(await flight.run("ticket", { op: "note", ticket: later, text: "moved", branch: "feature/moved" }, at)).toEqual({ text: `noted on #${later}` });
		// An ordinary later note leaves a recorded branch as it is.
		expect(await flight.run("ticket", { op: "note", ticket: later, text: "more" }, at)).toEqual({ text: `noted on #${later}` });
		expect(await flight.run("ticket", { op: "done", tickets: [finished], text: "finished", branch: "feature/done" }, at)).toEqual({ text: `done: #${finished}` });
		await self.tickets.postUpdate(letGo, { state: "claimed", text: "started", branch: "feature/folder" });
		expect(await flight.run("ticket", { op: "release", ticket: letGo, text: "stopped", branch: "feature/second" }, at)).toEqual({ text: `released #${letGo}: it is back in the queue` });

		const views = await Promise.all([first, later, finished, letGo].map(id => admin.tickets.get(id)));
		expect(views.map(v => v.ticket.branch)).toEqual(["feature/second", "feature/moved", "feature/done", "feature/second"]);
		for (const branch of ["", "  ", "two\nlines", "x".repeat(201)]) expect(await flight.run("ticket", { op: "note", ticket: first, text: "x", branch }, at)).toEqual(refused("branch must be one line of 1 to 200 characters"));
		// What is stored is the trimmed name, up to 200 characters.
		expect(await flight.run("ticket", { op: "note", ticket: first, text: "padded", branch: ` ${"y".repeat(200)} ` }, at)).toEqual({ text: `noted on #${first}` });
		expect((await admin.tickets.get(first)).ticket.branch).toBe("y".repeat(200));
	});

	test("a flight lets go of a ticket it claimed: it is back in the queue with its branch and can be claimed again", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const admin = flight.server!.admin;
		const self = await asClient(flight, sessionOf(flight));
		const work = makeRepo(flight.dir, "work");
		git(work.main, "checkout", "-q", "-b", "feature/x");
		const plain = path.join(flight.dir, "plain");
		fs.mkdirSync(plain);
		const [bare, named, outside] = [await claimTicket(flight), await claimTicket(flight), await claimTicket(flight)];
		await self.tickets.postUpdate(named, { state: "claimed", text: "started", branch: "feature/own" });
		const at = (folder: string): Ctx => flight.ctx({ cwd: folder });

		for (const id of [bare, named]) expect(await flight.run("ticket", { op: "release", ticket: id, text: "stopped half way" }, at(work.main))).toEqual({ text: `released #${id}: it is back in the queue` });
		expect(await flight.run("ticket", { op: "release", ticket: outside, text: "stopped half way" }, at(plain))).toEqual({ text: `released #${outside}: it is back in the queue` });

		const all = await Promise.all([bare, named, outside].map(id => admin.tickets.get(id)));
		expect(all.map(v => v.ticket)).toMatchObject([{ branch: "feature/x" }, { branch: "feature/own" }, { branch: null }].map(facts => ({ ...facts, state: "ready", holder: null })));
		// Once back in the queue it is the flight's to claim again.
		expect(await flight.run("ticket", { op: "claim", ticket: bare })).toEqual({ text: `claimed #${bare}` });
	});

	test("a flight is refused a release of a ticket it does not hold, one that is new, ready or closed, or with no reason or one of over 8000 characters, and the ticket stays as it was", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const admin = flight.server!.admin;
		const mine = await claimTicket(flight);
		const sp2 = await foreignTower(flight, "sp2");
		const elsewhereHolder = sessionOf(flight, "b", "t3");
		const elsewhere = await claimTicket(flight, elsewhereHolder);
		const abroad = await claimTicket(flight, `${sp2}/a@t7`);
		const fresh = await fileTicket(flight);
		const ready = await fileTicket(flight);
		const closed = await fileTicket(flight);
		await admin.tickets.postUpdate(ready, { state: "ready", text: "" });
		await admin.tickets.postUpdate(closed, { state: "closed", closed_as: "dropped", text: "" });
		const ids = [mine, elsewhere, abroad, fresh, ready, closed];
		const before = await Promise.all(ids.map(id => admin.tickets.get(id)));

		expect(await flight.run("ticket", { op: "release", ticket: elsewhere, text: "x" })).toEqual(refused(`ticket #${elsewhere} is held by ${elsewhereHolder}; holder must let go or use release-all`));
		expect(await flight.run("ticket", { op: "release", ticket: abroad, text: "x" })).toEqual(refused(`ticket #${abroad} is held by another tower's flight`));
		expect(await flight.run("ticket", { op: "release", ticket: fresh, text: "x" })).toEqual(refused("only controller or human may promote to ready"));
		expect(await flight.run("ticket", { op: "release", ticket: ready, text: "x" })).toEqual(refused("only controller or human may update a ready ticket"));
		expect(await flight.run("ticket", { op: "release", ticket: closed, text: "x" })).toEqual(refused(`ticket #${closed} is closed`));
		expect(await flight.run("ticket", { op: "release", ticket: mine, text: " \n " })).toEqual(refused("an update needs a text of 1 to 8000 characters"));
		expect(await flight.run("ticket", { op: "release", ticket: mine, text: "x".repeat(8001) })).toEqual(refused("an update needs a text of at most 8000 characters"));
		expect(await flight.run("ticket", { op: "release", ticket: 99, text: "x" })).toEqual(refused("not found on the airport server"));
		expect(await Promise.all(ids.map(id => admin.tickets.get(id)))).toEqual(before);
		expect(await flight.run("ticket", { op: "release", ticket: mine, text: "x".repeat(8000) })).toEqual({ text: `released #${mine}: it is back in the queue` });
	});

	test("a flight's done passes the pull request and takes a lone ticket as a list of one, and tickets win when both are given", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const admin = flight.server!.admin;
		const [first, second, third] = [await claimTicket(flight), await claimTicket(flight), await claimTicket(flight)];
		expect(await flight.run("ticket", { op: "done", ticket: first, text: "x", pull: PULL })).toEqual({ text: `done: #${first}` });
		expect(await flight.run("ticket", { op: "done", ticket: third, tickets: [second], text: "x" })).toEqual({ text: `done: #${second}` });
		const views = await Promise.all([first, second, third].map(id => admin.tickets.get(id)));
		expect(views.map(v => v.ticket.state)).toEqual(["done", "done", "claimed"]);
		expect(views[0].ticket.pull).toBe(PULL);
	});

	test("a flight's note and done are refused for a ticket a session of another flight holds, and change nothing", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const admin = flight.server!.admin;
		const mine = await claimTicket(flight);
		const sp2 = await foreignTower(flight, "sp2");
		const elsewhereHolder = sessionOf(flight, "b", "t9");
		const elsewhere = await claimTicket(flight, elsewhereHolder);
		const abroad = await claimTicket(flight, `${sp2}/a@t7`);
		const fresh = await fileTicket(flight);
		const ids = [mine, elsewhere, abroad, fresh];
		const before = await Promise.all(ids.map(id => admin.tickets.get(id)));
		expect(await flight.run("ticket", { op: "note", ticket: elsewhere, text: "x" })).toEqual(refused(`ticket #${elsewhere} is held by ${elsewhereHolder}`));
		expect(await flight.run("ticket", { op: "note", ticket: abroad, text: "x" })).toEqual(refused(`ticket #${abroad} is held by another tower's flight`));
		expect(await flight.run("ticket", { op: "note", ticket: fresh, text: "x" })).toEqual(refused("only controller or human may update a new ticket"));
		// The server applies done in order: a first refusal leaves the rest of the batch alone.
		expect(await flight.run("ticket", { op: "done", tickets: [elsewhere, mine], text: "x" })).toEqual(refused(`ticket #${elsewhere} is held by ${elsewhereHolder}`));
		expect(await Promise.all(ids.map(id => admin.tickets.get(id)))).toEqual(before);
	});

	test("a flight cannot ready, under, after or close, whatever else it gives, and the tickets stay as they were", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const admin = flight.server!.admin;
		const id = await fileTicket(flight);
		const other = await fileTicket(flight);
		expect(await flight.run("ticket", { op: "ready", tickets: [id], ticket: id, text: "x" })).toEqual(refused("a flight cannot make tickets ready"));
		expect(await flight.run("ticket", { op: "under", tickets: [id], ticket: id, parent: other })).toEqual(refused("a flight cannot put tickets under a parent"));
		expect(await flight.run("ticket", { op: "after", ticket: id, after: [other] })).toEqual(refused("a flight cannot set what a ticket waits for"));
		expect(await flight.run("ticket", { op: "close", ticket: id, as: "dropped", tickets: [id] })).toEqual(refused("a flight cannot close"));
		const view = await admin.tickets.get(id);
		expect(view.ticket).toMatchObject({ state: "new", rank: null, closed_as: null, parent: null });
		expect(view.waits_for).toEqual([]);
	});
});

describe("ticket: the controller's operations", () => {
	test("the controller files in its tower's place by its name when it names none, and the answer says nothing of the controller's decision", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const admin = controller.server!.admin;
		expect(await controller.run("ticket", { op: "file", title: " Add it ", text: "Why." })).toEqual({ text: "filed #1" });
		const view = await admin.tickets.get(1);
		expect(view.ticket).toMatchObject({ place_key: ALPHA.main, title: "Add it", body: "Why.", state: "new", filed_by: controllerOf(controller) });
		expect(view.updates.map(u => [u.state, u.author])).toEqual([["new", controllerOf(controller)]]);
		expect(controller.gitCalls()).toEqual([]);
	});

	test("the controller files under a parent and is told where the ticket went, puts tickets under a parent or takes them out with under, and closes a parent last", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const admin = controller.server!.admin;
		const [one, two, three, four] = [await fileTicket(controller), await fileTicket(controller), await fileTicket(controller), await fileTicket(controller)];
		expect(await controller.run("ticket", { op: "file", title: "a", text: "b", parent: four })).toEqual({ text: "filed #5 under #4" });
		expect(await controller.run("ticket", { op: "file", title: "a", text: "b", parent: 5 })).toEqual({ text: "filed #6 under #4" });
		expect(await controller.run("ticket", { op: "file", title: "a", text: "b", parent: 99 })).toEqual(refused("parent ticket #99 not found"));
		expect(await admin.tickets.list({ place: [ALPHA.main] })).toHaveLength(6);

		expect(await controller.run("ticket", { op: "under", tickets: [one, two], parent: three })).toEqual({ text: `#${one}, #${two} are under #${three}` });
		expect([(await admin.tickets.get(one)).ticket.parent, (await admin.tickets.get(two)).ticket.parent]).toEqual([three, three]);
		expect((await controller.run("ticket", { op: "close", ticket: three, as: "merged" })).isError).toBe(true);
		expect(await controller.run("ticket", { op: "under", tickets: [one, two] })).toEqual({ text: `#${one}, #${two} have no parent now` });
		expect(await controller.run("ticket", { op: "under", ticket: one, parent: three })).toEqual({ text: `#${one} is under #${three}` });
		expect(await controller.run("ticket", { op: "under", ticket: one })).toEqual({ text: `#${one} has no parent now` });
		expect((await admin.tickets.get(one)).ticket.parent).toBeNull();

		expect(await controller.run("ticket", { op: "under", parent: three })).toEqual(refused("under needs ticket or tickets"));
		expect(await controller.run("ticket", { op: "under", tickets: [], parent: three })).toEqual(refused("under needs ticket or tickets"));
		expect((await controller.run("ticket", { op: "under", tickets: [three], parent: three })).isError).toBe(true);
		expect(await controller.run("ticket", { op: "under", tickets: [99], parent: three })).toEqual(refused("not found on the airport server"));
		expect((await controller.run("ticket", { op: "under", tickets: [three], parent: 5 })).isError).toBe(true);
		expect(await controller.run("ticket", { op: "under", tickets: [two], parent: 99 })).toEqual(refused("parent ticket #99 not found"));
		expect([(await admin.tickets.get(two)).ticket.parent, (await admin.tickets.get(three)).ticket.parent]).toEqual([null, null]);
	});

	test("the controller files a ticket that waits for others, sets what a ticket waits for with after and clears it, and is refused only what is not a ticket", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const admin = controller.server!.admin;
		const [one, two, three] = [await fileTicket(controller), await fileTicket(controller), await fileTicket(controller)];
		expect(await controller.run("ticket", { op: "file", title: "a", text: "b", after: [two, one, two] })).toEqual({ text: `filed #4, waiting for #${one}, #${two}` });
		expect(await controller.run("ticket", { op: "after", ticket: 4, after: [three] })).toEqual({ text: `#4 waits for #${three}` });
		expect((await admin.tickets.get(4)).waits_for.map(ref => ref.id)).toEqual([three]);
		expect(await controller.run("ticket", { op: "after", ticket: 4 })).toEqual({ text: "#4 waits for no ticket now" });
		expect(await controller.run("ticket", { op: "after", ticket: 4, after: [] })).toEqual({ text: "#4 waits for no ticket now" });
		expect(await controller.run("ticket", { op: "after", after: [one] })).toEqual(refused("after needs ticket"));
		expect((await controller.run("ticket", { op: "after", ticket: 4, after: [4] })).isError).toBe(true);
		expect((await controller.run("ticket", { op: "after", ticket: 4, after: [99] })).isError).toBe(true);
		expect(await controller.run("ticket", { op: "after", ticket: 99, after: [one] })).toEqual(refused("not found on the airport server"));
		expect((await admin.tickets.get(4)).waits_for).toEqual([]);
		// Nothing is held back: a ticket that waits for an open one is put in the queue as any other.
		await controller.run("ticket", { op: "after", ticket: three, after: [one] });
		expect(await controller.run("ticket", { op: "ready", ticket: three })).toEqual({ text: `ready, in this order: #${three}` });
	});

	test("the controller recolours a label on every ticket that has it, and is refused a label no ticket had, a colour not on the list, a name a label may not be, and a missing field", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const admin = controller.server!.admin;
		const [one, two] = [await fileTicket(controller), await fileTicket(controller)];
		await admin.tickets.updateMetadata(one, { labels: ["bug", "idea"] });
		await admin.tickets.updateMetadata(two, { labels: ["bug"] });
		await admin.tickets.updateLabelColour("idea", "green");
		expect(await controller.run("ticket", { op: "colour", label: "Bug", colour: "blue" })).toEqual({ text: "the label is blue now" });
		expect((await admin.tickets.get(one)).labels).toEqual([{ name: "bug", colour: "blue" }, { name: "idea", colour: "green" }]);
		expect((await admin.tickets.get(two)).labels).toEqual([{ name: "bug", colour: "blue" }]);
		expect(await controller.run("ticket", { op: "colour", label: "idea", colour: "magenta" })).toEqual({ text: "the label is magenta now" });
		expect(await controller.run("ticket", { op: "colour", label: "x", colour: "red" })).toEqual(refused("not found on the airport server"));
		expect((await controller.run("ticket", { op: "colour", label: "bug", colour: "purple" })).isError).toBe(true);
		expect(await controller.run("ticket", { op: "colour", label: "two words", colour: "red" })).toEqual(refused(LABEL_ERROR));
		expect(await controller.run("ticket", { op: "colour", colour: "red" })).toEqual(refused("colour needs label, colour"));
		expect(await controller.run("ticket", { op: "colour", label: "bug" })).toEqual(refused("colour needs label, colour"));
		expect((await admin.tickets.get(one)).labels).toEqual([{ name: "bug", colour: "blue" }, { name: "idea", colour: "magenta" }]);
		expect((await admin.tickets.get(two)).labels).toEqual([{ name: "bug", colour: "blue" }]);
	});

	test("an empty repo counts as not given, for file and for list", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const admin = controller.server!.admin;
		await fileTicket(controller);
		const plain = await controller.run("ticket", { op: "list" });
		expect(await controller.run("ticket", { op: "list", repo: "" })).toEqual(plain);
		expect(await controller.run("ticket", { op: "file", title: "t", text: "b", repo: "" })).toEqual({ text: "filed #2" });
		expect((await admin.tickets.get(2)).ticket).toMatchObject({ place_key: ALPHA.main, filed_by: controllerOf(controller) });
		expect(controller.gitCalls()).toEqual([]);
	});

	test("a repo given to read, note, ready or close is neither looked up nor refused", async () => {
		const repo = "/nowhere";
		const controller = await boot(CONTROLLER_ENV);
		const id = await fileTicket(controller);
		expect((await controller.run("ticket", { op: "read", ticket: id, repo })).text).toStartWith(`Ticket #${id}`);
		expect(await controller.run("ticket", { op: "note", ticket: id, text: "x", repo })).toEqual({ text: `noted on #${id}` });
		expect(await controller.run("ticket", { op: "ready", tickets: [id], repo })).toEqual({ text: `ready, in this order: #${id}` });
		expect(await controller.run("ticket", { op: "close", ticket: id, as: "dropped", repo })).toEqual({ text: `closed #${id} as dropped` });
		expect(controller.gitCalls()).toEqual([]);
		const flight = await boot(SERVER_FLIGHT_ENV);
		const mine = await claimTicket(flight);
		expect((await flight.run("ticket", { op: "read", ticket: mine, repo })).text).toStartWith(`Ticket #${mine}`);
		expect(flight.gitCalls()).toEqual([]);
	});

	test("the controller readies tickets in the order given, and is refused what the store refuses", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const admin = controller.server!.admin;
		const [first, second, third] = [await fileTicket(controller), await fileTicket(controller), await fileTicket(controller)];
		const held = await claimTicket(controller);
		expect(await controller.run("ticket", { op: "ready", tickets: [third, first, third] })).toEqual({ text: `ready, in this order: #${third}, #${first}` });
		expect((await admin.tickets.list({ place: [ALPHA.main] })).map(entry => [entry.ticket.id, entry.ticket.state])).toEqual([[third, "ready"], [first, "ready"], [second, "new"], [held, "claimed"]]);
		expect(await controller.run("ticket", { op: "ready", tickets: [99, first] })).toEqual(refused("not found on the airport server"));
		expect((await controller.run("ticket", { op: "ready", tickets: [held] })).isError).toBe(true);
	});

	test("the controller's ready takes a lone ticket as a list of one, and tickets win when both are given", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const admin = controller.server!.admin;
		const [first, second, third] = [await fileTicket(controller), await fileTicket(controller), await fileTicket(controller)];
		expect(await controller.run("ticket", { op: "ready", ticket: second })).toEqual({ text: `ready, in this order: #${second}` });
		expect(await controller.run("ticket", { op: "ready", ticket: third, tickets: [first] })).toEqual({ text: `ready, in this order: #${first}` });
		const states = await Promise.all([first, second, third].map(async id => (await admin.tickets.get(id)).ticket.state));
		expect(states).toEqual(["ready", "ready", "new"]);
	});

	test("the controller closes a ticket as merged or dropped, and writes a controller note of its own with no branch", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const admin = controller.server!.admin;
		const mine = await fileTicket(controller);
		const otherHolder = sessionOf(controller, "b", "t3");
		const otherClient = await asClient(controller, otherHolder);
		const selfClient = await asClient(controller, sessionOf(controller));
		const held = await claimTicket(controller, otherHolder);
		const finished = await claimTicket(controller);
		await otherClient.tickets.postUpdate(held, { state: "claimed", text: "started", branch: "feature/z" });
		expect(await controller.run("ticket", { op: "note", ticket: held, text: "  hold on  " })).toEqual({ text: `noted on #${held}` });
		expect(await controller.run("ticket", { op: "note", ticket: mine, text: "a thought" })).toEqual({ text: `noted on #${mine}` });
		const heldView = await admin.tickets.get(held);
		expect(heldView.updates.at(-1)).toMatchObject({ author: controllerOf(controller), text: "hold on" });
		expect(heldView.ticket).toMatchObject({ state: "claimed", holder: otherHolder, branch: "feature/z" });
		expect((await admin.tickets.get(mine)).ticket.branch).toBeNull();
		expect(controller.gitCalls()).toEqual([]);

		expect(await controller.run("ticket", { op: "close", ticket: mine, as: "dropped" })).toEqual({ text: `closed #${mine} as dropped` });
		await selfClient.tickets.postUpdate(finished, { state: "done", text: "done", pull: PULL });
		expect(await controller.run("ticket", { op: "close", ticket: finished, as: "merged" })).toEqual({ text: `closed #${finished} as merged` });
		const closed = await Promise.all([mine, finished].map(id => admin.tickets.get(id)));
		expect(closed.map(v => [v.ticket.state, v.ticket.closed_as])).toEqual([["closed", "dropped"], ["closed", "merged"]]);
		expect((await controller.run("ticket", { op: "close", ticket: mine, as: "merged" })).isError).toBe(true);
		expect((await controller.run("ticket", { op: "note", ticket: mine, text: "late" })).isError).toBe(true);
		expect(await controller.run("ticket", { op: "note", ticket: 99, text: "x" })).toEqual(refused("not found on the airport server"));
	});

	test("the controller closes a done ticket with no pull request as completed, read and list show it, and a ticket with an open ticket under it is refused for completed too", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const admin = controller.server!.admin;
		const pilotClient = await asClient(controller, sessionOf(controller));
		const explored = await claimTicket(controller, sessionOf(controller), { title: "An exploration" });
		const parent = await fileTicket(controller, { title: "A parent" });
		await pilotClient.tickets.postUpdate(explored, { state: "done", text: "the report" });
		const child = await fileTicket(controller, { parent });
		expect((await controller.run("ticket", { op: "close", ticket: parent, as: "completed" })).isError).toBe(true);
		expect(await controller.run("ticket", { op: "close", ticket: explored, as: "completed" })).toEqual({ text: `closed #${explored} as completed` });
		expect((await admin.tickets.get(explored)).ticket).toMatchObject({ state: "closed", closed_as: "completed", pull: null });
		expect((await controller.run("ticket", { op: "read", ticket: explored })).text.split("\n")[0]).toBe(`Ticket #${explored} [closed] in ${ALPHA.label}, filed by ${controllerOf(controller)} · closed as completed`);
		expect((await controller.run("ticket", { op: "list", state: "closed" })).text).toContain(`#${explored} [closed] An exploration`);
		expect((await controller.run("ticket", { op: "close", ticket: explored, as: "completed" })).isError).toBe(true);
		expect([(await admin.tickets.get(parent)).ticket.state, (await admin.tickets.get(child)).ticket.state]).toEqual(["new", "new"]);
	});

	test("a controller cannot claim, block, done or release, whatever else it gives, and the ticket stays as it was", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const admin = controller.server!.admin;
		const id = await fileTicket(controller);
		expect(await controller.run("ticket", { op: "claim", ticket: id, tickets: [id], text: "x" })).toEqual(refused("a controller cannot claim"));
		expect(await controller.run("ticket", { op: "block", ticket: id, text: "x" })).toEqual(refused("a controller cannot block"));
		expect(await controller.run("ticket", { op: "done", tickets: [id], text: "x", pull: PULL })).toEqual(refused("a controller cannot report tickets done"));
		expect(await controller.run("ticket", { op: "release", ticket: id, text: "x" })).toEqual(refused("a controller cannot release"));
		const view = await admin.tickets.get(id);
		expect(view.ticket).toMatchObject({ state: "new", holder: null, pull: null });
		expect(view.updates.map(u => u.state)).toEqual(["new"]);
	});
});
