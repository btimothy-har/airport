/**
 * The ticket tool's operations, a flight's and the controller's.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Repo } from "../../../core/store/store.ts";
import { git, gitSandbox, flight } from "../../../testing/world.ts";
import { TICKET_FILE } from "../../../core/store/tickets/schema.ts";
import { NOW, CONTROLLER_NAME, SESSION_NAME, PULL, LISTING, LABEL_ERROR, ALPHA, BRAVO, TOWER, CONTROLLER_ENV, FLIGHT_ENV, HOME_CHILD, type Ctx, boot, refused, filed, claimed, makeRepo, plainTower, closeRigs } from "../../../testing/extension-rig.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("ticket: a flight's operations", () => {
	test("a flight files a new ticket in its own repository, by its name, whatever repo it names, and is told the controller decides", async () => {
		const flight = await boot({ ...FLIGHT_ENV, AIRPORT_REPO_LABEL: "rr" });
		expect(await flight.run("ticket", { op: "file", title: "  Add a flag  ", text: "Why.\nHow.", repo: BRAVO.main })).toEqual({ text: "filed #1: the controller decides when it is ready" });
		expect(await flight.run("ticket", { op: "file", title: "Second", text: "b" })).toEqual({ text: "filed #2: the controller decides when it is ready" });
		expect(flight.tickets.get(1)).toMatchObject({ repo: ALPHA.key, repoLabel: "rr", title: "Add a flag", body: "Why.\nHow.", state: "new", filedBy: SESSION_NAME, holder: null, rank: null });
		expect(flight.tickets.get(1).log.map(entry => [entry.kind, entry.author])).toEqual([["filed", SESSION_NAME]]);
		expect(flight.gitCalls()).toEqual([]);
		expect(await flight.run("ticket", { op: "file", title: "", text: "b" })).toEqual(refused("file needs title, text"));
		expect(await flight.run("ticket", { op: "file", title: "a\nb", text: "b" })).toEqual(refused("a ticket needs a title of one line, 1 to 120 characters"));
		expect(flight.tickets.list([ALPHA.key, BRAVO.key])).toHaveLength(2);
	});

	test("a flight files a follow-up under a ticket, or beside it when that ticket is under a parent, and is told where it went; a parent of another repository or a closed one is refused", async () => {
		const flight = await boot(FLIGHT_ENV);
		const store = flight.tickets;
		const top = filed(store);
		const abroad = filed(store, { repo: BRAVO.key, repoLabel: "o" });
		const closed = filed(store);
		store.closeTicket(closed, CONTROLLER_NAME, "dropped", NOW);
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", parent: top })).toEqual({ text: `filed #4 under #${top}: the controller decides when it is ready` });
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", parent: 4 })).toEqual({ text: `filed #5 under #${top}: the controller decides when it is ready` });
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", parent: abroad })).toEqual(refused(`ticket #${abroad} is in another place`));
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", parent: closed })).toEqual(refused(`ticket #${closed} is closed`));
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", parent: 99 })).toEqual(refused("no ticket #99"));
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b" })).toEqual({ text: "filed #6: the controller decides when it is ready" });
		expect([4, 5, 6].map(id => store.get(id).parent)).toEqual([top, top, undefined]);
		expect(store.list([ALPHA.key, BRAVO.key])).toHaveLength(6);
	});

	test("a flight files a ticket that waits for others, in any place, and is told which; one that is not a ticket is refused", async () => {
		const flight = await boot(FLIGHT_ENV);
		const store = flight.tickets;
		const top = filed(store);
		const abroad = filed(store, { repo: BRAVO.key, repoLabel: "o" });
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", after: [abroad, top] })).toEqual({ text: `filed #3, waiting for #${top}, #${abroad}: the controller decides when it is ready` });
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", parent: top, after: [3] })).toEqual({ text: `filed #4 under #${top}, waiting for #3: the controller decides when it is ready` });
		expect(await flight.run("ticket", { op: "file", title: "a", text: "b", after: [99] })).toEqual(refused("no ticket #99"));
		expect(store.get(3).after.map(ref => ref.id)).toEqual([top, abroad]);
		expect(store.list([ALPHA.key, BRAVO.key])).toHaveLength(4);
	});

	test("a flight and the controller file a ticket with labels and are told how many; a label that may not be is refused and files nothing", async () => {
		for (const env of [FLIGHT_ENV, CONTROLLER_ENV]) {
			const said = env === CONTROLLER_ENV ? "" : ": the controller decides when it is ready";
			const rig = await boot(env);
			const store = rig.tickets;
			expect(await rig.run("ticket", { op: "file", title: "a", text: "b", labels: ["Idea", "bug", "idea"] })).toEqual({ text: `filed #1, with 2 labels${said}` });
			expect(await rig.run("ticket", { op: "file", title: "a", text: "b", labels: ["bug"] })).toEqual({ text: `filed #2, with 1 label${said}` });
			expect(await rig.run("ticket", { op: "file", title: "a", text: "b", parent: 1, after: [2], labels: ["bug"] })).toEqual({ text: `filed #3 under #1, waiting for #2, with 1 label${said}` });
			expect(await rig.run("ticket", { op: "file", title: "a", text: "b", labels: [] })).toEqual({ text: `filed #4${said}` });
			expect([1, 2, 4].map(id => store.get(id).labels.map(label => label.name))).toEqual([["bug", "idea"], ["bug"], []]);
			expect(await rig.run("ticket", { op: "file", title: "a", text: "b", labels: ["two words"] })).toEqual(refused(LABEL_ERROR));
			expect(await rig.run("ticket", { op: "file", title: "a", text: "b", labels: Array.from({ length: 9 }, (_, n) => `l${n}`) })).toEqual(refused("a ticket has at most 8 labels"));
			expect(store.list([ALPHA.key, BRAVO.key])).toHaveLength(4);
		}
	});

	test("a flight sets the labels of a ticket of its place and the controller of a ticket of any place, in any state; they clear them with none and are told how many; a label that may not be, a missing ticket and a missing field are refused", async () => {
		for (const env of [FLIGHT_ENV, CONTROLLER_ENV]) {
			const rig = await boot(env);
			const store = rig.tickets;
			const mine = filed(store);
			const abroad = filed(store, env === FLIGHT_ENV ? {} : { repo: BRAVO.key, repoLabel: "o", by: "sp2/z@t1" });
			const shut = filed(store);
			store.closeTicket(shut, CONTROLLER_NAME, "dropped", NOW);
			expect(await rig.run("ticket", { op: "label", ticket: mine, labels: ["idea", "Bug"] })).toEqual({ text: `#${mine} has 2 labels now: \`ticket read\` shows them` });
			expect(await rig.run("ticket", { op: "label", ticket: abroad, labels: ["bug"] })).toEqual({ text: `#${abroad} has 1 label now: \`ticket read\` shows them` });
			expect(await rig.run("ticket", { op: "label", ticket: shut, labels: ["bug"] })).toEqual({ text: `#${shut} has 1 label now: \`ticket read\` shows them` });
			expect([mine, abroad, shut].map(id => store.get(id).labels.map(label => label.name))).toEqual([["bug", "idea"], ["bug"], ["bug"]]);
			// A label's colour is the same on every ticket that has it.
			expect(store.get(mine).labels[0]).toEqual(store.get(abroad).labels[0]);
			// The labels replace each other.
			expect(await rig.run("ticket", { op: "label", ticket: mine, labels: ["idea"] })).toEqual({ text: `#${mine} has 1 label now: \`ticket read\` shows them` });
			expect(store.get(mine).labels.map(label => label.name)).toEqual(["idea"]);
			expect(await rig.run("ticket", { op: "label", ticket: mine })).toEqual({ text: `#${mine} has no labels now` });
			expect(await rig.run("ticket", { op: "label", ticket: abroad, labels: [] })).toEqual({ text: `#${abroad} has no labels now` });
			expect([mine, abroad].map(id => store.get(id).labels)).toEqual([[], []]);
			// No log entry and no note: only the ticket's updated moves.
			expect(store.get(mine).log.map(entry => entry.kind)).toEqual(["filed"]);
			expect(store.get(mine).notes).toEqual([]);

			expect(await rig.run("ticket", { op: "label", labels: ["bug"] })).toEqual(refused("label needs ticket"));
			expect(await rig.run("ticket", { op: "label", ticket: 99, labels: ["bug"] })).toEqual(refused("no ticket #99"));
			expect(await rig.run("ticket", { op: "label", ticket: shut, labels: ["bug", "two words"] })).toEqual(refused(LABEL_ERROR));
			expect(await rig.run("ticket", { op: "label", ticket: shut, labels: Array.from({ length: 9 }, (_, n) => `l${n}`) })).toEqual(refused("a ticket has at most 8 labels"));
			expect(store.get(shut).labels.map(label => label.name)).toEqual(["bug"]);
		}
	});

	test("a flight is refused the labels of a ticket of another place, as claim is, and the ticket keeps its labels", async () => {
		const flight = await boot(FLIGHT_ENV);
		const store = flight.tickets;
		const abroad = filed(store, { repo: BRAVO.key, repoLabel: "o", by: "sp2/z@t1" });
		store.label(abroad, ["keep"], NOW);
		expect(await flight.run("ticket", { op: "label", ticket: abroad, labels: ["bug"] })).toEqual(refused(`ticket #${abroad} is in another place`));
		expect(await flight.run("ticket", { op: "label", ticket: abroad })).toEqual(refused(`ticket #${abroad} is in another place`));
		expect(store.get(abroad).labels.map(label => label.name)).toEqual(["keep"]);
	});

	test("label and file given the singular label for labels are refused and change nothing; with labels given too it is not read", async () => {
		const said = "`labels` is the list of a ticket's labels; `label` names the label `colour` recolours";
		for (const env of [FLIGHT_ENV, CONTROLLER_ENV]) {
			const rig = await boot(env);
			const store = rig.tickets;
			const id = filed(store);
			store.label(id, ["bug"], NOW);
			expect(await rig.run("ticket", { op: "label", ticket: id, label: "idea" })).toEqual(refused(said));
			expect(await rig.run("ticket", { op: "file", title: "a", text: "b", label: "idea" })).toEqual(refused(said));
			expect(store.list([ALPHA.key, BRAVO.key])).toHaveLength(1);
			expect(store.get(id)).toMatchObject({ labels: [{ name: "bug" }], updated: NOW });
			expect(store.labelsInUse([ALPHA.key, BRAVO.key]).map(found => found.name)).toEqual(["bug"]);
			expect(await rig.run("ticket", { op: "label", ticket: id, label: "idea", labels: [] })).toEqual({ text: `#${id} has no labels now` });
		}
	});

	test("a flight cannot recolour a label, whatever else it gives, and the label keeps its colour", async () => {
		const flight = await boot(FLIGHT_ENV);
		const store = flight.tickets;
		const id = filed(store);
		store.label(id, ["bug"], NOW);
		store.colour("bug", "red");
		expect(await flight.run("ticket", { op: "colour", label: "bug", colour: "blue" })).toEqual(refused("a flight cannot recolour a label"));
		expect(await flight.run("ticket", { op: "colour", ticket: id, label: "bug", colour: "blue" })).toEqual(refused("a flight cannot recolour a label"));
		expect(store.get(id).labels).toEqual([{ name: "bug", colour: "red" }]);
	});

	test("a flight claims a ready ticket of its repository for itself, and nothing else: not a new or closed one, nor one of another repository", async () => {
		const flight = await boot(FLIGHT_ENV);
		const store = flight.tickets;
		const [fresh, ready, closed, abroad, abroadReady] = [filed(store), filed(store), filed(store), filed(store, { repo: BRAVO.key, repoLabel: "o" }), filed(store, { repo: BRAVO.key, repoLabel: "o" })];
		store.ready(ALPHA.key, [ready], CONTROLLER_NAME, NOW);
		store.ready(BRAVO.key, [abroadReady], CONTROLLER_NAME, NOW);
		store.closeTicket(closed, CONTROLLER_NAME, "dropped", NOW);
		const abroadHeld = claimed(store, "sp1/b@t3", { repo: BRAVO.key, repoLabel: "o" });
		const namesake = filed(store, { repo: BRAVO.key, repoLabel: ALPHA.label });
		const renamed = filed(store, { repoLabel: "an old name" });
		store.ready(ALPHA.key, [renamed], CONTROLLER_NAME, NOW);

		expect(await flight.run("ticket", { op: "claim", ticket: fresh })).toEqual(refused(`ticket #${fresh} is new`));
		expect(await flight.run("ticket", { op: "claim", ticket: ready })).toEqual({ text: `claimed #${ready}` });
		expect(store.get(ready)).toMatchObject({ state: "claimed", holder: SESSION_NAME });
		expect(await flight.run("ticket", { op: "claim", ticket: closed })).toEqual(refused(`ticket #${closed} is closed`));
		for (const id of [abroad, abroadReady, abroadHeld, namesake]) expect(await flight.run("ticket", { op: "claim", ticket: id })).toEqual(refused(`ticket #${id} is in another place`));
		// The repository is told by its key: a ticket of another one with this one's label is not this one's, and one of this one under an old label is.
		expect(await flight.run("ticket", { op: "claim", ticket: renamed })).toEqual({ text: `claimed #${renamed}` });
		expect(await flight.run("ticket", { op: "claim", ticket: 99 })).toEqual(refused("no ticket #99"));
		expect([fresh, abroad, abroadReady, abroadHeld].map(id => store.get(id).state)).toEqual(["new", "new", "ready", "claimed"]);
		expect(store.get(abroadHeld).holder).toBe("sp1/b@t3");
	});

	test("a flight that claims a ticket it holds is told so and nothing is written", async () => {
		const flight = await boot(FLIGHT_ENV);
		const store = flight.tickets;
		const id = claimed(store);
		const before = store.get(id);
		expect(await flight.run("ticket", { op: "claim", ticket: id })).toEqual({ text: `claimed #${id}` });
		expect(store.get(id)).toEqual(before);
	});

	test("a flight takes a ticket it reported done, one another session of its flight holds or reported done, or one of a flight of its workspace that its tower no longer lists, and keeps its branch and pull request", async () => {
		const pilot = await boot(FLIGHT_ENV);
		const store = pilot.tickets;
		pilot.tower({ flights: [flight("a", { terminal: "t7" }), flight("b", { terminal: "t3" })] });
		const reported = (holder: string): number => {
			const id = claimed(store, holder);
			store.done([id], holder, "finished", { pull: PULL, branch: "feature/x" }, NOW);
			return id;
		};
		const [own, earlier, earlierHeld, ended, endedHeld] = [reported(SESSION_NAME), reported("sp1/a@t9"), claimed(store, "sp1/a@t8"), reported("sp1/c@t5"), claimed(store, "sp1/d@t2")];
		for (const id of [own, earlier, earlierHeld, ended, endedHeld]) {
			expect(await pilot.run("ticket", { op: "claim", ticket: id })).toEqual({ text: `claimed #${id}` });
			expect(store.get(id)).toMatchObject({ state: "claimed", holder: SESSION_NAME });
		}
		expect([own, earlier, ended].map(id => store.get(id))).toMatchObject(Array.from({ length: 3 }, () => ({ branch: "feature/x", pull: PULL })));
	});

	test("a flight is refused a ticket that another flight its tower lists, or any session of another workspace, holds or reported done, and the ticket stays as it was", async () => {
		const pilot = await boot(FLIGHT_ENV);
		const store = pilot.tickets;
		const reported = (holder: string): number => {
			const id = claimed(store, holder);
			store.done([id], holder, "finished", {}, NOW);
			return id;
		};
		const [held, done, abroadHeld, abroadDone] = [claimed(store, "sp1/b@t3"), reported("sp1/b@t3"), claimed(store, "sp2/a@t7"), reported("sp2/c@t1")];
		// Another session's ticket is judged against the tower's flights, and a flight has no tower until the controller makes one.
		expect(await pilot.run("ticket", { op: "claim", ticket: held })).toEqual(refused("this workspace has no tower yet"));
		pilot.tower({ flights: [flight("a", { terminal: "t7" }), flight("b", { terminal: "t3" })] });
		expect(await pilot.run("ticket", { op: "claim", ticket: held })).toEqual(refused(`ticket #${held} is held by sp1/b@t3`));
		expect(await pilot.run("ticket", { op: "claim", ticket: done })).toEqual(refused(`ticket #${done} was reported done by sp1/b@t3`));
		expect(await pilot.run("ticket", { op: "claim", ticket: abroadHeld })).toEqual(refused(`ticket #${abroadHeld} is held by sp2/a@t7`));
		expect(await pilot.run("ticket", { op: "claim", ticket: abroadDone })).toEqual(refused(`ticket #${abroadDone} was reported done by sp2/c@t1`));
		expect([held, done, abroadHeld, abroadDone].map(id => [store.get(id).state, store.get(id).holder])).toEqual([["claimed", "sp1/b@t3"], ["done", "sp1/b@t3"], ["claimed", "sp2/a@t7"], ["done", "sp2/c@t1"]]);
	});

	test("a flight is refused a ticket that an earlier session of a flight the tower still lists holds or reported done, and takes one of a flight the tower no longer lists", async () => {
		const pilot = await boot(FLIGHT_ENV);
		const store = pilot.tickets;
		pilot.tower({ flights: [flight("a", { terminal: "t7" }), flight("b", { terminal: "t3" })] });
		const [earlierHeld, earlierDone, closedHeld, closedDone] = [claimed(store, "sp1/b@t1"), claimed(store, "sp1/b@t1"), claimed(store, "sp1/c@t5"), claimed(store, "sp1/c@t5")];
		store.done([earlierDone], "sp1/b@t1", "finished", { pull: PULL }, NOW);
		store.done([closedDone], "sp1/c@t5", "finished", { pull: PULL }, NOW);
		// A restarted flight b is live: its earlier session's tickets are b's own, and the flight that has gone (c) has let go of its.
		expect(await pilot.run("ticket", { op: "claim", ticket: earlierHeld })).toEqual(refused(`ticket #${earlierHeld} is held by sp1/b@t1`));
		expect(await pilot.run("ticket", { op: "claim", ticket: earlierDone })).toEqual(refused(`ticket #${earlierDone} was reported done by sp1/b@t1`));
		expect([earlierHeld, earlierDone].map(id => [store.get(id).state, store.get(id).holder])).toEqual([["claimed", "sp1/b@t1"], ["done", "sp1/b@t1"]]);
		for (const id of [closedHeld, closedDone]) {
			expect(await pilot.run("ticket", { op: "claim", ticket: id })).toEqual({ text: `claimed #${id}` });
			expect(store.get(id)).toMatchObject({ state: "claimed", holder: SESSION_NAME });
		}
	});

	test("a flight takes a ticket of another workspace's session only when the ticket's newest log entry gives it to the flight's own session, and that hand-over is spent once something newer is logged", async () => {
		const pilot = await boot(FLIGHT_ENV);
		const store = pilot.tickets;
		pilot.tower({ flights: [flight("a", { terminal: "t7" }), flight("b", { terminal: "t3" })] });
		const reported = (holder: string): number => {
			const id = claimed(store, holder);
			store.done([id], holder, "finished", {}, NOW);
			return id;
		};
		const [held, done, meant, elsewhere, spent] = [claimed(store, "sp2/a@t7"), reported("sp2/c@t1"), claimed(store, "sp2/a@t7"), claimed(store, "sp2/a@t7"), claimed(store, "sp2/a@t7")];
		store.give(held, SESSION_NAME, false, "yours", NOW + 1, "sp2/a@t7");
		store.give(done, SESSION_NAME, true, "again", NOW + 1, "sp2/c@t1");
		store.give(meant, "sp1/b@t3", false, "", NOW + 1, "sp2/a@t7");
		// Given to this session, then the holder reported on it: the newest entry is the holder's.
		store.give(spent, SESSION_NAME, false, "", NOW + 1, "sp2/a@t7");
		store.done([spent], "sp2/a@t7", "finished", {}, NOW + 2);
		store.give(elsewhere, SESSION_NAME, false, "", NOW + 1, "sp2/a@t7");
		store.give(elsewhere, "sp1/b@t3", false, "", NOW + 2, "sp2/a@t7");

		expect(await pilot.run("ticket", { op: "claim", ticket: meant })).toEqual(refused(`ticket #${meant} is held by sp2/a@t7`));
		expect(await pilot.run("ticket", { op: "claim", ticket: elsewhere })).toEqual(refused(`ticket #${elsewhere} is held by sp2/a@t7`));
		expect(await pilot.run("ticket", { op: "claim", ticket: spent })).toEqual(refused(`ticket #${spent} was reported done by sp2/a@t7`));
		expect([meant, elsewhere, spent].map(id => [store.get(id).state, store.get(id).holder])).toEqual([["claimed", "sp2/a@t7"], ["claimed", "sp2/a@t7"], ["done", "sp2/a@t7"]]);
		for (const id of [held, done]) {
			expect(await pilot.run("ticket", { op: "claim", ticket: id })).toEqual({ text: `claimed #${id}` });
			expect(store.get(id)).toMatchObject({ state: "claimed", holder: SESSION_NAME });
			expect(store.get(id).log.at(-1)).toMatchObject({ kind: "claimed", author: SESSION_NAME });
		}
	});

	test("a flight's note and done carry the branch of the folder the call runs in, as git names it, and none when git gives none", async () => {
		const flight = await boot(FLIGHT_ENV);
		const work = makeRepo(flight.dir, "work");
		git(work.main, "checkout", "-q", "-b", "feature/x");
		const detached = makeRepo(flight.dir, "detached");
		git(detached.main, "checkout", "-q", "--detach");
		const plain = path.join(flight.dir, "plain");
		fs.mkdirSync(plain);
		const store = flight.tickets;
		const [noted, finished, other, detachedNote, outsideNote] = Array.from({ length: 5 }, () => claimed(store));
		const at = (folder: string): Ctx => flight.ctx({ cwd: folder });

		expect(await flight.run("ticket", { op: "note", ticket: noted, text: "started" }, at(work.main))).toEqual({ text: `noted on #${noted}` });
		expect(await flight.run("ticket", { op: "done", tickets: [other, finished, other], text: "finished", pull: PULL }, at(work.main))).toEqual({ text: `done: #${other}, #${finished}` });
		expect(await flight.run("ticket", { op: "note", ticket: detachedNote, text: "here" }, at(detached.main))).toEqual({ text: `noted on #${detachedNote}` });
		expect(await flight.run("ticket", { op: "note", ticket: outsideNote, text: "here" }, at(plain))).toEqual({ text: `noted on #${outsideNote}` });

		const branches = [noted, finished, other, detachedNote, outsideNote].map(id => store.get(id).branch);
		expect(branches).toEqual(["feature/x", "feature/x", "feature/x", null, null]);
		expect([noted, detachedNote].map(id => store.get(id).notes.at(-1)).map(note => [note?.type, note?.author, note?.body])).toEqual([
			["note", SESSION_NAME, "started"],
			["note", SESSION_NAME, "here"],
		]);
		expect([finished, other].map(id => store.get(id))).toMatchObject([{ state: "done", pull: PULL }, { state: "done", pull: PULL }]);
		const head = ["symbolic-ref", "--short", "-q", "HEAD"];
		expect(flight.gitCalls()).toEqual([work.main, work.main, detached.main, plain].map(folder => ["-C", folder, ...head]));
	});

	test("a branch the pilot names is the ticket's branch, by a note at any time, by done and by release, over the folder's; an empty or many-line one is refused", async () => {
		const flight = await boot(FLIGHT_ENV);
		const work = makeRepo(flight.dir, "work");
		git(work.main, "checkout", "-q", "-b", "feature/folder");
		const store = flight.tickets;
		const [first, later, finished, letGo] = Array.from({ length: 4 }, () => claimed(store));
		const at: Ctx = flight.ctx({ cwd: work.main });

		expect(await flight.run("ticket", { op: "note", ticket: first, text: "started", branch: "feature/second" }, at)).toEqual({ text: `noted on #${first}` });
		expect(await flight.run("ticket", { op: "note", ticket: later, text: "started" }, at)).toEqual({ text: `noted on #${later}` });
		expect(await flight.run("ticket", { op: "note", ticket: later, text: "moved", branch: "feature/moved" }, at)).toEqual({ text: `noted on #${later}` });
		// An ordinary later note leaves a recorded branch as it is.
		expect(await flight.run("ticket", { op: "note", ticket: later, text: "more" }, at)).toEqual({ text: `noted on #${later}` });
		expect(await flight.run("ticket", { op: "done", tickets: [finished], text: "finished", branch: "feature/done" }, at)).toEqual({ text: `done: #${finished}` });
		store.note(letGo, SESSION_NAME, "started", NOW, "feature/folder");
		expect(await flight.run("ticket", { op: "release", ticket: letGo, text: "stopped", branch: "feature/second" }, at)).toEqual({ text: `released #${letGo}: it is back in the queue` });

		expect([first, later, finished, letGo].map(id => store.get(id).branch)).toEqual(["feature/second", "feature/moved", "feature/done", "feature/second"]);
		expect(store.get(letGo).log.at(-1)).toMatchObject({ kind: "let go", text: "stopped; branch feature/second" });
		for (const branch of ["", "  ", "two\nlines", "x".repeat(201)]) expect(await flight.run("ticket", { op: "note", ticket: first, text: "x", branch }, at)).toEqual(refused("branch must be one line of 1 to 200 characters"));
		// What is stored is the trimmed name, up to 200 characters.
		expect(await flight.run("ticket", { op: "note", ticket: first, text: "padded", branch: ` ${"y".repeat(200)} ` }, at)).toEqual({ text: `noted on #${first}` });
		expect(store.get(first).branch).toBe("y".repeat(200));
	});

	test("a flight lets go of a ticket it claimed or reported done: it is back in the queue with its place and the ticket's own branch or else the folder's, and it can be claimed again", async () => {
		const flight = await boot(FLIGHT_ENV);
		const work = makeRepo(flight.dir, "work");
		git(work.main, "checkout", "-q", "-b", "feature/x");
		const plain = path.join(flight.dir, "plain");
		fs.mkdirSync(plain);
		const store = flight.tickets;
		const [bare, named, reported, outside] = Array.from({ length: 4 }, () => claimed(store));
		store.note(named, SESSION_NAME, "started", NOW, "feature/own");
		store.done([reported], SESSION_NAME, "finished", { pull: PULL, branch: "feature/done" }, NOW);
		const ranks = [bare, named, reported, outside].map(id => store.get(id).rank);
		const at = (folder: string): Ctx => flight.ctx({ cwd: folder });

		for (const id of [bare, named, reported]) expect(await flight.run("ticket", { op: "release", ticket: id, text: "stopped half way" }, at(work.main))).toEqual({ text: `released #${id}: it is back in the queue` });
		expect(await flight.run("ticket", { op: "release", ticket: outside, text: "stopped half way" }, at(plain))).toEqual({ text: `released #${outside}: it is back in the queue` });

		const all = [bare, named, reported, outside].map(id => store.get(id));
		expect(all).toMatchObject([{ branch: "feature/x" }, { branch: "feature/own" }, { branch: "feature/done", pull: PULL }, { branch: null }].map(facts => ({ ...facts, state: "ready", holder: null })));
		expect(all.map(ticket => ticket.rank)).toEqual(ranks);
		expect(all.map(ticket => ticket.log.at(-1))).toMatchObject([
			{ kind: "let go", author: SESSION_NAME, text: "stopped half way; branch feature/x" },
			{ kind: "let go", author: SESSION_NAME, text: "stopped half way; branch feature/own" },
			{ kind: "let go", author: SESSION_NAME, text: "stopped half way; branch feature/done" },
			{ kind: "let go", author: SESSION_NAME, text: "stopped half way" },
		]);
		// Once back in the queue it is the flight's to claim again, as a first claim.
		expect(await flight.run("ticket", { op: "claim", ticket: bare })).toEqual({ text: `claimed #${bare}` });
	});

	test("a flight lets go of a ticket an earlier session of its own flight holds, claimed or done, as itself, and not one an earlier session of another flight holds", async () => {
		const flight = await boot(FLIGHT_ENV);
		const store = flight.tickets;
		const [held, reported, other] = [claimed(store, "sp1/a@t2"), claimed(store, "sp1/a@t3"), claimed(store, "sp1/b@t1")];
		store.done([reported], "sp1/a@t3", "finished", { pull: PULL }, NOW);
		expect(await flight.run("ticket", { op: "release", ticket: other, text: "x" })).toEqual(refused(`ticket #${other} is held by sp1/b@t1`));
		for (const id of [held, reported]) expect(await flight.run("ticket", { op: "release", ticket: id, text: "the old session ended" })).toEqual({ text: `released #${id}: it is back in the queue` });
		expect([held, reported].map(id => store.get(id))).toMatchObject([{ state: "ready", holder: null }, { state: "ready", holder: null, pull: PULL }]);
		expect([held, reported].map(id => store.get(id).log.at(-1))).toMatchObject(Array.from({ length: 2 }, () => ({ kind: "let go", author: SESSION_NAME, text: "the old session ended" })));
		expect(store.get(other)).toMatchObject({ state: "claimed", holder: "sp1/b@t1" });
	});

	test("a flight is refused a release of a ticket it does not hold, one that is new, ready or closed, or with no reason or one of over 8000 characters, and the ticket stays as it was", async () => {
		const flight = await boot(FLIGHT_ENV);
		const store = flight.tickets;
		const [mine, elsewhere, abroad, fresh, ready, closed] = [claimed(store), claimed(store, "sp1/b@t3"), claimed(store, "sp2/a@t7"), filed(store), filed(store), filed(store)];
		store.ready(ALPHA.key, [ready], CONTROLLER_NAME, NOW);
		store.closeTicket(closed, CONTROLLER_NAME, "dropped", NOW);
		const before = [mine, elsewhere, abroad, fresh, ready, closed].map(id => store.get(id));

		expect(await flight.run("ticket", { op: "release", ticket: elsewhere, text: "x" })).toEqual(refused(`ticket #${elsewhere} is held by sp1/b@t3`));
		expect(await flight.run("ticket", { op: "release", ticket: abroad, text: "x" })).toEqual(refused(`ticket #${abroad} is held by sp2/a@t7`));
		expect(await flight.run("ticket", { op: "release", ticket: fresh, text: "x" })).toEqual(refused(`ticket #${fresh} is new`));
		expect(await flight.run("ticket", { op: "release", ticket: ready, text: "x" })).toEqual(refused(`ticket #${ready} is ready`));
		expect(await flight.run("ticket", { op: "release", ticket: closed, text: "x" })).toEqual(refused(`ticket #${closed} is closed`));
		expect(await flight.run("ticket", { op: "release", ticket: mine, text: " \n " })).toEqual(refused("a release needs a reason of 1 to 8000 characters"));
		expect(await flight.run("ticket", { op: "release", ticket: mine, text: "x".repeat(8001) })).toEqual(refused("a release needs a reason of 1 to 8000 characters"));
		expect(await flight.run("ticket", { op: "release", ticket: 99, text: "x" })).toEqual(refused("no ticket #99"));
		expect([mine, elsewhere, abroad, fresh, ready, closed].map(id => store.get(id))).toEqual(before);
		expect(await flight.run("ticket", { op: "release", ticket: mine, text: "x".repeat(8000) })).toEqual({ text: `released #${mine}: it is back in the queue` });
	});

	test("a flight's done passes the pull request to the store as given", async () => {
		const flight = await boot(FLIGHT_ENV);
		const [first, second] = [claimed(flight.tickets), claimed(flight.tickets)];
		flight.tickets.done([first], SESSION_NAME, "x", { pull: "  u  " }, NOW);
		await flight.run("ticket", { op: "done", tickets: [second], text: "x", pull: "  u  " });
		expect(flight.tickets.get(second).pull).toBe(flight.tickets.get(first).pull);
	});

	test("a flight's done takes a lone ticket as a list of one, and tickets win when both are given", async () => {
		const flight = await boot(FLIGHT_ENV);
		const [first, second, third] = [claimed(flight.tickets), claimed(flight.tickets), claimed(flight.tickets)];
		expect(await flight.run("ticket", { op: "done", ticket: first, text: "x" })).toEqual({ text: `done: #${first}` });
		expect(await flight.run("ticket", { op: "done", ticket: third, tickets: [second], text: "x" })).toEqual({ text: `done: #${second}` });
		expect([first, second, third].map(id => flight.tickets.get(id).state)).toEqual(["done", "done", "claimed"]);
	});

	test("a flight notes on a ticket an earlier session of its own flight holds, claimed or reported done, with no claim, and not on one an earlier session of another flight holds", async () => {
		const flight = await boot(FLIGHT_ENV);
		const store = flight.tickets;
		const [done, held, other] = [claimed(store, "sp1/a@t3"), claimed(store, "sp1/a@t4"), claimed(store, "sp1/b@t3")];
		store.done([done], "sp1/a@t3", "x", {}, NOW);
		expect(await flight.run("ticket", { op: "note", ticket: done, text: "going" })).toEqual({ text: `noted on #${done}` });
		expect(await flight.run("ticket", { op: "note", ticket: held, text: "going" })).toEqual({ text: `noted on #${held}` });
		expect(await flight.run("ticket", { op: "note", ticket: other, text: "going" })).toEqual(refused(`ticket #${other} is held by sp1/b@t3`));
		expect([done, held].map(id => [store.get(id).state, store.get(id).holder, store.get(id).notes.filter(note => note.author === SESSION_NAME).map(note => note.body)])).toEqual([["done", "sp1/a@t3", ["going"]], ["claimed", "sp1/a@t4", ["going"]]]);
	});

	test("a flight's note and done are refused for a ticket a session of another flight holds, in another workspace too, and change nothing", async () => {
		const flight = await boot(FLIGHT_ENV);
		const store = flight.tickets;
		const mine = claimed(store);
		const [elsewhere, abroad, fresh] = [claimed(store, "sp1/b@t9"), claimed(store, "sp2/a@t7"), filed(store)];
		expect(await flight.run("ticket", { op: "note", ticket: elsewhere, text: "x" })).toEqual(refused(`ticket #${elsewhere} is held by sp1/b@t9`));
		expect(await flight.run("ticket", { op: "note", ticket: abroad, text: "x" })).toEqual(refused(`ticket #${abroad} is held by sp2/a@t7`));
		expect(await flight.run("ticket", { op: "note", ticket: fresh, text: "x" })).toEqual(refused(`ticket #${fresh} is new`));
		expect(await flight.run("ticket", { op: "done", tickets: [mine, elsewhere], text: "x" })).toEqual(refused(`ticket #${elsewhere} is held by sp1/b@t9`));
		expect(store.get(mine)).toMatchObject({ state: "claimed", branch: null, pull: null });
		expect([mine, elsewhere, abroad, fresh].map(id => [store.get(id).notes.length, store.get(id).log.map(entry => entry.kind)])).toEqual([[0, ["filed", "promoted", "claimed"]], [0, ["filed", "promoted", "claimed"]], [0, ["filed", "promoted", "claimed"]], [0, ["filed"]]]);
	});

	test("a flight cannot ready, under, after or close, whatever else it gives, and the tickets stay as they were", async () => {
		const flight = await boot(FLIGHT_ENV);
		const [id, other] = [filed(flight.tickets), filed(flight.tickets)];
		expect(await flight.run("ticket", { op: "ready", tickets: [id], ticket: id, text: "x" })).toEqual(refused("a flight cannot make tickets ready"));
		// A top ticket with nothing under it, put under another top ticket: a call the store would accept.
		expect(await flight.run("ticket", { op: "under", tickets: [id], ticket: id, parent: other })).toEqual(refused("a flight cannot put tickets under a parent"));
		expect(await flight.run("ticket", { op: "after", ticket: id, after: [other] })).toEqual(refused("a flight cannot set what a ticket waits for"));
		expect(await flight.run("ticket", { op: "close", ticket: id, as: "dropped", tickets: [id] })).toEqual(refused("a flight cannot close"));
		expect(flight.tickets.get(id)).toMatchObject({ state: "new", rank: null, closedAs: null });
		expect(flight.tickets.get(id)).not.toHaveProperty("parent");
		expect(flight.tickets.get(id).after).toEqual([]);
	});
});

describe("ticket: the controller's operations", () => {
	test("the controller files in its tower's repository, or under its folder when the tower has none, by its name, when it names none, and the answer says nothing of the controller's decision", async () => {
		const controller = await boot(CONTROLLER_ENV);
		controller.tower({ repo: { key: "/r/.git", label: "rr", main: "/r" } });
		expect(await controller.run("ticket", { op: "file", title: " Add it ", text: "Why." })).toEqual({ text: "filed #1" });
		expect(controller.tickets.get(1)).toMatchObject({ repo: ALPHA.key, repoLabel: "rr", title: "Add it", body: "Why.", state: "new", filedBy: CONTROLLER_NAME });
		expect(controller.tickets.get(1).log.map(entry => [entry.kind, entry.author])).toEqual([["filed", CONTROLLER_NAME]]);
		expect(controller.gitCalls()).toEqual([]);
		controller.tower({ repo: undefined });
		expect(await controller.run("ticket", { op: "file", title: "t", text: "b" })).toEqual({ text: "filed #2" });
		// A tower in a plain folder files under its folder, whatever repositories its flights work in.
		controller.tower({ repo: undefined, flights: [flight("x", { repo: BRAVO })] });
		expect(await controller.run("ticket", { op: "file", title: "t", text: "b" })).toEqual({ text: "filed #3" });
		for (const id of [2, 3]) expect(controller.tickets.get(id)).toMatchObject({ repo: `folder:${TOWER.folder}`, repoLabel: TOWER.label, filedBy: CONTROLLER_NAME });
		expect(controller.tickets.list([ALPHA.key])).toHaveLength(1);
	});

	test("the controller files under a parent and is told where the ticket went, puts tickets under a parent or takes them out with under, and closes a parent last", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const store = controller.tickets;
		const [one, two, three, four] = [filed(store), filed(store), filed(store), filed(store)];
		expect(await controller.run("ticket", { op: "file", title: "a", text: "b", parent: four })).toEqual({ text: "filed #5 under #4" });
		expect(await controller.run("ticket", { op: "file", title: "a", text: "b", parent: 5 })).toEqual({ text: "filed #6 under #4" });
		expect(await controller.run("ticket", { op: "file", title: "a", text: "b", parent: 99 })).toEqual(refused("no ticket #99"));
		expect(store.list([ALPHA.key])).toHaveLength(6);

		expect(await controller.run("ticket", { op: "under", tickets: [one, two], parent: three })).toEqual({ text: `#${one}, #${two} are under #${three}` });
		expect([one, two].map(id => store.get(id).parent)).toEqual([three, three]);
		expect(await controller.run("ticket", { op: "close", ticket: three, as: "merged" })).toEqual(refused(`ticket #${three} has open tickets under it: #${one}, #${two}`));
		expect(await controller.run("ticket", { op: "under", tickets: [one, two] })).toEqual({ text: `#${one}, #${two} have no parent now` });
		expect(await controller.run("ticket", { op: "under", ticket: one, parent: three })).toEqual({ text: `#${one} is under #${three}` });
		expect(await controller.run("ticket", { op: "under", ticket: one })).toEqual({ text: `#${one} has no parent now` });
		expect(store.get(one)).not.toHaveProperty("parent");

		expect(await controller.run("ticket", { op: "under", parent: three })).toEqual(refused("under needs ticket or tickets"));
		expect(await controller.run("ticket", { op: "under", tickets: [], parent: three })).toEqual(refused("under needs ticket or tickets"));
		expect(await controller.run("ticket", { op: "under", tickets: [three], parent: three })).toEqual(refused(`ticket #${three} cannot be under itself`));
		expect(await controller.run("ticket", { op: "under", tickets: [99], parent: three })).toEqual(refused("no ticket #99"));
		expect(await controller.run("ticket", { op: "under", tickets: [three], parent: 5 })).toEqual(refused(`ticket #5 is under #${four}: a ticket under a parent has none under itself`));
		expect(await controller.run("ticket", { op: "under", tickets: [two], parent: 99 })).toEqual(refused("no ticket #99"));
		expect([two, three].map(id => store.get(id).parent)).toEqual([undefined, undefined]);
	});

	test("the controller files a ticket that waits for others, sets what a ticket waits for with after and clears it, and is refused only what is not a ticket", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const store = controller.tickets;
		const [one, two, three] = [filed(store), filed(store), filed(store)];
		expect(await controller.run("ticket", { op: "file", title: "a", text: "b", after: [two, one, two] })).toEqual({ text: `filed #4, waiting for #${one}, #${two}` });
		expect(await controller.run("ticket", { op: "after", ticket: 4, after: [three] })).toEqual({ text: `#4 waits for #${three}` });
		expect(store.get(4).after.map(ref => ref.id)).toEqual([three]);
		expect(await controller.run("ticket", { op: "after", ticket: 4 })).toEqual({ text: "#4 waits for no ticket now" });
		expect(await controller.run("ticket", { op: "after", ticket: 4, after: [] })).toEqual({ text: "#4 waits for no ticket now" });
		expect(await controller.run("ticket", { op: "after", after: [one] })).toEqual(refused("after needs ticket"));
		expect(await controller.run("ticket", { op: "after", ticket: 4, after: [4] })).toEqual(refused("ticket #4 cannot wait for itself"));
		expect(await controller.run("ticket", { op: "after", ticket: 4, after: [99] })).toEqual(refused("no ticket #99"));
		expect(await controller.run("ticket", { op: "after", ticket: 99, after: [one] })).toEqual(refused("no ticket #99"));
		expect(store.get(4).after).toEqual([]);
		// Nothing is held back: a ticket that waits for an open one is put in the queue as any other.
		await controller.run("ticket", { op: "after", ticket: three, after: [one] });
		expect(await controller.run("ticket", { op: "ready", ticket: three })).toEqual({ text: `ready, in this order: #${three}` });
	});

	test("the controller recolours a label on every ticket that has it, and is refused a label no ticket had, a colour not on the list, a name a label may not be, and a missing field", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const store = controller.tickets;
		const [one, two] = [filed(store), filed(store)];
		store.label(one, ["bug", "idea"], NOW);
		store.label(two, ["bug"], NOW);
		store.colour("idea", "green");
		expect(await controller.run("ticket", { op: "colour", label: "Bug", colour: "blue" })).toEqual({ text: "the label is blue now" });
		expect(store.get(one).labels).toEqual([{ name: "bug", colour: "blue" }, { name: "idea", colour: "green" }]);
		expect(store.get(two).labels).toEqual([{ name: "bug", colour: "blue" }]);
		expect([one, two].map(id => store.get(id).updated)).toEqual([NOW, NOW]);
		expect(await controller.run("ticket", { op: "colour", label: "idea", colour: "magenta" })).toEqual({ text: "the label is magenta now" });
		expect(await controller.run("ticket", { op: "colour", label: "x", colour: "red" })).toEqual(refused("no label by that name"));
		expect(await controller.run("ticket", { op: "colour", label: "bug", colour: "purple" })).toEqual(refused("a label's colour is one of red, green, yellow, blue, magenta, cyan"));
		expect(await controller.run("ticket", { op: "colour", label: "two words", colour: "red" })).toEqual(refused(LABEL_ERROR));
		expect(await controller.run("ticket", { op: "colour", colour: "red" })).toEqual(refused("colour needs label, colour"));
		expect(await controller.run("ticket", { op: "colour", label: "bug" })).toEqual(refused("colour needs label, colour"));
		expect(store.get(one).labels).toEqual([{ name: "bug", colour: "blue" }, { name: "idea", colour: "magenta" }]);
		expect(store.get(two).labels).toEqual([{ name: "bug", colour: "blue" }]);
	});

	test("the controller's repo is a path from the tower's folder, and the repository is the one git finds there, from a subfolder or a linked worktree too, for list as for file, with or without a repository of the tower's own", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const folder = path.join(controller.dir, "plain");
		const elsewhere = path.join(controller.dir, "elsewhere");
		fs.mkdirSync(folder);
		fs.mkdirSync(elsewhere);
		const [fromFolder, abroad] = [makeRepo(folder, "proj"), makeRepo(path.join(controller.dir, "abroad"), "proj")];
		fs.mkdirSync(path.join(fromFolder.main, "sub"));
		const linked = path.join(controller.dir, "linked");
		git(abroad.main, "worktree", "add", "-q", "-b", "side", linked);

		const cases: [string, Repo][] = [
			["proj", fromFolder],
			["./proj/sub", fromFolder],
			["../abroad/proj", abroad],
			[abroad.main, abroad],
			[linked, abroad],
		];
		const owns: [string, Repo | undefined][] = [["none of its own", undefined], ["a repository of its own", ALPHA]];
		const filing: Record<string, unknown> = {};
		const expectedFiling: Record<string, unknown> = {};
		for (const [own, repository] of owns) {
			controller.tower({ folder, repo: repository });
			for (const [repo, target] of cases) {
				// The call's own folder is neither the tower's nor a repository's.
				const outcome = await controller.run("ticket", { op: "file", title: "t", text: "b", repo }, controller.ctx({ cwd: elsewhere }));
				const id = Number(outcome.text.match(/^filed #(\d+)$/)?.[1]);
				filing[`${repo}, ${own}`] = id ? [controller.tickets.get(id).repo, controller.tickets.get(id).repoLabel, controller.tickets.get(id).filedBy] : outcome;
				expectedFiling[`${repo}, ${own}`] = [target.key, target.label, CONTROLLER_NAME];
			}
		}
		expect(filing).toEqual(expectedFiling);
		expect(new Set(cases.map(([, target]) => target.key)).size).toBe(2);

		const listing: Record<string, unknown> = {};
		const expectedListing: Record<string, unknown> = {};
		for (const [own, repository] of owns) {
			controller.tower({ folder, repo: repository });
			for (const [repo, target] of cases) {
				listing[`${repo}, ${own}`] = await controller.run("ticket", { op: "list", repo }, controller.ctx({ cwd: elsewhere }));
				expectedListing[`${repo}, ${own}`] = { text: [LISTING, `${target.label}:`, ...controller.tickets.list([target.key]).map(ticket => `#${ticket.id} [${ticket.state}] ${ticket.title}`)].join("\n") };
			}
		}
		expect(listing).toEqual(expectedListing);
	});

	test("the controller's repo of ~ or ~/… is taken from the user's home folder and a name starting with ~ from the tower's folder, for list as for file, tried in a process of its own", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const folder = path.join(controller.dir, "plain");
		fs.mkdirSync(folder);
		git(controller.userHome, "init", "-q", "-b", "main");
		const home: Repo = { key: path.join(controller.userHome, ".git"), label: "user", main: controller.userHome };
		const [fromHome, fromFolder] = [makeRepo(controller.userHome, "proj"), makeRepo(folder, "proj")];
		fs.writeFileSync(path.join(controller.dir, "home-child.ts"), HOME_CHILD);

		const [fileRepos, listRepos] = [["~", "~/proj", "~/proj/", "proj", "~proj", "~/missing"], ["~", "~/proj", "proj", "~proj", "~/missing"]];
		const refusal = (repo: string): string => `${repo} names no folder, or a bare repository`;
		const group = (repo: Pick<Repo, "key" | "label">): string => [LISTING, `${repo.label}:`, ...controller.tickets.list([repo.key]).map(ticket => `#${ticket.id} [${ticket.state}] ${ticket.title}`)].join("\n");
		for (const repository of [undefined, ALPHA]) {
			controller.tower({ folder, repo: repository });
			const before = controller.tickets.list([home.key, fromHome.key, fromFolder.key]).length;
			// omp's process, and so this one, reads HOME once at its start: a process started with another HOME is the only way to move the home folder.
			const child = Bun.spawnSync([process.execPath, path.join(controller.dir, "home-child.ts"), controller.dir, path.join(controller.home, TICKET_FILE), ...fileRepos.map(repo => `file:${repo}`), ...listRepos.map(repo => `list:${repo}`)], { env: { ...process.env, HOME: controller.userHome } });
			expect(child.stderr.toString()).toBe("");
			const answers: string[] = JSON.parse(child.stdout.toString());
			expect(answers).toEqual([1, 2, 3, 4].map(n => `filed #${before + n}`).concat(refusal("~proj"), refusal("~/missing"), group(home), group(fromHome), group(fromFolder), refusal("~proj"), refusal("~/missing")));
			expect([1, 2, 3, 4].map(n => controller.tickets.get(before + n).repo)).toEqual([home, fromHome, fromHome, fromFolder].map(repo => repo.key));
		}

		// A home folder in no repository is a place of its own, labelled ~, and a folder of it one labelled by its name.
		const plainHome = path.join(controller.dir, "plain-home");
		fs.mkdirSync(path.join(plainHome, "sub"), { recursive: true });
		const [homePlace, subPlace] = [{ key: `folder:${plainHome}`, label: "~" }, { key: `folder:${path.join(plainHome, "sub")}`, label: "sub" }];
		for (const repository of [undefined, ALPHA]) {
			controller.tower({ folder, repo: repository });
			const child = Bun.spawnSync([process.execPath, path.join(controller.dir, "home-child.ts"), controller.dir, path.join(controller.home, TICKET_FILE), "file:~", "file:~/sub", "file:~/missing", "list:~", "list:~/sub", "list:~/missing"], { env: { ...process.env, HOME: plainHome } });
			expect(child.stderr.toString()).toBe("");
			const answers: string[] = JSON.parse(child.stdout.toString());
			const [homeFiled, subFiled] = answers.slice(0, 2).map(answer => Number(answer.match(/^filed #(\d+)$/)?.[1]));
			expect(answers.slice(2)).toEqual([refusal("~/missing"), group(homePlace), group(subPlace), refusal("~/missing")]);
			expect([homeFiled, subFiled].map(id => [controller.tickets.get(id).repo, controller.tickets.get(id).repoLabel])).toEqual([[homePlace.key, "~"], [subPlace.key, "sub"]]);
		}
	});

	test("a repo naming a folder in no repository is a place of its own, for file and for list, and a path that names no folder is refused, as given, and nothing is filed", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const folder = path.join(controller.dir, "plain");
		const proj = path.join(folder, "proj");
		fs.mkdirSync(proj, { recursive: true });
		fs.writeFileSync(path.join(folder, "note.txt"), "a file");
		controller.tower({ folder, repo: undefined });
		for (const repo of ["/nowhere/at/all", "~/missing", "~proj", "plain", "../missing", "note.txt"]) {
			expect(await controller.run("ticket", { op: "file", title: "t", text: "b", repo })).toEqual(refused(`${repo} names no folder, or a bare repository`));
			expect(await controller.run("ticket", { op: "list", repo })).toEqual(refused(`${repo} names no folder, or a bare repository`));
		}
		expect(controller.tickets.list([ALPHA.key, BRAVO.key, `folder:${folder}`, `folder:${proj}`])).toEqual([]);

		// A repo is the folder itself, labelled by its name, not the tower's place under the tower's label.
		expect(await controller.run("ticket", { op: "file", title: "in proj", text: "b", repo: "proj" })).toEqual({ text: "filed #1" });
		expect(await controller.run("ticket", { op: "file", title: "in plain", text: "b", repo: "." })).toEqual({ text: "filed #2" });
		expect([1, 2].map(id => [controller.tickets.get(id).repo, controller.tickets.get(id).repoLabel, controller.tickets.get(id).filedBy])).toEqual([[`folder:${proj}`, "proj", CONTROLLER_NAME], [`folder:${folder}`, "plain", CONTROLLER_NAME]]);
		expect(await controller.run("ticket", { op: "list", repo: "proj" })).toEqual({ text: [LISTING, "proj:", "#1 [new] in proj"].join("\n") });
		expect(await controller.run("ticket", { op: "list", repo: "." })).toEqual({ text: [LISTING, "plain:", "#2 [new] in plain"].join("\n") });
	});

	test("a repo git cannot read is refused with git's own first line, for file and for list, and nothing is filed: a linked worktree whose link is broken", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const proj = makeRepo(controller.dir, "proj");
		const linked = path.join(controller.dir, "proj-wt");
		git(proj.main, "worktree", "add", "-q", "-b", "side", linked);
		fs.rmSync(path.join(proj.main, ".git", "worktrees"), { recursive: true });
		for (const op of ["file", "list"] as const) {
			const outcome = await controller.run("ticket", { op, title: "t", text: "b", repo: linked });
			expect(outcome.isError).toBe(true);
			expect(outcome.text).toStartWith(`git cannot read ${linked}: fatal: not a git repository: `);
		}
		expect(controller.tickets.list([proj.key, `folder:${linked}`])).toEqual([]);
	});

	test("an empty repo counts as not given, for file and for list", async () => {
		const controller = await boot(CONTROLLER_ENV);
		filed(controller.tickets);
		const plain = await controller.run("ticket", { op: "list" });
		expect(await controller.run("ticket", { op: "list", repo: "" })).toEqual(plain);
		expect(await controller.run("ticket", { op: "file", title: "t", text: "b", repo: "" })).toEqual({ text: "filed #2" });
		expect(controller.tickets.get(2)).toMatchObject({ repo: ALPHA.key, filedBy: CONTROLLER_NAME });
		controller.tower({ repo: undefined });
		expect(await controller.run("ticket", { op: "file", title: "t", text: "b", repo: "" })).toEqual({ text: "filed #3" });
		expect(controller.tickets.get(3)).toMatchObject({ repo: `folder:${TOWER.folder}`, repoLabel: TOWER.label, filedBy: CONTROLLER_NAME });
		expect(await controller.run("ticket", { op: "list", repo: "" })).toEqual({ text: [LISTING, "alpha:", "#3 [new] t", "r:", "#1 [new] Fix the parser", "#2 [new] t"].join("\n") });
		expect(controller.gitCalls()).toEqual([]);
	});

	test("a repo given to read, note, ready or close is neither looked up nor refused", async () => {
		const repo = "/nowhere";
		const controller = await boot(CONTROLLER_ENV);
		const id = filed(controller.tickets);
		expect((await controller.run("ticket", { op: "read", ticket: id, repo })).text).toStartWith(`Ticket #${id}`);
		expect(await controller.run("ticket", { op: "note", ticket: id, text: "x", repo })).toEqual({ text: `noted on #${id}` });
		expect(await controller.run("ticket", { op: "ready", tickets: [id], repo })).toEqual({ text: `ready, in this order: #${id}` });
		expect(await controller.run("ticket", { op: "close", ticket: id, as: "dropped", repo })).toEqual({ text: `closed #${id} as dropped` });
		expect(controller.gitCalls()).toEqual([]);
		const flight = await boot(FLIGHT_ENV);
		const mine = claimed(flight.tickets);
		expect((await flight.run("ticket", { op: "read", ticket: mine, repo })).text).toStartWith(`Ticket #${mine}`);
		expect(flight.gitCalls()).toEqual([]);
	});

	test("the controller's list with repo shows that repository alone, one of its flights' or not, found as a filing finds it", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const abroad = makeRepo(path.join(controller.dir, "abroad"), "proj");
		controller.tower({ flights: [flight("x", { repo: BRAVO })] });
		const store = controller.tickets;
		filed(store, { title: "in the tower's own" });
		filed(store, { repo: BRAVO.key, repoLabel: "o", title: "in a flight's" });
		filed(store, { repo: abroad.key, repoLabel: "proj", title: "in neither" });
		filed(store, { repo: abroad.key, repoLabel: "proj", title: "in neither, too" });
		store.ready(abroad.key, [4], CONTROLLER_NAME, NOW);
		expect(await controller.run("ticket", { op: "list", repo: abroad.main })).toEqual({ text: [LISTING, "proj:", "#4 [ready] in neither, too · last: promoted", "#3 [new] in neither"].join("\n") });
		expect(await controller.run("ticket", { op: "list", repo: abroad.main, state: "new" })).toEqual({ text: [LISTING, "proj:", "#3 [new] in neither"].join("\n") });
		expect(await controller.run("ticket", { op: "list", repo: abroad.main, state: "claimed" })).toEqual({ text: "No tickets." });
		// The places the controller filed into follow the tower's and its flights'.
		expect(await controller.run("ticket", { op: "list" })).toEqual({ text: [LISTING, "r:", "#1 [new] in the tower's own", "o:", "#2 [new] in a flight's", "proj:", "#4 [ready] in neither, too · last: promoted", "#3 [new] in neither"].join("\n") });
	});

	test("the controller's list without repo shows each place it filed into after its tower's place and its flights' repositories, and not a place only others filed into", async () => {
		const controller = await boot(CONTROLLER_ENV);
		controller.tower({ flights: [flight("x", { repo: BRAVO })] });
		const store = controller.tickets;
		const abroad = makeRepo(path.join(controller.dir, "abroad"), "proj");
		filed(store, { repo: BRAVO.key, repoLabel: "o", title: "a flight's", by: SESSION_NAME });
		filed(store, { repo: "/z/.git", repoLabel: "z", title: "another workspace's flight's", by: "sp2/x@t1" });
		filed(store, { repo: abroad.key, repoLabel: "proj", title: "the controller's, in a repository" });
		filed(store, { repo: "folder:/f", repoLabel: "f", title: "the controller's, in a folder" });
		filed(store, { repo: "folder:/g", repoLabel: "g", title: "another controller's", by: "controller:sp2" });
		filed(store, { title: "the tower's own" });
		expect(await controller.run("ticket", { op: "list" })).toEqual({ text: [LISTING, "r:", "#6 [new] the tower's own", "o:", "#1 [new] a flight's", "proj:", "#3 [new] the controller's, in a repository", "f:", "#4 [new] the controller's, in a folder"].join("\n") });

		// The tower's own folder place is listed whoever filed into it, before the flights' repositories.
		controller.tower({ repo: undefined, flights: [flight("x", { repo: BRAVO })] });
		filed(store, { repo: `folder:${TOWER.folder}`, repoLabel: TOWER.label, title: "a session's, in the tower's folder", by: "sp2/x@t1" });
		expect(await controller.run("ticket", { op: "list" })).toEqual({ text: [LISTING, "alpha:", "#7 [new] a session's, in the tower's folder", "o:", "#1 [new] a flight's", "proj:", "#3 [new] the controller's, in a repository", "f:", "#4 [new] the controller's, in a folder", "r:", "#6 [new] the tower's own"].join("\n") });
	});

	test("in a tower without a repository the controller readies, notes on and closes tickets of its folder's place, files under one of them, and is refused a parent of another place", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const place = plainTower(controller);
		const store = controller.tickets;
		const [one, two, three] = [1, 2, 3].map(() => filed(store, { repo: place.key, repoLabel: place.label }));
		const other = filed(store);
		expect(await controller.run("ticket", { op: "ready", tickets: [three, one] })).toEqual({ text: `ready, in this order: #${three}, #${one}` });
		expect(store.list([place.key]).map(ticket => [ticket.id, ticket.state])).toEqual([[three, "ready"], [one, "ready"], [two, "new"]]);
		expect(await controller.run("ticket", { op: "note", ticket: two, text: "a thought" })).toEqual({ text: `noted on #${two}` });
		expect(store.get(two).notes.at(-1)).toMatchObject({ author: CONTROLLER_NAME, body: "a thought" });
		expect(store.get(two).notes.at(-1)?.type).toBe("note");

		expect(await controller.run("ticket", { op: "file", title: "under one", text: "b", parent: one })).toEqual({ text: `filed #${other + 1} under #${one}` });
		expect(store.get(other + 1)).toMatchObject({ repo: place.key, repoLabel: place.label, parent: one });
		expect(await controller.run("ticket", { op: "file", title: "under another place's", text: "b", parent: other })).toEqual(refused(`ticket #${other} is in another place`));
		expect(store.list([place.key, ALPHA.key])).toHaveLength(5);

		expect(await controller.run("ticket", { op: "close", ticket: two, as: "merged" })).toEqual({ text: `closed #${two} as merged` });
		expect(await controller.run("ticket", { op: "close", ticket: three, as: "dropped" })).toEqual({ text: `closed #${three} as dropped` });
		expect([two, three].map(id => [store.get(id).state, store.get(id).closedAs])).toEqual([["closed", "merged"], ["closed", "dropped"]]);
	});

	test("a tower whose folder becomes a repository keeps filing under and listing its folder's place, and a repo naming the folder names the repository", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const place = plainTower(controller);
		expect(await controller.run("ticket", { op: "file", title: "one", text: "b" })).toEqual({ text: "filed #1" });
		git(place.folder, "init", "-q", "-b", "main");
		git(place.folder, "commit", "-q", "--allow-empty", "-m", "start");
		expect(await controller.run("ticket", { op: "list" })).toEqual({ text: [LISTING, "alpha:", "#1 [new] one"].join("\n") });
		expect(await controller.run("ticket", { op: "file", title: "two", text: "b" })).toEqual({ text: "filed #2" });
		expect(controller.tickets.get(2)).toMatchObject({ repo: place.key, repoLabel: place.label });

		expect(await controller.run("ticket", { op: "file", title: "three", text: "b", repo: place.folder })).toEqual({ text: "filed #3" });
		expect(controller.tickets.get(3)).toMatchObject({ repo: path.join(place.folder, ".git"), repoLabel: "plain" });
		expect(await controller.run("ticket", { op: "list", repo: place.folder })).toEqual({ text: [LISTING, "plain:", "#3 [new] three"].join("\n") });
		expect(await controller.run("ticket", { op: "list" })).toEqual({ text: [LISTING, "alpha:", "#1 [new] one", "#2 [new] two", "plain:", "#3 [new] three"].join("\n") });
	});

	test("the controller readies tickets in the order given for the repository of the first, any repository, and is refused what the store refuses", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const store = controller.tickets;
		const [first, second, third] = [filed(store), filed(store), filed(store)];
		const [abroadOne, abroadTwo] = [filed(store, { repo: BRAVO.key, repoLabel: "o" }), filed(store, { repo: BRAVO.key, repoLabel: "o" })];
		const held = claimed(store);
		expect(await controller.run("ticket", { op: "ready", tickets: [third, first, third] })).toEqual({ text: `ready, in this order: #${third}, #${first}` });
		expect(store.list([ALPHA.key]).map(ticket => [ticket.id, ticket.state])).toEqual([[third, "ready"], [first, "ready"], [second, "new"], [held, "claimed"]]);
		expect(await controller.run("ticket", { op: "ready", tickets: [abroadTwo, abroadOne] })).toEqual({ text: `ready, in this order: #${abroadTwo}, #${abroadOne}` });
		expect(store.list([BRAVO.key]).map(ticket => ticket.id)).toEqual([abroadTwo, abroadOne]);
		expect(await controller.run("ticket", { op: "ready", tickets: [second, abroadOne] })).toEqual(refused(`ticket #${abroadOne} is in another place`));
		expect(await controller.run("ticket", { op: "ready", tickets: [abroadOne, second] })).toEqual(refused(`ticket #${second} is in another place`));
		expect(await controller.run("ticket", { op: "ready", tickets: [99, first] })).toEqual(refused("no ticket #99"));
		expect(await controller.run("ticket", { op: "ready", tickets: [second, held] })).toEqual(refused(`ticket #${held} is claimed`));
		expect(store.get(second).state).toBe("new");
	});

	test("the controller's ready takes a lone ticket as a list of one, and tickets win when both are given", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const store = controller.tickets;
		const [first, second, third] = [filed(store), filed(store), filed(store)];
		expect(await controller.run("ticket", { op: "ready", ticket: second })).toEqual({ text: `ready, in this order: #${second}` });
		expect(await controller.run("ticket", { op: "ready", ticket: third, tickets: [first] })).toEqual({ text: `ready, in this order: #${first}` });
		expect([first, second, third].map(id => store.get(id).state)).toEqual(["ready", "ready", "new"]);
	});

	test("the controller closes a ticket of any repository as merged or dropped, and writes a controller note of its own with no branch", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const store = controller.tickets;
		const [mine, abroad, held, finished] = [filed(store), filed(store, { repo: BRAVO.key, repoLabel: "o" }), claimed(store, "sp1/b@t3"), claimed(store)];
		store.note(held, "sp1/b@t3", "started", NOW, "feature/z");
		expect(await controller.run("ticket", { op: "note", ticket: held, text: "  hold on  " })).toEqual({ text: `noted on #${held}` });
		expect(await controller.run("ticket", { op: "note", ticket: mine, text: "a thought" })).toEqual({ text: `noted on #${mine}` });
		expect(store.get(held).notes.at(-1)).toMatchObject({ author: CONTROLLER_NAME, body: "hold on" });
		expect(store.get(held).notes.at(-1)?.type).toBe("note");
		expect(store.get(held)).toMatchObject({ state: "claimed", holder: "sp1/b@t3", branch: "feature/z" });
		expect(store.get(mine).branch).toBeNull();
		expect(controller.gitCalls()).toEqual([]);

		expect(await controller.run("ticket", { op: "close", ticket: abroad, as: "merged" })).toEqual({ text: `closed #${abroad} as merged` });
		expect(await controller.run("ticket", { op: "close", ticket: mine, as: "dropped" })).toEqual({ text: `closed #${mine} as dropped` });
		store.done([finished], SESSION_NAME, "done", { pull: PULL }, NOW);
		expect(await controller.run("ticket", { op: "close", ticket: finished, as: "merged" })).toEqual({ text: `closed #${finished} as merged` });
		expect([abroad, mine, finished].map(id => store.get(id)).map(ticket => [ticket.state, ticket.closedAs])).toEqual([["closed", "merged"], ["closed", "dropped"], ["closed", "merged"]]);
		expect(await controller.run("ticket", { op: "close", ticket: mine, as: "merged" })).toEqual(refused(`ticket #${mine} is closed`));
		expect(await controller.run("ticket", { op: "note", ticket: mine, text: "late" })).toEqual(refused(`ticket #${mine} is closed`));
		expect(await controller.run("ticket", { op: "note", ticket: 99, text: "x" })).toEqual(refused("no ticket #99"));
	});

	test("the controller closes a done ticket with no pull request as completed, read and list show it, and a ticket with an open ticket under it is refused for completed too", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const store = controller.tickets;
		const [explored, parent] = [claimed(store, SESSION_NAME, { title: "An exploration" }), filed(store, { title: "A parent" })];
		store.done([explored], SESSION_NAME, "the report", {}, NOW);
		const child = filed(store, { parent });
		expect(await controller.run("ticket", { op: "close", ticket: parent, as: "completed" })).toEqual(refused(`ticket #${parent} has open tickets under it: #${child}`));
		expect(await controller.run("ticket", { op: "close", ticket: explored, as: "completed" })).toEqual({ text: `closed #${explored} as completed` });
		expect(store.get(explored)).toMatchObject({ state: "closed", closedAs: "completed", pull: null });
		expect((await controller.run("ticket", { op: "read", ticket: explored })).text.split("\n")[0]).toBe(`Ticket #${explored} [closed] in ${ALPHA.label}, filed by ${CONTROLLER_NAME} · held by ${SESSION_NAME} · closed as completed`);
		expect((await controller.run("ticket", { op: "list", state: "closed" })).text).toContain(`#${explored} [closed] An exploration`);
		expect(await controller.run("ticket", { op: "close", ticket: explored, as: "completed" })).toEqual(refused(`ticket #${explored} is closed`));
		expect([parent, child].map(id => store.get(id).state)).toEqual(["new", "new"]);
	});

	test("a controller cannot claim, block, done or release, whatever else it gives, and the ticket stays as it was", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const id = filed(controller.tickets);
		expect(await controller.run("ticket", { op: "claim", ticket: id, tickets: [id], text: "x" })).toEqual(refused("a controller cannot claim"));
		expect(await controller.run("ticket", { op: "block", ticket: id, text: "x" })).toEqual(refused("a controller cannot block"));
		expect(await controller.run("ticket", { op: "done", tickets: [id], text: "x", pull: PULL })).toEqual(refused("a controller cannot report tickets done"));
		expect(await controller.run("ticket", { op: "release", ticket: id, text: "x" })).toEqual(refused("a controller cannot release"));
		expect(controller.tickets.get(id)).toMatchObject({ state: "new", holder: null, pull: null });
		expect(controller.tickets.get(id).log.map(entry => entry.kind)).toEqual(["filed"]);
		expect(controller.tickets.get(id).notes).toEqual([]);
	});

	test("a flight's block op is refused in local mode", async () => {
		const rig = await boot(FLIGHT_ENV);
		const id = claimed(rig.tickets);
		expect(await rig.run("ticket", { op: "block", ticket: id, text: "waiting on review" })).toEqual(refused("block is only available in server mode"));
		expect(await rig.run("ticket", { op: "block", ticket: id, text: "" })).toEqual(refused("block needs ticket, text"));
		expect(rig.tickets.get(id).state).toBe("claimed");
	});
});
