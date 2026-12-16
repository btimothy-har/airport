/**
 * How the ticket tool words what it reads: lists, tickets, parents, waits and labels.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { paths, type Repo, update as updateStore } from "../../../core/store/store.ts";
import { gitSandbox, flight } from "../../../testing/world.ts";
import { AGENT_TEXT_MARK } from "../../../core/store/tickets/types.ts";
import { NOW, CONTROLLER_NAME, SESSION_NAME, PULL, LISTING, ALPHA, BRAVO, TOWER, CONTROLLER_ENV, FLIGHT_ENV, type Outcome, boot, refused, filed, claimed, closeRigs } from "../../../testing/extension-rig.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("ticket: reading", () => {
	test("a flight lists the tickets of its repository alone in the store's order, each line with its holder, branch, pull request and last entry in that order", async () => {
		const flight = await boot(FLIGHT_ENV);
		const store = flight.tickets;
		const [one, two, three, four, five, six, seven] = ["one", "two", "three", "four", "five", "six", "seven"].map(title => filed(store, { title }));
		store.ready(ALPHA.key, [two, three, four, six], CONTROLLER_NAME, NOW);
		store.claim(two, SESSION_NAME, NOW);
		store.claim(three, SESSION_NAME, NOW);
		store.note(three, SESSION_NAME, "started", NOW + 1, "feature/x");
		store.claim(four, SESSION_NAME, NOW);
		store.done([four], SESSION_NAME, "finished", { pull: PULL, branch: "feature/y" }, NOW);
		store.note(five, CONTROLLER_NAME, "look at this", NOW + 1);
		store.claim(six, SESSION_NAME, NOW);
		store.release(six, SESSION_NAME, SESSION_NAME, "session ended", NOW);
		store.closeTicket(seven, CONTROLLER_NAME, "dropped", NOW);
		// Names that are not the session's own, though they begin like it or it begins like them.
		const others = ["sp1/a@t70", "sp1/ab@t7", "sp1/a@t9", "sp2/a@t7", "sp1/a", "SP1/A@T7"];
		others.forEach((holder, at) => claimed(store, holder, { title: `other ${at}` }));
		filed(store, { repo: BRAVO.key, repoLabel: BRAVO.label, title: "elsewhere" });
		const merged = claimed(store, SESSION_NAME, { title: "merged" });
		store.done([merged], SESSION_NAME, "finished", { pull: PULL, branch: "feature/z" }, NOW);
		store.closeTicket(merged, CONTROLLER_NAME, "merged", NOW);
		expect(one).toBe(1);

		const lines = [
			"#6 [ready] six · last: released",
			"#1 [new] one",
			"#2 [claimed] two · held by sp1/a@t7 (you) · last: claimed",
			"#3 [claimed] three · held by sp1/a@t7 (you) · branch feature/x · last: note",
			`#4 [done] four · held by sp1/a@t7 (you) · branch feature/y · ${PULL} · last: done`,
			"#5 [new] five · last: note",
			"#7 [closed] seven · last: closed",
			...others.map((holder, at) => `#${8 + at} [claimed] other ${at} · held by ${holder} · last: claimed`),
			`#${merged} [closed] merged · held by sp1/a@t7 (you) · branch feature/z · ${PULL} · last: closed`,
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
		const flight = await boot(FLIGHT_ENV);
		const listed = (id: string, terminal: string, title: string) => ({ id, title, charter: "c", repo: ALPHA, terminal, launched: NOW, copy: { path: "/s/wt", branch: "wt/20260101-000000", base: "refs/remotes/origin/main" } });
		flight.tower({ flights: [listed("a", "t7", "Mend the roof"), listed("c", "t9", "Paint the door")] });
		const mine = claimed(flight.tickets, SESSION_NAME, { title: "mine" });
		const peer = claimed(flight.tickets, "sp1/c@t9", { title: "peer" });
		const earlier = claimed(flight.tickets, "sp1/c@t8", { title: "earlier" });
		const unlisted = claimed(flight.tickets, "sp1/d@t3", { title: "unlisted" });
		const foreign = claimed(flight.tickets, "sp2/c@t9", { title: "foreign" });
		const lines = [
			`#${mine} [claimed] mine · held by a (you) · Mend the roof · last: claimed`,
			`#${peer} [claimed] peer · held by c · Paint the door · last: claimed`,
			`#${earlier} [claimed] earlier · held by sp1/c@t8 · last: claimed`,
			`#${unlisted} [claimed] unlisted · held by sp1/d@t3 · last: claimed`,
			`#${foreign} [claimed] foreign · held by sp2/c@t9 · last: claimed`,
		];
		expect(await flight.run("ticket", { op: "list" })).toEqual({ text: [LISTING, ...lines].join("\n") });
		// The first line, above the agents'-text mark, keeps the session name; the title is below the mark.
		const read = async (id: number): Promise<string[]> => (await flight.run("ticket", { op: "read", ticket: id })).text.split("\n");
		const [first, second, third] = await read(peer);
		expect([first, second, third]).toEqual([`Ticket #${peer} [claimed] in ${ALPHA.label}, filed by ${CONTROLLER_NAME} · held by sp1/c@t9`, AGENT_TEXT_MARK, "Held by: c · Paint the door"]);
		expect((await read(mine)).slice(0, 3)).toEqual([`Ticket #${mine} [claimed] in ${ALPHA.label}, filed by ${CONTROLLER_NAME} · held by sp1/a@t7 (you)`, AGENT_TEXT_MARK, "Held by: a (you) · Mend the roof"]);
		expect((await read(earlier))[2]).toBe("Title: earlier");
	});

	test("a list with nothing to show says so: no ticket at all, none in the repository, none in the state asked for", async () => {
		const flight = await boot(FLIGHT_ENV);
		expect(await flight.run("ticket", { op: "list" })).toEqual({ text: "No tickets." });
		filed(flight.tickets, { repo: BRAVO.key, repoLabel: BRAVO.label });
		expect(await flight.run("ticket", { op: "list" })).toEqual({ text: "No tickets." });
		filed(flight.tickets);
		expect(await flight.run("ticket", { op: "list", state: "claimed" })).toEqual({ text: "No tickets." });
		const controller = await boot(CONTROLLER_ENV);
		expect(await controller.run("ticket", { op: "list" })).toEqual({ text: "No tickets." });
		filed(controller.tickets);
		expect(await controller.run("ticket", { op: "list", state: "done" })).toEqual({ text: "No tickets." });
	});

	test("the controller's list without a state leaves out the closed tickets, and state closed shows them", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const [first, second] = [filed(controller.tickets, { title: "kept" }), filed(controller.tickets, { title: "shut" })];
		controller.tickets.closeTicket(second, CONTROLLER_NAME, "merged", NOW);
		expect(await controller.run("ticket", { op: "list" })).toEqual({ text: [LISTING, "r:", `#${first} [new] kept`].join("\n") });
		expect(await controller.run("ticket", { op: "list", state: "closed" })).toEqual({ text: [LISTING, "r:", `#${second} [closed] shut · last: closed`].join("\n") });
	});

	test("the controller lists its tower's repository and then each flight's, each once, repository by repository, each group under the label of its first ticket", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const delta: Repo = { key: "/d/.git", label: "d", main: "/d" };
		controller.tower({ flights: [flight("x", { repo: delta }), flight("w", { repo: ALPHA }), flight("y", { repo: BRAVO }), flight("z", { repo: delta })] });
		const store = controller.tickets;
		filed(store, { title: "alpha one" });
		filed(store, { repo: BRAVO.key, repoLabel: "bravo-1", title: "bravo one" });
		filed(store, { repo: BRAVO.key, repoLabel: "bravo-2", title: "bravo two" });
		filed(store, { repo: delta.key, repoLabel: "d", title: "delta one" });
		filed(store, { repo: "/e/.git", repoLabel: "e", title: "echo one", by: "sp2/x@t1" });
		store.ready(BRAVO.key, [3], CONTROLLER_NAME, NOW);
		claimed(store, SESSION_NAME, { title: "alpha two" });
		// Another workspace's tower in the same state folder is not this controller's: its flights' tickets are not shown.
		updateStore(paths(controller.home, "sp2"), () => ({ ...TOWER, space: "sp2", label: "beta", flights: [flight("q", { repo: { key: "/z/.git", label: "z", main: "/z" } })] }));
		filed(store, { repo: "/z/.git", repoLabel: "z", title: "zulu one", by: "sp2/q@t1" });

		const all = [LISTING, "r:", "#1 [new] alpha one", "#6 [claimed] alpha two · held by sp1/a@t7 · last: claimed", "d:", "#4 [new] delta one", "bravo-2:", "#3 [ready] bravo two · last: promoted", "#2 [new] bravo one"];
		expect(await controller.run("ticket", { op: "list" })).toEqual({ text: all.join("\n") });
		expect(await controller.run("ticket", { op: "list", state: "ready" })).toEqual({ text: [LISTING, "bravo-2:", "#3 [ready] bravo two · last: promoted"].join("\n") });
		expect(await controller.run("ticket", { op: "list", state: "new" })).toEqual({ text: [LISTING, "r:", "#1 [new] alpha one", "d:", "#4 [new] delta one", "bravo-1:", "#2 [new] bravo one"].join("\n") });
		expect(await controller.run("ticket", { op: "list", state: "closed" })).toEqual({ text: "No tickets." });

		// A tower in a plain folder has no repository's queue first: its flights' repositories come next, and the repositories the controller filed into last.
		controller.tower({ repo: undefined, flights: [flight("x", { repo: delta }), flight("y", { repo: BRAVO })] });
		expect(await controller.run("ticket", { op: "list" })).toEqual({ text: [LISTING, "d:", "#4 [new] delta one", "bravo-2:", "#3 [ready] bravo two · last: promoted", "#2 [new] bravo one", "r:", "#1 [new] alpha one", "#6 [claimed] alpha two · held by sp1/a@t7 · last: claimed"].join("\n") });
		// With no flight, it has the repositories the controller filed into, in the order of their first ticket.
		controller.tower({ repo: undefined, flights: [] });
		expect(await controller.run("ticket", { op: "list" })).toEqual({ text: [LISTING, "r:", "#1 [new] alpha one", "#6 [claimed] alpha two · held by sp1/a@t7 · last: claimed", "bravo-2:", "#3 [ready] bravo two · last: promoted", "#2 [new] bravo one", "d:", "#4 [new] delta one"].join("\n") });
	});

	test("read shows a ticket of any repository with its facts in order, the body, then its log in the order it was written with its notes among it by time: each log entry as one line, each note's body quoted line by line", async () => {
		const sessions = [[await boot(CONTROLLER_ENV), CONTROLLER_NAME], [await boot(FLIGHT_ENV), SESSION_NAME], [await boot({ ...FLIGHT_ENV, AIRPORT_FLIGHT: "b-2", HC_TERMINAL_ID: "t3" }), "sp1/b-2@t3"]] as const;
		for (const [rig, self] of sessions) {
			// A holder is marked as the session itself when it is, by its whole name: not by flight, terminal or a prefix of the name.
			const you = (holder: string): string => (holder === self ? " (you)" : "");
			const store = rig.tickets;
			const everything = filed(store, { repo: BRAVO.key, repoLabel: "o", by: "sp2/z@t1", body: "Line one  \n\n  indented\r\nLast" });
			store.ready(BRAVO.key, [everything], CONTROLLER_NAME, NOW);
			store.claim(everything, SESSION_NAME, NOW + 1);
			store.note(everything, SESSION_NAME, "step 1\n\nstep 2", NOW + 2, "feature/x");
			store.done([everything], SESSION_NAME, "all done", { pull: PULL }, NOW + 3);
			store.note(everything, CONTROLLER_NAME, "keep it", NOW + 4);
			store.closeTicket(everything, CONTROLLER_NAME, "merged", NOW + 5);
			const bare = filed(store);
			const dropped = filed(store);
			store.closeTicket(dropped, CONTROLLER_NAME, "dropped", NOW);
			const held = claimed(store);
			const pulled = claimed(store);
			store.done([pulled], SESSION_NAME, "x", { pull: PULL, branch: "feature/p" }, NOW);
			const [other, lookalike, longer] = ["sp1/b-2@t3", "sp1/a@t70", "sp1/ab@t7"].map(holder => claimed(store, holder));

			expect((await rig.run("ticket", { op: "read", ticket: everything })).text).toBe(
				[
					`Ticket #1 [closed] in o, filed by sp2/z@t1 · held by sp1/a@t7${you(SESSION_NAME)} · closed as merged`,
					AGENT_TEXT_MARK,
					"Title: Fix the parser",
					"Branch: feature/x",
					`Pull request: ${PULL}`,
					"| Line one  ",
					"| ",
					"|   indented",
					"| Last",
					"filed by sp2/z@t1",
					"promoted into the queue by controller:sp1",
					"claimed by sp1/a@t7",
					"note by sp1/a@t7:",
					"| step 1",
					"| ",
					"| step 2",
					"note by sp1/a@t7:",
					"| all done",
					"reported done by sp1/a@t7",
					"note by controller:sp1:",
					"| keep it",
					"closed as merged by controller:sp1",
				].join("\n"),
			);
			expect((await rig.run("ticket", { op: "read", ticket: bare })).text).toBe(["Ticket #2 [new] in r, filed by controller:sp1", AGENT_TEXT_MARK, "Title: Fix the parser", "| Make it accept tabs.", "filed by controller:sp1"].join("\n"));
			expect((await rig.run("ticket", { op: "read", ticket: dropped })).text).toStartWith("Ticket #3 [closed] in r, filed by controller:sp1 · closed as dropped\n");
			expect((await rig.run("ticket", { op: "read", ticket: held })).text).toStartWith(`Ticket #4 [claimed] in r, filed by controller:sp1 · held by sp1/a@t7${you(SESSION_NAME)}\n`);
			expect((await rig.run("ticket", { op: "read", ticket: pulled })).text).toStartWith(`Ticket #5 [done] in r, filed by controller:sp1 · held by sp1/a@t7${you(SESSION_NAME)}\n${AGENT_TEXT_MARK}\nTitle: Fix the parser\nBranch: feature/p\nPull request: ${PULL}\n| Make it accept tabs.\n`);
			expect((await rig.run("ticket", { op: "read", ticket: other })).text).toStartWith(`Ticket #${other} [claimed] in r, filed by controller:sp1 · held by sp1/b-2@t3${you("sp1/b-2@t3")}\n`);
			expect((await rig.run("ticket", { op: "read", ticket: lookalike })).text).toStartWith(`Ticket #${lookalike} [claimed] in r, filed by controller:sp1 · held by sp1/a@t70\n`);
			expect((await rig.run("ticket", { op: "read", ticket: longer })).text).toStartWith(`Ticket #${longer} [claimed] in r, filed by controller:sp1 · held by sp1/ab@t7\n`);
			// The controller gives a ticket to a session and sends a done one back, with its words; the pilot's claim comes after.
			const [back, given] = [claimed(store), filed(store)];
			store.done([back], SESSION_NAME, "x", {}, NOW);
			store.give(back, "sp1/a@t8", true, "  fix the tabs  ", NOW + 1, null);
			store.claim(back, "sp1/a@t8", NOW + 2, () => true);
			expect((await rig.run("ticket", { op: "read", ticket: back })).text).toEndWith("claimed by sp1/a@t7\nreported done by sp1/a@t7\nsent back to sp1/a@t8: fix the tabs\nclaimed by sp1/a@t8");
			store.ready(ALPHA.key, [given], CONTROLLER_NAME, NOW);
			store.give(given, "sp1/a@t8", false, "", NOW + 1, null);
			expect((await rig.run("ticket", { op: "read", ticket: given })).text).toEndWith("promoted into the queue by controller:sp1\ngiven to sp1/a@t8");
			expect(await rig.run("ticket", { op: "read", ticket: 99 })).toEqual(refused("no ticket #99"));
		}
	});

	test("read shows the log in the order it was written: a hand-over written later but stamped earlier is last", async () => {
		const rig = await boot(FLIGHT_ENV);
		const store = rig.tickets;
		const id = filed(store);
		store.ready(ALPHA.key, [id], CONTROLLER_NAME, NOW);
		store.give(id, "sp1/a@t8", false, "", NOW + 9, null);
		store.give(id, "sp1/b@t3", false, "", NOW + 1, null);
		expect((await rig.run("ticket", { op: "read", ticket: id })).text).toEndWith("promoted into the queue by controller:sp1\ngiven to sp1/a@t8\ngiven to sp1/b@t3");
	});

	test("read prints the first line of a log entry's text on its line and quotes any further line below it", async () => {
		const flight = await boot(FLIGHT_ENV);
		const store = flight.tickets;
		const id = claimed(store, "sp1/b@t3");
		store.release(id, "sp1/b@t3", CONTROLLER_NAME, "the flight could not be told: hc send failed\nsecond line\n\nlast", NOW + 1);
		const lines = (await flight.run("ticket", { op: "read", ticket: id })).text.split("\n");
		expect(lines.slice(-5)).toEqual(["claimed by sp1/b@t3", "released by controller:sp1: the flight could not be told: hc send failed", "| second line", "| ", "| last"]);
	});

	test("read quotes a ticket's text, a note and a log entry's further lines at every line break an agent can write, as one line each", async () => {
		const flight = await boot(FLIGHT_ENV);
		const store = flight.tickets;
		const id = filed(store, { body: "one\ntwo\r\nthree\rfour\vfive\u000csix\u0085seven\u2028eight\u2029nine" });
		store.ready(ALPHA.key, [id], CONTROLLER_NAME, NOW);
		store.claim(id, SESSION_NAME, NOW + 1);
		store.note(id, SESSION_NAME, "a\u2028b", NOW + 2);
		store.release(id, SESSION_NAME, CONTROLLER_NAME, "first\u2029second", NOW + 3);
		const lines = (await flight.run("ticket", { op: "read", ticket: id })).text.split("\n");
		expect(lines.slice(3, 12)).toEqual(["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"].map(word => `| ${word}`));
		expect(lines.slice(-6)).toEqual(["claimed by sp1/a@t7", "note by sp1/a@t7:", "| a", "| b", "released by controller:sp1: first", "| second"]);
	});

	test("a list shows a ticket below its parent, indented, in the listing's order among its siblings, and the parent says how many of all its tickets are closed, listed or not", async () => {
		for (const [env, heading] of [[CONTROLLER_ENV, ["r:"]], [FLIGHT_ENV, []]] as const) {
			const rig = await boot(env);
			const store = rig.tickets;
			const parent = filed(store, { title: "parent" });
			const [first, second, shut] = ["first", "second", "shut"].map(title => filed(store, { title, parent }));
			const alone = filed(store, { title: "alone" });
			store.closeTicket(shut, CONTROLLER_NAME, "dropped", NOW);
			const listing = (state?: string): Promise<Outcome> => rig.run("ticket", { op: "list", ...(state ? { state } : {}) });

			expect(await listing()).toEqual({ text: [LISTING, ...heading, `#${parent} [new] parent (1 of 3 under it closed)`, `  #${first} [new] first`, `  #${second} [new] second`, `#${alone} [new] alone`].join("\n") });
			// A ready ticket comes first in the listing, so it is first among the tickets under its parent.
			store.ready(ALPHA.key, [second], CONTROLLER_NAME, NOW);
			expect(await listing()).toEqual({ text: [LISTING, ...heading, `#${parent} [new] parent (1 of 3 under it closed)`, `  #${second} [ready] second · last: promoted`, `  #${first} [new] first`, `#${alone} [new] alone`].join("\n") });
			// A ticket whose parent is not in the listing is shown unindented and says where it belongs.
			expect(await listing("ready")).toEqual({ text: [LISTING, ...heading, `#${second} [ready] second · under #${parent} · last: promoted`].join("\n") });
			expect(await listing("closed")).toEqual({ text: [LISTING, ...heading, `#${shut} [closed] shut · under #${parent} · last: closed`].join("\n") });
			// It keeps its place among the top-level tickets of the listing's order, here the queue.
			const extra = filed(store, { title: "extra" });
			store.ready(ALPHA.key, [alone, second, extra], CONTROLLER_NAME, NOW);
			expect(await listing("ready")).toEqual({ text: [LISTING, ...heading, `#${alone} [ready] alone · last: promoted`, `#${second} [ready] second · under #${parent} · last: promoted`, `#${extra} [ready] extra · last: promoted`].join("\n") });
			// A parent whose tickets under it are all open says so.
			const other = filed(store, { title: "other" });
			const [o1, o2] = ["o1", "o2"].map(title => filed(store, { title, parent: other }));
			expect(await listing("new")).toEqual({ text: [LISTING, ...heading, `#${parent} [new] parent (1 of 3 under it closed)`, `  #${first} [new] first`, `#${other} [new] other (0 of 2 under it closed)`, `  #${o1} [new] o1`, `  #${o2} [new] o2`].join("\n") });
		}
	});

	test("read shows the parent of a ticket after its title, and the tickets under a ticket after its text and before its log and notes, inside the text that is information", async () => {
		for (const rig of [await boot(CONTROLLER_ENV), await boot(FLIGHT_ENV)]) {
			const store = rig.tickets;
			const parent = filed(store, { title: "parent", body: "Whole." });
			const child = filed(store, { title: "child", parent });
			const other = filed(store, { title: "other", parent });
			store.closeTicket(other, CONTROLLER_NAME, "dropped", NOW);
			store.note(parent, CONTROLLER_NAME, "keep it", NOW + 1);

			expect((await rig.run("ticket", { op: "read", ticket: parent })).text).toBe(
				[`Ticket #${parent} [new] in r, filed by controller:sp1`, AGENT_TEXT_MARK, "Title: parent", "| Whole.", "Under it:", `#${child} [new] child`, `#${other} [closed] other`, "filed by controller:sp1", "note by controller:sp1:", "| keep it"].join("\n"),
			);
			expect((await rig.run("ticket", { op: "read", ticket: child })).text).toBe(
				[`Ticket #${child} [new] in r, filed by controller:sp1`, AGENT_TEXT_MARK, "Title: child", `under #${parent}: parent`, "| Make it accept tabs.", "filed by controller:sp1"].join("\n"),
			);
		}
	});

	test("list names the first three tickets a ticket waits for that are not closed and counts the rest, read names each with its state below the marking line after the parent, and a ticket that waits for none shows nothing", async () => {
		for (const env of [CONTROLLER_ENV, FLIGHT_ENV]) {
			const rig = await boot(env);
			const store = rig.tickets;
			const [first, second, shut, fourth, fifth] = ["first", "second", "shut", "fourth", "fifth"].map(title => filed(store, { title }));
			const parent = filed(store, { title: "parent" });
			const waiting = filed(store, { title: "waiting", parent });
			store.after(waiting, [first, second, shut], NOW);
			store.closeTicket(shut, CONTROLLER_NAME, "dropped", NOW);
			store.ready(ALPHA.key, [second], CONTROLLER_NAME, NOW);
			store.claim(second, "sp1/x@t9", NOW);

			const listed = (await rig.run("ticket", { op: "list" })).text.split("\n");
			expect(listed).toContain(`  #${waiting} [new] waiting · waits for #${first}, #${second}`);
			expect(listed).toContain(`#${first} [new] first`);
			expect((await rig.run("ticket", { op: "read", ticket: waiting })).text.split("\n").slice(1, 5)).toEqual([AGENT_TEXT_MARK, "Title: waiting", `under #${parent}: parent`, `waits for #${first} [new], #${second} [claimed], #${shut} [dropped]`]);
			expect((await rig.run("ticket", { op: "read", ticket: first })).text).not.toContain("waits for");
			store.after(waiting, [first, second, fourth, fifth, parent], NOW);
			expect((await rig.run("ticket", { op: "list" })).text.split("\n")).toContain(`  #${waiting} [new] waiting · waits for #${first}, #${second}, #${fourth} +2 more`);
		}
	});

	test("list shows a ticket's labels after its parent when that is not listed and before what it waits for, the first three and then +N more; a ticket with none shows nothing", async () => {
		for (const env of [CONTROLLER_ENV, FLIGHT_ENV]) {
			const rig = await boot(env);
			const store = rig.tickets;
			const [many, few, none] = ["many", "few", "none"].map(title => filed(store, { title }));
			store.label(many, ["a", "b", "c", "d", "e"], NOW);
			store.label(few, ["bug", "idea"], NOW);
			const parent = claimed(store, "sp1/x@t9", { title: "parent" });
			const child = filed(store, { title: "child", parent });
			store.label(child, ["bug"], NOW);
			store.after(child, [few], NOW);
			const listed = (await rig.run("ticket", { op: "list", state: "new" })).text.split("\n");
			expect(listed).toContain(`#${many} [new] many · labels a, b, c +2 more`);
			expect(listed).toContain(`#${few} [new] few · labels bug, idea`);
			expect(listed).toContain(`#${none} [new] none`);
			expect(listed).toContain(`#${child} [new] child · under #${parent} · labels bug · waits for #${few}`);
		}
	});

	test("list ends with the labels in use in the places it lists, each with its colour and its tickets that are not closed, leaving out a label only closed tickets have or only a place it does not list has, also when no ticket is listed; with none in use it has no such line", async () => {
		for (const env of [CONTROLLER_ENV, FLIGHT_ENV]) {
			const rig = await boot(env);
			const store = rig.tickets;
			expect((await rig.run("ticket", { op: "list" })).text).toBe("No tickets.");
			const [first, second] = [filed(store, { title: "first" }), filed(store, { title: "second" })];
			expect((await rig.run("ticket", { op: "list" })).text.split("\n").at(-1)).toBe(`#${second} [new] second`);
			const abroad = filed(store, { repo: BRAVO.key, repoLabel: "o", by: "sp2/z@t1" });
			store.label(first, ["bug"], NOW);
			store.label(second, ["idea"], NOW);
			store.label(abroad, ["other"], NOW);
			store.colour("bug", "red");
			store.colour("idea", "green");
			store.colour("other", "blue");
			store.closeTicket(second, CONTROLLER_NAME, "dropped", NOW);
			const inUse = "Labels in use: bug (red, 1 open)";
			expect((await rig.run("ticket", { op: "list" })).text.split("\n").at(-1)).toBe(inUse);
			expect((await rig.run("ticket", { op: "list", state: "closed" })).text.split("\n").slice(-2)).toEqual([expect.stringContaining(`#${second} [closed] second · labels idea`), inUse]);
			expect(await rig.run("ticket", { op: "list", state: "done" })).toEqual({ text: [LISTING, "No tickets.", inUse].join("\n") });
		}
	});

	test("list shows at most 20 labels in use: the 20 on the most open tickets, ties by name, in the order of their names, then how many more", async () => {
		for (const env of [CONTROLLER_ENV, FLIGHT_ENV]) {
			const rig = await boot(env);
			const store = rig.tickets;
			const names = Array.from({ length: 25 }, (_, n) => `l${String(n).padStart(2, "0")}`);
			// The last five labels are on a second ticket too: they are among the 20, and the first fifteen of the others with them.
			for (const name of [...names, ...names.slice(20)]) store.label(filed(store), [name], NOW);
			for (const name of names) store.colour(name, "red");
			const shown = [...names.slice(0, 15), ...names.slice(20)];
			expect((await rig.run("ticket", { op: "list" })).text.split("\n").at(-1)).toBe(`Labels in use: ${shown.map(name => `${name} (red, ${names.indexOf(name) >= 20 ? 2 : 1} open)`).join(", ")} +5 more`);
		}
	});

	test("read shows every label on a line below the marking line, after the parent and before what the ticket waits for, and a ticket with none shows no labels line", async () => {
		for (const env of [CONTROLLER_ENV, FLIGHT_ENV]) {
			const rig = await boot(env);
			const store = rig.tickets;
			const parent = filed(store, { title: "parent" });
			const waited = filed(store, { title: "waited" });
			const tagged = filed(store, { title: "tagged", parent });
			store.after(tagged, [waited], NOW);
			store.label(tagged, ["e", "d", "c", "b", "a"], NOW);
			expect((await rig.run("ticket", { op: "read", ticket: tagged })).text.split("\n").slice(1, 6)).toEqual([AGENT_TEXT_MARK, "Title: tagged", `under #${parent}: parent`, "labels a, b, c, d, e", `waits for #${waited} [new]`]);
			expect((await rig.run("ticket", { op: "read", ticket: waited })).text).not.toContain("labels");
		}
	});
});
