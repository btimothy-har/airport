/**
 * How the ticket tool words what it reads: lists, tickets, parents, waits and labels.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as path from "node:path";
import { createClient, type AirportClient } from "../../../client/index.ts";
import { gitSandbox } from "../../../testing/world.ts";
import { mintTokenFile, type RunningServer } from "../../../testing/server.ts";
import { AGENT_TEXT_MARK } from "../../../core/store/tickets/types.ts";
import { NOW, PULL, LISTING, ALPHA, BRAVO, CONTROLLER_ENV, SERVER_FLIGHT_ENV, type Outcome, type Rig, boot, refused, closeRigs } from "../../../testing/extension-rig.ts";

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

describe("ticket: reading", () => {
	test("a flight lists the tickets of its place alone in the store's order, each line with its holder, branch, pull request and last entry in that order", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const ctrl = await asClient(flight, controllerOf(flight));
		const self = await asClient(flight, sessionOf(flight));
		const ids: number[] = [];
		for (const title of ["one", "two", "three", "four", "five", "six", "seven"]) ids.push(await fileTicket(flight, { title }));
		const [one, two, three, four, five, six, seven] = ids;
		for (const id of [two, three, four, six]) await ctrl.tickets.postUpdate(id, { state: "ready", text: "" });
		await self.tickets.postUpdate(two, { state: "claimed", text: "" });
		await self.tickets.postUpdate(three, { state: "claimed", text: "" });
		// Distinct millisecond timestamp on the external server process so the follow-up note is not tied with claimed_at.
		await Bun.sleep(2);
		await self.tickets.postUpdate(three, { state: "claimed", text: "started", branch: "feature/x" });
		await self.tickets.postUpdate(four, { state: "claimed", text: "" });
		await self.tickets.postUpdate(four, { state: "done", text: "finished", pull: PULL, branch: "feature/y" });
		await ctrl.tickets.postUpdate(five, { state: "new", text: "look at this" });
		await self.tickets.postUpdate(six, { state: "claimed", text: "" });
		await self.tickets.postUpdate(six, { state: "ready", text: "session ended" });
		await ctrl.tickets.postUpdate(seven, { state: "closed", closed_as: "dropped", text: "" });
		// Names that are not the session's own, though they begin like it or it begins like them.
		const sp2 = await foreignTower(flight, "sp2");
		const others = [sessionOf(flight, "a", "t70"), sessionOf(flight, "ab", "t7"), sessionOf(flight, "a", "t9"), `${sp2}/a@t7`];
		for (let at = 0; at < others.length; at++) await claimTicket(flight, others[at], { title: `other ${at}` });
		await fileTicket(flight, { place: BRAVO.main, label: BRAVO.label, title: "elsewhere" });
		const merged = await claimTicket(flight, sessionOf(flight), { title: "merged" });
		await self.tickets.postUpdate(merged, { state: "done", text: "finished", pull: PULL, branch: "feature/z" });
		await ctrl.tickets.postUpdate(merged, { state: "closed", closed_as: "merged", text: "" });
		expect(one).toBe(1);

		const lines = [
			"#6 [ready] six · last: released",
			"#1 [new] one",
			"#2 [claimed] two · held by a (you) · Flight a · last: claimed",
			"#3 [claimed] three · held by a (you) · Flight a · branch feature/x · last: note",
			`#4 [done] four · branch feature/y · ${PULL} · last: done`,
			"#5 [new] five · last: note",
			"#7 [closed] seven · last: closed",
			`#8 [claimed] other 0 · held by a (you) · Flight a · last: claimed`,
			`#9 [claimed] other 1 · held by ${sessionOf(flight, "ab", "t7")} · last: claimed`,
			`#10 [claimed] other 2 · held by a (you) · Flight a · last: claimed`,
			`#11 [claimed] other 3 · held by ${sp2}/a@t7 · last: claimed`,
			`#${merged} [closed] merged · branch feature/z · ${PULL} · last: closed`,
		];
		// Without a state the closed tickets are left out.
		const open = lines.filter(line => !line.includes("[closed]"));
		expect(await flight.run("ticket", { op: "list" })).toEqual({ text: [LISTING, ...open].join("\n") });
		// A repo a flight names is ignored, whether it is a path or a key, and no git runs to find it.
		for (const repo of [BRAVO.main, BRAVO.key, ALPHA.key]) expect(await flight.run("ticket", { op: "list", repo })).toEqual({ text: [LISTING, ...open].join("\n") });
		expect(flight.gitCalls()).toEqual([]);
		const only = (state: string): Outcome => ({ text: [LISTING, ...lines.filter(line => line.startsWith(`#`) && line.includes(`[${state}]`))].join("\n") });
		for (const state of ["ready", "new", "claimed", "done", "closed"]) expect(await flight.run("ticket", { op: "list", state })).toEqual(only(state));
	});

	test("a holder that is a listed flight of the tower shows as its callsign and title, its own claim still marked (you); any other holder shows whole", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV, { server: { flightTitle: "Mend the roof" } });
		const mkFlight = (id: string, terminal: string, title: string) => ({
			callsign: id,
			title,
			charter: "c",
			repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main, folder: false },
			terminal,
			launched: NOW,
			copy: { kind: "full" as const, path: "/s/wt", branch: "wt/20260101-000000", base: "refs/remotes/origin/main" },
		});
		const oldC = await flight.server!.admin.agents.createFlight(flight.space, mkFlight("c", "t8", "Old door"));
		const earlier = await claimTicket(flight, sessionOf(flight, "c", "t8"), { title: "earlier" });
		await flight.server!.admin.agents.deleteFlight(flight.space, oldC.id);
		await flight.server!.admin.agents.createFlight(flight.space, mkFlight("c", "t9", "Paint the door"));
		const sp2 = await foreignTower(flight, "sp2");
		const mine = await claimTicket(flight, sessionOf(flight), { title: "mine" });
		const peer = await claimTicket(flight, sessionOf(flight, "c", "t9"), { title: "peer" });
		const unlisted = await claimTicket(flight, sessionOf(flight, "d", "t3"), { title: "unlisted" });
		const foreign = await claimTicket(flight, `${sp2}/c@t9`, { title: "foreign" });
		const lines = [
			`#${earlier} [claimed] earlier · held by ${sessionOf(flight, "c", "t8")} · last: claimed`,
			`#${mine} [claimed] mine · held by a (you) · Mend the roof · last: claimed`,
			`#${peer} [claimed] peer · held by c · Paint the door · last: claimed`,
			`#${unlisted} [claimed] unlisted · held by ${sessionOf(flight, "d", "t3")} · last: claimed`,
			`#${foreign} [claimed] foreign · held by ${sp2}/c@t9 · last: claimed`,
		];
		expect(await flight.run("ticket", { op: "list" })).toEqual({ text: [LISTING, ...lines].join("\n") });
		// The first line, above the agents'-text mark, keeps the session name; the title is below the mark.
		const read = async (id: number): Promise<string[]> => (await flight.run("ticket", { op: "read", ticket: id })).text.split("\n");
		const [first, second, third] = await read(peer);
		expect([first, second, third]).toEqual([`Ticket #${peer} [claimed] in ${ALPHA.label}, filed by ${controllerOf(flight)} · held by ${sessionOf(flight, "c", "t9")}`, AGENT_TEXT_MARK, "Held by: c · Paint the door"]);
		expect((await read(mine)).slice(0, 3)).toEqual([`Ticket #${mine} [claimed] in ${ALPHA.label}, filed by ${controllerOf(flight)} · held by ${sessionOf(flight)} (you)`, AGENT_TEXT_MARK, "Held by: a (you) · Mend the roof"]);
		expect((await read(earlier))[2]).toBe("Title: earlier");
	});

	test("a list with nothing to show says so: no ticket at all, none in the place, none in the state asked for", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		expect(await flight.run("ticket", { op: "list" })).toEqual({ text: "No tickets." });
		await fileTicket(flight, { place: BRAVO.main, label: BRAVO.label });
		expect(await flight.run("ticket", { op: "list" })).toEqual({ text: "No tickets." });
		await fileTicket(flight);
		expect(await flight.run("ticket", { op: "list", state: "claimed" })).toEqual({ text: "No tickets." });
		const controller = await boot(CONTROLLER_ENV);
		expect(await controller.run("ticket", { op: "list" })).toEqual({ text: "No tickets." });
		await fileTicket(controller);
		expect(await controller.run("ticket", { op: "list", state: "done" })).toEqual({ text: "No tickets." });
	});

	test("the controller's list without a state leaves out the closed tickets, and state closed shows them", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const ctrl = await asClient(controller, controllerOf(controller));
		const first = await fileTicket(controller, { title: "kept" });
		const second = await fileTicket(controller, { title: "shut" });
		await ctrl.tickets.postUpdate(second, { state: "closed", closed_as: "merged", text: "" });
		expect(await controller.run("ticket", { op: "list" })).toEqual({ text: [LISTING, "alpha:", `#${first} [new] kept`].join("\n") });
		expect(await controller.run("ticket", { op: "list", state: "closed" })).toEqual({ text: [LISTING, "alpha:", `#${second} [closed] shut · last: closed`].join("\n") });
	});

	test("the controller lists its tower's place under its label, filtering by state and leaving out other places", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const ctrl = await asClient(controller, controllerOf(controller));
		await fileTicket(controller, { title: "alpha one" });
		const ready = await fileTicket(controller, { title: "alpha ready" });
		await fileTicket(controller, { place: BRAVO.main, label: "bravo", title: "bravo one", by: "human" });
		const sp2 = await foreignTower(controller, "sp2", "/e");
		await fileTicket(controller, { place: "/e", label: "e", title: "echo one", by: `${sp2}/x@t1` });
		await ctrl.tickets.postUpdate(ready, { state: "ready", text: "" });
		const held = await claimTicket(controller, sessionOf(controller), { title: "alpha two" });

		const all = [LISTING, "alpha:", `#${ready} [ready] alpha ready · last: promoted`, "#1 [new] alpha one", `#${held} [claimed] alpha two · held by ${sessionOf(controller)} · last: claimed`];
		expect(await controller.run("ticket", { op: "list" })).toEqual({ text: all.join("\n") });
		expect(await controller.run("ticket", { op: "list", state: "ready" })).toEqual({ text: [LISTING, "alpha:", `#${ready} [ready] alpha ready · last: promoted`].join("\n") });
		expect(await controller.run("ticket", { op: "list", state: "new" })).toEqual({ text: [LISTING, "alpha:", "#1 [new] alpha one"].join("\n") });
		expect(await controller.run("ticket", { op: "list", state: "closed" })).toEqual({ text: "No tickets." });
	});

	test("read shows a ticket of any place with its facts in order, the body, then its log in the order it was written with its notes among it by time: each log entry as one line, each note's body quoted line by line", async () => {
		const [ctrlRig, flightARig, flightBRig] = [
			await boot(CONTROLLER_ENV),
			await boot(SERVER_FLIGHT_ENV),
			await boot({ ...SERVER_FLIGHT_ENV, AIRPORT_FLIGHT: "b-2", HC_TERMINAL_ID: "t3" }),
		];
		const sessions = [[ctrlRig, controllerOf(ctrlRig)], [flightARig, sessionOf(flightARig)], [flightBRig, sessionOf(flightBRig, "b-2", "t3")]] as const;
		for (const [rig, self] of sessions) {
			// A holder is marked as the session itself when it is, by its whole name: not by flight, terminal or a prefix of the name.
			const you = (holder: string): string => (holder === self ? " (you)" : "");
			const ctrlName = controllerOf(rig);
			const selfName = sessionOf(rig);
			const sp2 = await foreignTower(rig, "sp2", BRAVO.main);
			const sp3 = await foreignTower(rig, "sp3", BRAVO.main);
			const ctrl = await asClient(rig, ctrlName);
			const pilotA = await asClient(rig, selfName);
			const everything = await fileTicket(rig, { place: BRAVO.main, label: "o", by: `${sp3}/z@t1`, body: "Line one  \n\n  indented\r\nLast" });
			await ctrl.tickets.postUpdate(everything, { state: "ready", text: "" });
			const pilotB = await asClient(rig, `${sp2}/a@t7`, BRAVO.main);
			await pilotB.tickets.postUpdate(everything, { state: "claimed", text: "" });
			// Distinct millisecond timestamps on the external server process so notes sort after their preceding transitions.
			await Bun.sleep(2);
			await pilotB.tickets.postUpdate(everything, { state: "claimed", text: "step 1\n\nstep 2", branch: "feature/x" });
			await Bun.sleep(2);
			await pilotB.tickets.postUpdate(everything, { state: "done", text: "all done", pull: PULL });
			await Bun.sleep(2);
			await ctrl.tickets.postUpdate(everything, { state: "done", text: "keep it" });
			await Bun.sleep(2);
			await ctrl.tickets.postUpdate(everything, { state: "closed", closed_as: "merged", text: "" });
			const bare = await fileTicket(rig);
			const dropped = await fileTicket(rig);
			await ctrl.tickets.postUpdate(dropped, { state: "closed", closed_as: "dropped", text: "" });
			const held = await claimTicket(rig);
			const pulled = await claimTicket(rig);
			await pilotA.tickets.postUpdate(pulled, { state: "done", text: "x", pull: PULL, branch: "feature/p" });
			const otherName = sessionOf(rig, "b-2", "t3");
			const lookalikeName = sessionOf(rig, "a", "t70");
			const longerName = sessionOf(rig, "ab", "t7");
			const other = await claimTicket(rig, otherName);
			const lookalike = await claimTicket(rig, lookalikeName);
			const longer = await claimTicket(rig, longerName);

			expect((await rig.run("ticket", { op: "read", ticket: everything })).text).toBe(
				[
					`Ticket #1 [closed] in o, filed by ${sp3}/z@t1 · closed as merged`,
					AGENT_TEXT_MARK,
					"Title: Fix the parser",
					"Branch: feature/x",
					`Pull request: ${PULL}`,
					"| Line one  ",
					"| ",
					"|   indented",
					"| Last",
					`filed by ${sp3}/z@t1`,
					`promoted into the queue by ${ctrlName}`,
					`claimed by ${sp2}/a@t7`,
					`note by ${sp2}/a@t7:`,
					"| step 1",
					"| ",
					"| step 2",
					`note by ${sp2}/a@t7:`,
					"| all done",
					`reported done by ${sp2}/a@t7`,
					`note by ${ctrlName}:`,
					"| keep it",
					`closed as merged by ${ctrlName}`,
				].join("\n"),
			);
			expect((await rig.run("ticket", { op: "read", ticket: bare })).text).toBe([`Ticket #2 [new] in alpha, filed by ${ctrlName}`, AGENT_TEXT_MARK, "Title: Fix the parser", "| Make it accept tabs.", `filed by ${ctrlName}`].join("\n"));
			expect((await rig.run("ticket", { op: "read", ticket: dropped })).text).toStartWith(`Ticket #3 [closed] in alpha, filed by ${ctrlName} · closed as dropped\n`);
			expect((await rig.run("ticket", { op: "read", ticket: held })).text).toStartWith(`Ticket #4 [claimed] in alpha, filed by ${ctrlName} · held by ${selfName}${you(selfName)}\n`);
			expect((await rig.run("ticket", { op: "read", ticket: pulled })).text).toStartWith(`Ticket #5 [done] in alpha, filed by ${ctrlName}\n${AGENT_TEXT_MARK}\nTitle: Fix the parser\nBranch: feature/p\nPull request: ${PULL}\n| Make it accept tabs.\n`);
			expect((await rig.run("ticket", { op: "read", ticket: other })).text).toStartWith(`Ticket #${other} [claimed] in alpha, filed by ${ctrlName} · held by ${otherName}${you(otherName)}\n`);
			expect((await rig.run("ticket", { op: "read", ticket: lookalike })).text).toStartWith(`Ticket #${lookalike} [claimed] in alpha, filed by ${ctrlName} · held by ${selfName}${you(selfName)}\n`);
			expect((await rig.run("ticket", { op: "read", ticket: longer })).text).toStartWith(`Ticket #${longer} [claimed] in alpha, filed by ${ctrlName} · held by ${longerName}\n`);
			expect(await rig.run("ticket", { op: "read", ticket: 99 })).toEqual(refused("not found on the airport server"));
		}
	});

	test("read prints the first line of a log entry's text on its line and quotes any further line below it", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const ctrl = await asClient(flight, controllerOf(flight));
		const holder = sessionOf(flight, "b", "t3");
		await asClient(flight, holder);
		const id = await claimTicket(flight, holder);
		const flightId = (await flight.server!.admin.agents.listFlights(flight.space)).find(f => f.callsign === "b")!.id;
		await ctrl.tickets.releaseAll({ flight_id: flightId, reason: "the flight could not be told: hc send failed\nsecond line\n\nlast" });
		const lines = (await flight.run("ticket", { op: "read", ticket: id })).text.split("\n");
		expect(lines.slice(-5)).toEqual([`claimed by ${holder}`, `released by ${controllerOf(flight)}: the flight could not be told: hc send failed`, "| second line", "| ", "| last"]);
	});

	test("read quotes a ticket's text, a note and a log entry's further lines at every line break an agent can write, as one line each", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		const ctrl = await asClient(flight, controllerOf(flight));
		const self = await asClient(flight, sessionOf(flight));
		const id = await fileTicket(flight, { body: "one\ntwo\r\nthree\rfour\vfive\u000csix\u0085seven\u2028eight\u2029nine" });
		await ctrl.tickets.postUpdate(id, { state: "ready", text: "" });
		await self.tickets.postUpdate(id, { state: "claimed", text: "" });
		// Distinct millisecond timestamps on the external server process so note sorts after claim.
		await Bun.sleep(2);
		await self.tickets.postUpdate(id, { state: "claimed", text: "a\u2028b" });
		await Bun.sleep(2);
		const flightId = (await flight.server!.admin.agents.listFlights(flight.space)).find(f => f.callsign === "a")!.id;
		await ctrl.tickets.releaseAll({ flight_id: flightId, reason: "first\u2029second" });
		const lines = (await flight.run("ticket", { op: "read", ticket: id })).text.split("\n");
		expect(lines.slice(3, 12)).toEqual(["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"].map(word => `| ${word}`));
		expect(lines.slice(-6)).toEqual([`claimed by ${sessionOf(flight)}`, `note by ${sessionOf(flight)}:`, "| a", "| b", `released by ${controllerOf(flight)}: first`, "| second"]);
	});

	test("a list shows a ticket below its parent, indented, in the listing's order among its siblings, and the parent says how many of all its tickets are closed, listed or not", async () => {
		for (const [env, heading] of [[CONTROLLER_ENV, ["alpha:"]], [SERVER_FLIGHT_ENV, []]] as const) {
			const rig = await boot(env);
			const ctrl = await asClient(rig, controllerOf(rig));
			const parent = await fileTicket(rig, { title: "parent" });
			const first = await fileTicket(rig, { title: "first", parent });
			const second = await fileTicket(rig, { title: "second", parent });
			const shut = await fileTicket(rig, { title: "shut", parent });
			const alone = await fileTicket(rig, { title: "alone" });
			await ctrl.tickets.postUpdate(shut, { state: "closed", closed_as: "dropped", text: "" });
			const listing = (state?: string): Promise<Outcome> => rig.run("ticket", { op: "list", ...(state ? { state } : {}) });

			expect(await listing()).toEqual({ text: [LISTING, ...heading, `#${parent} [new] parent (1 of 3 under it closed)`, `  #${first} [new] first`, `  #${second} [new] second`, `#${alone} [new] alone`].join("\n") });
			// A ready ticket comes first in the listing, so it is first among the tickets under its parent.
			await ctrl.tickets.postUpdate(second, { state: "ready", text: "" });
			expect(await listing()).toEqual({ text: [LISTING, ...heading, `#${parent} [new] parent (1 of 3 under it closed)`, `  #${second} [ready] second · last: promoted`, `  #${first} [new] first`, `#${alone} [new] alone`].join("\n") });
			// A ticket whose parent is not in the listing is shown unindented and says where it belongs.
			expect(await listing("ready")).toEqual({ text: [LISTING, ...heading, `#${second} [ready] second · under #${parent} · last: promoted`].join("\n") });
			expect(await listing("closed")).toEqual({ text: [LISTING, ...heading, `#${shut} [closed] shut · under #${parent} · last: closed`].join("\n") });
			// It keeps its place among the top-level tickets of the listing's order, here the queue.
			const extra = await fileTicket(rig, { title: "extra" });
			for (const [rank, id] of [[1, alone], [2, second], [3, extra]] as const) await ctrl.tickets.postUpdate(id, { state: "ready", text: "", rank });
			expect(await listing("ready")).toEqual({ text: [LISTING, ...heading, `#${alone} [ready] alone · last: promoted`, `#${second} [ready] second · under #${parent} · last: promoted`, `#${extra} [ready] extra · last: promoted`].join("\n") });
			// A parent whose tickets under it are all open says so.
			const other = await fileTicket(rig, { title: "other" });
			const o1 = await fileTicket(rig, { title: "o1", parent: other });
			const o2 = await fileTicket(rig, { title: "o2", parent: other });
			expect(await listing("new")).toEqual({ text: [LISTING, ...heading, `#${parent} [new] parent (1 of 3 under it closed)`, `  #${first} [new] first`, `#${other} [new] other (0 of 2 under it closed)`, `  #${o1} [new] o1`, `  #${o2} [new] o2`].join("\n") });
		}
	});

	test("read shows the parent of a ticket after its title, and the tickets under a ticket after its text and before its log and notes, inside the text that is information", async () => {
		for (const rig of [await boot(CONTROLLER_ENV), await boot(SERVER_FLIGHT_ENV)]) {
			const ctrlName = controllerOf(rig);
			const ctrl = await asClient(rig, ctrlName);
			const parent = await fileTicket(rig, { title: "parent", body: "Whole." });
			const child = await fileTicket(rig, { title: "child", parent });
			const other = await fileTicket(rig, { title: "other", parent });
			await ctrl.tickets.postUpdate(other, { state: "closed", closed_as: "dropped", text: "" });
			await ctrl.tickets.postUpdate(parent, { state: "new", text: "keep it" });
			expect((await rig.run("ticket", { op: "read", ticket: parent })).text).toBe(
				[`Ticket #${parent} [new] in alpha, filed by ${ctrlName}`, AGENT_TEXT_MARK, "Title: parent", "| Whole.", "Under it:", `#${child} [new] child`, `#${other} [closed] other`, `filed by ${ctrlName}`, `note by ${ctrlName}:`, "| keep it"].join("\n"),
			);
			expect((await rig.run("ticket", { op: "read", ticket: child })).text).toBe(
				[`Ticket #${child} [new] in alpha, filed by ${ctrlName}`, AGENT_TEXT_MARK, "Title: child", `under #${parent}: parent`, "| Make it accept tabs.", `filed by ${ctrlName}`].join("\n"),
			);
		}
	});

	test("list names the first three tickets a ticket waits for that are not closed and counts the rest, read names each with its state below the marking line after the parent, and a ticket that waits for none shows nothing", async () => {
		for (const env of [CONTROLLER_ENV, SERVER_FLIGHT_ENV]) {
			const rig = await boot(env);
			const ctrl = await asClient(rig, controllerOf(rig));
			const first = await fileTicket(rig, { title: "first" });
			const second = await fileTicket(rig, { title: "second" });
			const shut = await fileTicket(rig, { title: "shut" });
			const fourth = await fileTicket(rig, { title: "fourth" });
			const fifth = await fileTicket(rig, { title: "fifth" });
			const parent = await fileTicket(rig, { title: "parent" });
			const waiting = await fileTicket(rig, { title: "waiting", parent });
			await ctrl.tickets.updateMetadata(waiting, { waits_for: [first, second, shut] });
			await ctrl.tickets.postUpdate(shut, { state: "closed", closed_as: "dropped", text: "" });
			await ctrl.tickets.postUpdate(second, { state: "ready", text: "" });
			await (await asClient(rig, sessionOf(rig, "x", "t9"))).tickets.postUpdate(second, { state: "claimed", text: "" });

			const listed = (await rig.run("ticket", { op: "list" })).text.split("\n");
			expect(listed).toContain(`  #${waiting} [new] waiting · waits for #${first}, #${second}`);
			expect(listed).toContain(`#${first} [new] first`);
			expect((await rig.run("ticket", { op: "read", ticket: waiting })).text.split("\n").slice(1, 5)).toEqual([AGENT_TEXT_MARK, "Title: waiting", `under #${parent}: parent`, `waits for #${first} [new], #${second} [claimed], #${shut} [dropped]`]);
			expect((await rig.run("ticket", { op: "read", ticket: first })).text).not.toContain("waits for");
			await ctrl.tickets.updateMetadata(waiting, { waits_for: [first, second, fourth, fifth, parent] });
			expect((await rig.run("ticket", { op: "list" })).text.split("\n")).toContain(`  #${waiting} [new] waiting · waits for #${first}, #${second}, #${fourth} +2 more`);
		}
	});

	test("list shows a ticket's labels after its parent when that is not listed and before what it waits for, the first three and then +N more; a ticket with none shows nothing", async () => {
		for (const env of [CONTROLLER_ENV, SERVER_FLIGHT_ENV]) {
			const rig = await boot(env);
			const ctrl = await asClient(rig, controllerOf(rig));
			const many = await fileTicket(rig, { title: "many" });
			const few = await fileTicket(rig, { title: "few" });
			const none = await fileTicket(rig, { title: "none" });
			await ctrl.tickets.updateMetadata(many, { labels: ["a", "b", "c", "d", "e"] });
			await ctrl.tickets.updateMetadata(few, { labels: ["bug", "idea"] });
			const parent = await claimTicket(rig, sessionOf(rig, "x", "t9"), { title: "parent" });
			const child = await fileTicket(rig, { title: "child", parent });
			await ctrl.tickets.updateMetadata(child, { labels: ["bug"], waits_for: [few] });
			const listed = (await rig.run("ticket", { op: "list", state: "new" })).text.split("\n");
			expect(listed).toContain(`#${many} [new] many · labels a, b, c +2 more`);
			expect(listed).toContain(`#${few} [new] few · labels bug, idea`);
			expect(listed).toContain(`#${none} [new] none`);
			expect(listed).toContain(`#${child} [new] child · under #${parent} · labels bug · waits for #${few}`);
		}
	});

	test("list ends with the labels in use in the places it lists, each with its colour and its tickets that are not closed, leaving out a label only closed tickets have or only a place it does not list has, also when no ticket is listed; with none in use it has no such line", async () => {
		for (const env of [CONTROLLER_ENV, SERVER_FLIGHT_ENV]) {
			const rig = await boot(env);
			const ctrl = await asClient(rig, controllerOf(rig));
			expect((await rig.run("ticket", { op: "list" })).text).toBe("No tickets.");
			const first = await fileTicket(rig, { title: "first" });
			const second = await fileTicket(rig, { title: "second" });
			expect((await rig.run("ticket", { op: "list" })).text.split("\n").at(-1)).toBe(`#${second} [new] second`);
			const sp2 = await foreignTower(rig, "sp2", BRAVO.main);
			const abroad = await fileTicket(rig, { place: BRAVO.main, label: "o", by: `${sp2}/z@t1` });
			await ctrl.tickets.updateMetadata(first, { labels: ["bug"] });
			await ctrl.tickets.updateMetadata(second, { labels: ["idea"] });
			await ctrl.tickets.updateMetadata(abroad, { labels: ["other"] });
			await ctrl.tickets.updateLabelColour("bug", "red");
			await ctrl.tickets.updateLabelColour("idea", "green");
			await ctrl.tickets.updateLabelColour("other", "blue");
			await ctrl.tickets.postUpdate(second, { state: "closed", closed_as: "dropped", text: "" });
			const inUse = "Labels in use: bug (red, 1 open)";
			expect((await rig.run("ticket", { op: "list" })).text.split("\n").at(-1)).toBe(inUse);
			expect((await rig.run("ticket", { op: "list", state: "closed" })).text.split("\n").slice(-2)).toEqual([expect.stringContaining(`#${second} [closed] second · labels idea`), inUse]);
			expect(await rig.run("ticket", { op: "list", state: "done" })).toEqual({ text: [LISTING, "No tickets.", inUse].join("\n") });
		}
	});

	test("list shows at most 20 labels in use: the 20 on the most open tickets, ties by name, in the order of their names, then how many more", async () => {
		for (const env of [CONTROLLER_ENV, SERVER_FLIGHT_ENV]) {
			const rig = await boot(env);
			const ctrl = await asClient(rig, controllerOf(rig));
			const names = Array.from({ length: 25 }, (_, n) => `l${String(n).padStart(2, "0")}`);
			// The last five labels are on a second ticket too: they are among the 20, and the first fifteen of the others with them.
			for (const name of [...names, ...names.slice(20)]) {
				const id = await fileTicket(rig);
				await ctrl.tickets.updateMetadata(id, { labels: [name] });
			}
			for (const name of names) await ctrl.tickets.updateLabelColour(name, "red");
			const shown = [...names.slice(0, 15), ...names.slice(20)];
			expect((await rig.run("ticket", { op: "list" })).text.split("\n").at(-1)).toBe(`Labels in use: ${shown.map(name => `${name} (red, ${names.indexOf(name) >= 20 ? 2 : 1} open)`).join(", ")} +5 more`);
		}
	});

	test("read shows every label on a line below the marking line, after the parent and before what the ticket waits for, and a ticket with none shows no labels line", async () => {
		for (const env of [CONTROLLER_ENV, SERVER_FLIGHT_ENV]) {
			const rig = await boot(env);
			const ctrl = await asClient(rig, controllerOf(rig));
			const parent = await fileTicket(rig, { title: "parent" });
			const waited = await fileTicket(rig, { title: "waited" });
			const tagged = await fileTicket(rig, { title: "tagged", parent });
			await ctrl.tickets.updateMetadata(tagged, { waits_for: [waited], labels: ["e", "d", "c", "b", "a"] });
			expect((await rig.run("ticket", { op: "read", ticket: tagged })).text.split("\n").slice(1, 6)).toEqual([AGENT_TEXT_MARK, "Title: tagged", `under #${parent}: parent`, "labels a, b, c, d, e", `waits for #${waited} [new]`]);
			expect((await rig.run("ticket", { op: "read", ticket: waited })).text).not.toContain("labels");
		}
	});

	test("read shows multiple pull requests and branches in last-seen order without duplicates while list shows the latest of each kind", async () => {
		const rig = await boot(CONTROLLER_ENV);
		const ctrl = await asClient(rig, controllerOf(rig));
		const pilotA = await asClient(rig, sessionOf(rig, "a", "t7"));
		const id = await claimTicket(rig, sessionOf(rig, "a", "t7"));
		const pull1 = "https://github.com/example/repo/pull/1";
		const pull2 = "https://github.com/example/repo/pull/2";

		await pilotA.tickets.postUpdate(id, { state: "claimed", text: "first branch", branch: "feat/a" });
		await pilotA.tickets.postUpdate(id, { state: "claimed", text: "second branch", branch: "feat/b" });
		await pilotA.tickets.postUpdate(id, { state: "done", text: "first pr", branch: "feat/a", pull: pull1 });
		await ctrl.tickets.postUpdate(id, { state: "ready", text: "reopen" });
		await pilotA.tickets.postUpdate(id, { state: "claimed", text: "second pass", branch: "feat/a" });
		await pilotA.tickets.postUpdate(id, { state: "done", text: "second pr", pull: pull2 });

		const readLines = (await rig.run("ticket", { op: "read", ticket: id })).text.split("\n");
		const linkLines = readLines.filter(line => line.startsWith("Branch: ") || line.startsWith("Pull request: "));
		expect(linkLines).toEqual([
			"Branch: feat/b",
			"Branch: feat/a",
			`Pull request: ${pull1}`,
			`Pull request: ${pull2}`,
		]);
		const listText = (await rig.run("ticket", { op: "list" })).text;
		expect(listText).toContain(`branch feat/a · ${pull2}`);
		expect(listText).not.toContain(pull1);
	});
});
