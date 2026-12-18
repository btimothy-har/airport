import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openTickets } from "../../../core/store/tickets/open.ts";
import { TICKET_FILE } from "../../../core/store/tickets/schema.ts";
import { controllerName } from "../../../core/store/tickets/names.ts";
import { OPEN_STATES, type LabelColour, LABEL_COLOURS, type Tickets } from "../../../core/store/tickets/types.ts";
import { type Badge, type Board, type BoardQuery, type Filter, type Page, type QueueId, NO_TICKETS_ANYWHERE, boardJson, formatBoard, formatPage, pageJson, pullText, resolveScope } from "../../board/board.ts";
import { shownPlaces } from "../../flights/ticket-views.ts";
import { AirportError, paths, reposOf, type Repo, type Tower } from "../../../core/store/store.ts";
import { type TitledFlight, ago, since } from "../../../core/format/text.ts";
import { addFlight, flight, gitSandbox, staffed } from "../../../testing/world.ts";

gitSandbox();

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = new Date(2026, 10, 19, 14, 0).getTime();
const NOW = T0 + 3 * HOUR;

const R: Repo = { key: "/r/.git", label: "r", main: "/r" };
const S: Repo = { key: "/s/.git", label: "s", main: "/s" };
const CTRL = "controller:sp1";
const A = "sp1/a@t5";
const B = "sp1/b@t6";
const OTHER = "sp2/x@t9";

const towerOf = (flights = [flight("a", { repo: R, terminal: "t5" }), flight("b", { repo: R, terminal: "t6" })], repo: Repo | null = R): Tower => ({
	version: 2,
	space: "sp1",
	label: "Team",
	folder: "/r",
	spaceFolder: "/r",
	repo: repo ?? undefined,
	flights,
});
const TOWER = towerOf();

let store: Tickets;
let clock: number;

beforeEach(() => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-board-"));
	dirs.push(dir);
	store = openTickets(path.join(dir, TICKET_FILE));
	clock = T0;
});
afterEach(() => store.dispose());

/** A new time, a minute after the one before. */
const next = (): number => (clock += MINUTE);

const file = (title: string, over: { by?: string; parent?: number; body?: string; repo?: Repo } = {}): number => {
	const repo = over.repo ?? R;
	return store.file({ repo: repo.key, repoLabel: repo.label, title, body: over.body ?? `About ${title}`, by: over.by ?? CTRL, parent: over.parent }, next()).id;
};
/** Claims the ticket as a pilot does, from the queue: a new ticket is promoted first, at the minute it was filed, so the times of what follows stay as they were. */
const claim = (id: number, holder: string): void => {
	const { repo, state } = store.get(id);
	if (state === "new") store.ready(repo, [id], CTRL, clock);
	store.claim(id, holder, next());
};
const noted = (id: number, holder: string, body: string): void => void store.note(id, holder, body, next());
const finish = (id: number, holder: string, where: { pull?: string; branch?: string } = {}): void => void store.done([id], holder, "Finished", where, next());

const buildBoard = (tickets: Tickets, tower: Tower, now: number, watch: Pick<Board, "watch" | "watchFile">, query: BoardQuery = {}): Board => {
	const places = reposOf(tower, tickets.placesFiledBy(controllerName(tower.space)));
	const towerRepos = shownPlaces(tower, places, tickets.list(places.map(repo => repo.key), OPEN_STATES));
	const resolved = resolveScope(towerRepos, tickets.repos(), query);
	return formatBoard(tower, resolved, tickets.list(resolved.repos.map(repo => repo.key)), now, watch, query);
};
const buildPage = (tickets: Tickets, id: number, space: string | undefined, now: number, flights: readonly TitledFlight[] = []): Page => {
	const ticket = tickets.get(id);
	return formatPage(ticket, ticket.children.map(({ id: child }) => tickets.get(child)), space, now, flights);
};
const build = (query: BoardQuery = {}, tower: Tower = TOWER): Board => buildBoard(store, tower, NOW, { watch: "/home", watchFile: `/home/${TICKET_FILE}` }, query);
const rowsOf = (board: Board, id: QueueId) => board.queues.find(queue => queue.id === id)!.rows;
const idsOf = (board: Board, id: QueueId): number[] => rowsOf(board, id).map(row => row.id);
const allIds = (board: Board): Record<QueueId, number[]> => ({
	new: idsOf(board, "new"),
	ready: idsOf(board, "ready"),
	progress: idsOf(board, "progress"),
	done: idsOf(board, "done"),
	closed: idsOf(board, "closed"),
});
const filterOf = (board: Board, id: "scope" | "assignee" | "label"): Filter => board.filters.find(filter => filter.id === id)!;

/** Sixteen tickets, one or more in every queue; the number of each is in its comment. */
const seedAll = (): void => {
	file("Parser"); // 1
	file("Lexer"); // 2
	file("Docs"); // 3
	store.ready(R.key, [3, 1, 2], CTRL, next());
	file("Idea"); // 4, filed by the controller
	file("Flight idea", { by: A }); // 5, filed by a flight of the workspace
	file("Foreign idea", { by: OTHER }); // 6, filed by a flight of another workspace
	file("Build"); // 7
	claim(7, B);
	file("Wire"); // 8
	claim(8, A);
	file("Stuck early"); // 9
	claim(9, A);
	noted(9, A, "blocked on API\nsecond line");
	file("Stuck late"); // 10
	claim(10, B);
	noted(10, B, "need a decision");
	noted(9, A, "still blocked\nmore");
	file("Done early"); // 11
	claim(11, A);
	finish(11, A);
	file("Done late"); // 12
	claim(12, B);
	finish(12, B);
	store.note(11, A, "More work", next());
	file("Merged"); // 13
	store.closeTicket(13, CTRL, "merged", next());
	file("Dropped"); // 14
	store.closeTicket(14, CTRL, "dropped", next());
	file("Third"); // 15
	claim(15, A);
	file("Unstuck"); // 16
	claim(16, A);
	noted(16, A, "stuck for now");
	store.note(16, A, "got past it", next());
};

describe("the queues", () => {
	test("each ticket is in exactly one queue, the ticket's state, in the order the contract gives", () => {
		seedAll();
		const board = build();
		expect(board.queues.map(queue => queue.id)).toEqual(["new", "ready", "progress", "done", "closed"]);
		expect(board.queues.map(queue => queue.name)).toEqual(["New", "Ready", "In progress", "Done", "Closed"]);
		expect(allIds(board)).toEqual({
			// the order `tickets.list` gives: no flight's ticket comes first
			new: [4, 5, 6],
			ready: [3, 1, 2],
			// by assignee name, then queue order: a's, then b's
			progress: [8, 9, 15, 16, 7, 10],
			// the newest latest entry first: 11 has a later note than 12's done
			done: [11, 12],
			closed: [14, 13],
		});
		expect(board.queues.map(queue => queue.count)).toEqual([3, 3, 6, 2, 2]);
		expect(Object.values(allIds(board)).flat().sort((a, b) => a - b)).toEqual(Array.from({ length: 16 }, (_, n) => n + 1));
	});

	test("ready rows carry their place in the queue, and no other queue does", () => {
		seedAll();
		const board = build();
		expect(rowsOf(board, "ready").map(row => row.positionText)).toEqual(["#1 in queue", "#2 in queue", "#3 in queue"]);
		for (const id of ["new", "progress", "done", "closed"] as const) expect(rowsOf(board, id).every(row => row.positionText === undefined)).toBe(true);
	});

	test("only the queues of work are in the Columns layout, not the tickets not yet promoted and not the closed", () => {
		expect(build().queues.map(queue => [queue.id, queue.inColumns])).toEqual([["new", false], ["ready", true], ["progress", true], ["done", true], ["closed", false]]);
	});

	test("a filter that hides earlier ready tickets keeps the number the queue gives", () => {
		seedAll(); // the queue: 3, 1, 2
		expect(rowsOf(build({ find: "Lexer" }), "ready").map(row => [row.id, row.positionText])).toEqual([[2, "#3 in queue"]]);
		expect(rowsOf(build({ assignee: "-", find: "Pars" }), "ready").map(row => [row.id, row.positionText])).toEqual([[1, "#2 in queue"]]);
	});

	test("each place numbers its own queue from 1", () => {
		const [one, two, other] = [file("One"), file("Two"), file("Other", { repo: S })];
		store.ready(R.key, [two, one], CTRL, next());
		store.ready(S.key, [other], CTRL, next());
		const text = (board: Board) => Object.fromEntries(rowsOf(board, "ready").map(row => [row.id, row.positionText]));
		expect(text(build({ scope: "all" }))).toEqual({ [two]: "#1 in queue", [one]: "#2 in queue", [other]: "#1 in queue" });
		expect(text(build({ scope: S.key }))).toEqual({ [other]: "#1 in queue" });
		expect(text(build({ scope: "all", find: "One" }))).toEqual({ [one]: "#2 in queue" });
	});

	test("an empty queue says so, and a board with no ticket has five empty queues", () => {
		const board = build();
		expect(board.queues.map(queue => [queue.id, queue.name, queue.about, queue.count, queue.rows, queue.empty])).toEqual([
			["new", "New", "Filed, not in the queue yet", 0, [], "No new tickets."],
			["ready", "Ready", "In the queue, in the order flights take them", 0, [], "No ready tickets."],
			["progress", "In progress", "Claimed by a flight", 0, [], "Nothing in progress."],
			["done", "Done", "Reported done by its flight; the controller closes it or sends it back", 0, [], "No done tickets."],
			["closed", "Closed", "Merged, dropped, or completed with nothing to merge", 0, [], "Nothing closed."],
		]);
		expect(board.empty).toBeUndefined();
	});

	test("a row has the ticket's facts, who the controller and assignee are, and when it last changed", () => {
		const id = file("Parser", { by: A });
		store.ready(R.key, [id], CTRL, next());
		claim(id, A);
		finish(id, A, { pull: "https://github.com/o/r/pull/40", branch: "feat/parser" });
		const [row] = rowsOf(build(), "done");
		expect(row).toEqual({
			id,
			title: "Parser",
			badge: { text: "done", tone: "done", about: "Reported done by its flight; the controller closes it or sends it back" },
			repo: "r",
			assignee: "a · a",
			branch: "feat/parser",
			pull: "https://github.com/o/r/pull/40",
			pullText: "#40",
			depth: 0,
			ago: "2h",
			latest: "reported done by a",
		});
	});
});

describe("sub-issues", () => {
	test("a ticket whose parent is in the same queue follows it at depth 1, and keeps its own place in the ready order", () => {
		const parent = file("Parent"); // 1
		const [first, second] = [file("First", { parent }), file("Second", { parent })]; // 2, 3
		file("Other"); // 4
		store.ready(R.key, [first, 4, parent, second], CTRL, next());
		const board = build();
		expect(rowsOf(board, "ready").map(row => [row.id, row.depth, row.positionText])).toEqual([
			[4, 0, "#2 in queue"],
			[parent, 0, "#3 in queue"],
			[first, 1, "#1 in queue"],
			[second, 1, "#4 in queue"],
		]);
		expect(rowsOf(board, "ready")[1].underText).toBe("0/2 under it closed");
		expect(rowsOf(board, "ready")[2]).toMatchObject({ parent, parentText: undefined });
	});

	test("a ticket whose parent is in another queue is at depth 0 and names its parent", () => {
		const parent = file("Parent");
		const child = file("Child", { parent });
		store.ready(R.key, [parent], CTRL, next());
		const board = build();
		expect(idsOf(board, "ready")).toEqual([parent]);
		expect(rowsOf(board, "new")).toEqual([expect.objectContaining({ id: child, depth: 0, parent, parentText: "under #1 Parent" })]);
	});

	test("a filter that hides the parent leaves the child at depth 0 with the parent named", () => {
		const parent = file("Parent");
		const child = file("Child", { parent });
		const board = build({ find: "child" });
		expect(rowsOf(board, "new")).toEqual([expect.objectContaining({ id: child, depth: 0, parent, parentText: "under #1 Parent" })]);
		expect(board.queues.find(queue => queue.id === "new")!.count).toBe(1);
	});

	test("children stay under a parent in the closed and progress queues", () => {
		const parent = file("Parent");
		const child = file("Child", { parent });
		const late = file("Late", { parent });
		claim(parent, A);
		claim(late, A);
		claim(child, A);
		const board = build();
		expect(rowsOf(board, "progress").map(row => [row.id, row.depth])).toEqual([
			[parent, 0],
			[child, 1],
			[late, 1],
		]);
	});
});

describe("tickets a ticket waits for", () => {
	test("a row names the tickets it waits for that are not closed, and a row that waits for none has no such text", () => {
		const [first, second, shut, waiting] = ["First", "Second", "Shut", "Waiting"].map(title => file(title));
		store.after(waiting, [first, second, shut], next());
		store.closeTicket(shut, CTRL, "dropped", next());
		const rows = rowsOf(build(), "new");
		expect(rows.find(row => row.id === waiting)?.afterText).toBe(`waits for #${first}, #${second}`);
		expect(rows.find(row => row.id === first)).not.toHaveProperty("afterText", expect.anything());
		store.closeTicket(first, CTRL, "dropped", next());
		store.closeTicket(second, CTRL, "dropped", next());
		expect(rowsOf(build(), "new").find(row => row.id === waiting)?.afterText).toBeUndefined();
	});

	test("the page has a fact for each ticket it waits for, closed ones too, with its state's words and a link to it, after its parent", () => {
		const parent = file("Parent");
		const lexer = file("Lexer");
		const old = file("Old", { repo: S });
		const id = file("Child", { parent });
		store.after(id, [old, lexer], next());
		claim(lexer, A);
		store.closeTicket(old, CTRL, "merged", next());
		expect(buildPage(store, id, "sp1", NOW).facts.slice(0, 3)).toEqual([
			{ label: "Under", value: `#${parent} Parent`, ticket: parent },
			{ label: "Waits for", value: `#${lexer} Lexer (in progress)`, ticket: lexer },
			{ label: "Waits for", value: `#${old} Old (merged)`, ticket: old },
		]);
		expect(buildPage(store, lexer, "sp1", NOW).facts.map(fact => fact.label)).not.toContain("Waits for");
	});

	test("a holder that is a listed flight shows as callsign and scrubbed title in a row, the Held by choices and the page; a closed flight's session shows its callsign alone", () => {
		const tower = towerOf([flight("a", { repo: R, terminal: "t5", title: "Mend \u001b]0;x\u0007 roof" })]);
		const mine = file("Mine");
		const gone = file("Gone");
		claim(mine, A);
		claim(gone, B);
		const titled = "a · Mend \ufffd]0;x\ufffd roof";
		const board = build({}, tower);
		expect(rowsOf(board, "progress").map(row => [row.id, row.assignee])).toEqual([[mine, titled], [gone, "b"]]);
		expect(filterOf(board, "assignee").choices.map(choice => choice.text)).toEqual(["anyone", "nobody", "a", "b"]);
		expect(idsOf(build({ assignee: "a" }, tower), "progress")).toEqual([mine]);
		expect(buildPage(store, mine, "sp1", NOW, tower.flights).facts[0]).toEqual({ label: "Held by", value: titled });
		expect(buildPage(store, gone, "sp1", NOW, tower.flights).facts[0]).toEqual({ label: "Held by", value: "b" });
	});

	test("a row that waits for more than three open tickets names the first three and counts the rest", () => {
		const ids = ["A", "B", "C", "D", "E"].map(title => file(title));
		const waiting = file("Waiting");
		store.after(waiting, ids, next());
		expect(rowsOf(build(), "new").find(row => row.id === waiting)?.afterText).toBe(`waits for #${ids[0]}, #${ids[1]}, #${ids[2]} +2 more`);
	});

	test("a waited ticket's title on the page comes out with U+FFFD for every control character", () => {
		const marked = file("a\u001b]0;title\u0007b\u001b[31mc");
		const id = file("Child");
		store.after(id, [marked], next());
		expect(buildPage(store, id, "sp1", NOW).facts.find(fact => fact.label === "Waits for")).toEqual({ label: "Waits for", value: `#${marked} a\ufffd]0;title\ufffdb\ufffd[31mc (new)`, ticket: marked });
	});
});

describe("labels", () => {
	/** Gives the ticket the labels, then draws each in the colour of its place in `colours` when they are given. */
	const label = (id: number, names: string[], colours: LabelColour[] = []): void => {
		store.label(id, names, next());
		for (const [at, colour] of colours.entries()) store.colour(names[at]!, colour);
	};

	test("a row names its labels in their colours, three at most and then a +N more chip, and a row with none has none", () => {
		const [two, five, three, none] = ["Two", "Five", "Three", "None"].map(title => file(title));
		label(two, ["idea", "bug"], ["blue", "red"]);
		label(five, ["a", "b", "c", "d", "e"], ["green", "yellow", "magenta", "cyan", "red"]);
		label(three, ["a", "b", "x"]);
		const rows = rowsOf(build(), "new");
		expect(rows.find(row => row.id === two)?.labels).toEqual([{ text: "bug", tone: "ansi1" }, { text: "idea", tone: "ansi4" }]);
		expect(rows.find(row => row.id === five)?.labels).toEqual([{ text: "a", tone: "ansi2" }, { text: "b", tone: "ansi3" }, { text: "c", tone: "ansi5" }, { text: "+2 more", tone: "dim" }]);
		expect(rows.find(row => row.id === three)?.labels).toHaveLength(3);
		expect(rows.find(row => row.id === none)?.labels).toBeUndefined();
	});

	test("every colour of the list is drawn as the ANSI colour of its name", () => {
		const id = file("Many");
		label(id, ["a", "b", "c", "d", "e", "f"], [...LABEL_COLOURS]);
		expect(buildPage(store, id, "sp1", NOW).labels.map(chip => chip.tone)).toEqual(["ansi1", "ansi2", "ansi3", "ansi4", "ansi5", "ansi6"]);
	});

	test("the page has every label by name, past three too, and none when the ticket has none", () => {
		const [id, bare] = [file("Tagged"), file("Bare")];
		label(id, ["e", "d", "c", "b", "a"], ["red", "red", "red", "red", "blue"]);
		expect(buildPage(store, id, "sp1", NOW).labels).toEqual([
			{ text: "a", tone: "ansi4" },
			{ text: "b", tone: "ansi1" },
			{ text: "c", tone: "ansi1" },
			{ text: "d", tone: "ansi1" },
			{ text: "e", tone: "ansi1" },
		]);
		expect(buildPage(store, bare, "sp1", NOW).labels).toEqual([]);
	});

	test("--label keeps the tickets that have the label, in every state, and not one whose label only starts like it", () => {
		seedAll();
		label(2, ["bug"]);
		label(5, ["bug", "idea"]);
		label(7, ["bug"]);
		label(13, ["bug"]);
		label(3, ["bugfix"]);
		const board = build({ label: "bug" });
		expect(allIds(board)).toEqual({ new: [5], ready: [2], progress: [7], done: [], closed: [13] });
		expect(board.queues.map(queue => queue.count)).toEqual([1, 1, 1, 0, 1]);
		expect(allIds(build({ label: "bu" }))).toEqual({ new: [], ready: [], progress: [], done: [], closed: [] });
	});

	test("--label folds a name as the store does: Bug and a padded BUG find bug, and a blank label is no filter", () => {
		label(file("Tagged"), ["bug"]);
		file("Bare");
		for (const typed of ["Bug", " BUG "]) {
			const board = build({ label: typed });
			expect(allIds(board)).toEqual({ new: [1], ready: [], progress: [], done: [], closed: [] });
			expect(filterOf(board, "label")).toMatchObject({ chosen: "bug", text: "bug", set: true });
		}
		expect(filterOf(build({ label: "  " }), "label")).toMatchObject({ chosen: "", text: "any", set: false });
		expect(idsOf(build({ label: "  " }), "new")).toEqual([1, 2]);
	});

	test("--label with the assignee, find and place filters keeps only what passes every one, in every queue", () => {
		file("Alpha parser"); // 1, new
		file("Beta lexer"); // 2
		store.ready(R.key, [2], CTRL, next());
		file("Gamma docs"); // 3
		claim(3, A);
		file("Delta parser"); // 4
		claim(4, B);
		file("Epsilon"); // 5
		claim(5, A);
		finish(5, A);
		file("Zeta parser"); // 6
		store.closeTicket(6, CTRL, "merged", next());
		file("Theta parser"); // 7
		claim(7, A);
		file("Eta parser", { repo: S, by: "controller:sp2" }); // 8, in another place
		file("Iota", { repo: S, by: "controller:sp2" }); // 9
		for (const id of [1, 2, 3, 4, 6, 8]) label(id, ["bug"]);
		const none = { new: [], ready: [], progress: [], done: [], closed: [] };
		// Each filter alone keeps more than the combination below it.
		expect(allIds(build({ label: "bug" }))).toEqual({ ...none, new: [1], ready: [2], progress: [3, 4], closed: [6] });
		expect(allIds(build({ assignee: "a" }))).toEqual({ ...none, progress: [3, 7], done: [5] });
		expect(allIds(build({ find: "parser" }))).toEqual({ ...none, new: [1], progress: [7, 4], closed: [6] });
		expect(allIds(build({ scope: S.key }))).toEqual({ ...none, new: [8, 9] });
		expect(allIds(build({ label: "bug", assignee: "a" }))).toEqual({ ...none, progress: [3] });
		expect(allIds(build({ label: "bug", find: "parser" }))).toEqual({ ...none, new: [1], progress: [4], closed: [6] });
		expect(allIds(build({ label: "bug", scope: S.key }))).toEqual({ ...none, new: [8] });
		// All four: held by nobody, `bug`, `parser`, in every place; each alone keeps more there too.
		expect(allIds(build({ scope: "all", label: "bug" }))).toEqual({ ...none, new: [1, 8], ready: [2], progress: [3, 4], closed: [6] });
		expect(allIds(build({ scope: "all", assignee: "-" }))).toEqual({ ...none, new: [1, 8, 9], ready: [2], closed: [6] });
		expect(allIds(build({ scope: "all", find: "parser" }))).toEqual({ ...none, new: [1, 8], progress: [7, 4], closed: [6] });
		expect(allIds(build({ scope: "all", label: "bug", assignee: "-", find: "parser" }))).toEqual({ ...none, new: [1, 8], closed: [6] });
	});

	test("the label filter says what is chosen: any by default, a label, or a label no ticket in scope has, by its folded name", () => {
		label(file("Tagged"), ["bug"]);
		const state = (label?: string) => {
			const { chosen, text, default: clears, set } = filterOf(build({ label }), "label");
			return { chosen, text, default: clears, set };
		};
		expect(filterOf(build(), "label")).toMatchObject({ id: "label", name: "Label" });
		expect(state()).toEqual({ chosen: "", text: "any", default: "", set: false });
		expect(state("")).toEqual({ chosen: "", text: "any", default: "", set: false });
		expect(state("bug")).toEqual({ chosen: "bug", text: "bug", default: "", set: true });
		expect(state("nobody")).toEqual({ chosen: "nobody", text: "nobody", default: "", set: true });
	});

	test("label choices are any, then each label a ticket in scope has, once and by name, and ignore the other filters", () => {
		expect(filterOf(build(), "label").choices).toEqual([{ id: "", text: "any" }]);
		label(file("One"), ["idea", "bug"]);
		label(file("Two"), ["bug", "area-x"]);
		const all = [{ id: "", text: "any" }, { id: "area-x", text: "area-x" }, { id: "bug", text: "bug" }, { id: "idea", text: "idea" }];
		expect(filterOf(build(), "label").choices).toEqual(all);
		expect(filterOf(build({ label: "idea" }), "label").choices).toEqual(all);
		expect(filterOf(build({ assignee: "-", find: "nothing like this" }), "label").choices).toEqual(all);
	});

	test("label choices are those of the chosen scope's tickets", () => {
		label(file("Mine"), ["bug"]);
		label(file("Theirs", { repo: S, by: "controller:sp2" }), ["other"]);
		expect(filterOf(build(), "label").choices.map(choice => choice.id)).toEqual(["", "bug"]);
		expect(filterOf(build({ scope: "all" }), "label").choices.map(choice => choice.id)).toEqual(["", "bug", "other"]);
	});
});

describe("filters", () => {
	test("--assignee keeps the tickets whose holder it names, from any of its terminals, and not the ones it filed", () => {
		seedAll();
		claim(file("From a later terminal"), "sp1/a@t7");
		const board = build({ assignee: "a" });
		expect(allIds(board)).toEqual({ new: [], ready: [], progress: [8, 9, 15, 16, 17], done: [11], closed: [] });
		expect(board.queues.map(queue => queue.count)).toEqual([0, 0, 5, 1, 0]);
		expect(allIds(build({ assignee: "b" }))).toEqual({ new: [], ready: [], progress: [7, 10], done: [12], closed: [] });
	});

	test("--assignee does not match a name that only starts like it", () => {
		claim(file("Mine"), "sp1/ab@t7");
		expect(allIds(build({ assignee: "a" })).progress).toEqual([]);
		expect(allIds(build({ assignee: "ab" })).progress).toEqual([1]);
	});

	test("--assignee - keeps the tickets with no holder", () => {
		seedAll();
		expect(allIds(build({ assignee: "-" }))).toEqual({ new: [4, 5, 6], ready: [3, 1, 2], progress: [], done: [], closed: [14, 13] });
	});

	test("--assignee with a name no ticket in scope has gives empty queues", () => {
		seedAll();
		const board = build({ assignee: "ghost" });
		expect(allIds(board)).toEqual({ new: [], ready: [], progress: [], done: [], closed: [] });
		expect(board.queues.map(queue => queue.count)).toEqual([0, 0, 0, 0, 0]);
	});

	test("the held-by filter says what is chosen: anyone by default, nobody, a name, or a name no ticket has", () => {
		claim(file("Mine"), A);
		const state = (assignee?: string) => {
			const { chosen, text, default: clears, set } = filterOf(build({ assignee }), "assignee");
			return { chosen, text, default: clears, set };
		};
		expect(state()).toEqual({ chosen: "", text: "anyone", default: "", set: false });
		expect(state("")).toEqual({ chosen: "", text: "anyone", default: "", set: false });
		expect(state("-")).toEqual({ chosen: "-", text: "nobody", default: "", set: true });
		expect(state("a")).toEqual({ chosen: "a", text: "a", default: "", set: true });
		expect(state("ghost")).toEqual({ chosen: "ghost", text: "ghost", default: "", set: true });
	});

	test("held-by choices are anyone, nobody, then each distinct holder in order, and ignore the filters", () => {
		expect(filterOf(build(), "assignee")).toMatchObject({ id: "assignee", name: "Held by" });
		expect(filterOf(build(), "assignee").choices).toEqual([{ id: "", text: "anyone" }, { id: "-", text: "nobody" }]);
		claim(file("One"), "sp1/zed@t1");
		claim(file("Two"), "sp1/c@t2");
		claim(file("Three"), "sp1/c@t3");
		claim(file("Four"), "sp1/b@t4");
		const all = [{ id: "", text: "anyone" }, { id: "-", text: "nobody" }, { id: "b", text: "b" }, { id: "c", text: "c" }, { id: "zed", text: "zed" }];
		expect(filterOf(build(), "assignee").choices).toEqual(all);
		expect(filterOf(build({ assignee: "c" }), "assignee").choices).toEqual(all);
		expect(filterOf(build({ assignee: "-", find: "nothing like this" }), "assignee").choices).toEqual(all);
	});

	test("assignee choices are those of the chosen scope's tickets", () => {
		claim(file("Mine"), A);
		claim(file("Theirs", { repo: S, by: "controller:sp2" }), B);
		expect(filterOf(build(), "assignee").choices.map(choice => choice.id)).toEqual(["", "-", "a"]);
		expect(filterOf(build({ scope: "all" }), "assignee").choices.map(choice => choice.id)).toEqual(["", "-", "a", "b"]);
	});

	test("--find matches the number or the title, ignoring case", () => {
		seedAll();
		expect(allIds(build({ find: "PARS" }))).toEqual({ new: [], ready: [1], progress: [], done: [], closed: [] });
		expect(allIds(build({ find: "#15" })).progress).toEqual([15]);
		expect(allIds(build({ find: "nothing like this" }))).toEqual({ new: [], ready: [], progress: [], done: [], closed: [] });
		const board = build({ find: "  STUCK L  " });
		expect(idsOf(board, "progress")).toEqual([10]);
		expect(board.queues.map(queue => queue.count)).toEqual([0, 0, 1, 0, 0]);
	});

	test("an empty find is no filter", () => {
		file("One");
		expect(idsOf(build({ find: "  " }), "new")).toEqual([1]);
	});
});

describe("scopes", () => {
	// The other repository's ticket is filed by another workspace's controller, so it is not one of this tower's places.
	const seedTwoRepos = (): void => {
		file("Mine");
		file("Theirs", { repo: S, by: "controller:sp2" });
	};

	test("the tower scope is the tower's repositories, a repository's key one repository, all every repository", () => {
		seedTwoRepos();
		const tower = build();
		expect(filterOf(tower, "scope")).toMatchObject({ id: "scope", name: "Place", chosen: "tower", text: "this tower (r)", default: "tower", set: false });
		expect(tower.multiRepo).toBe(false);
		expect(idsOf(tower, "new")).toEqual([1]);
		const one = build({ scope: S.key });
		expect(filterOf(one, "scope")).toMatchObject({ chosen: S.key, text: "s", default: "tower", set: true });
		expect(one.multiRepo).toBe(false);
		expect(idsOf(one, "new")).toEqual([2]);
		expect(rowsOf(one, "new")[0].repo).toBe("s");
		const all = build({ scope: "all" });
		expect(filterOf(all, "scope")).toMatchObject({ chosen: "all", text: "every repository", set: true });
		expect(all.multiRepo).toBe(true);
		expect(idsOf(all, "new")).toEqual([1, 2]);
	});

	test("the scope filter's choices are this tower, each repository and every repository", () => {
		seedTwoRepos();
		expect(filterOf(build(), "scope").choices).toEqual([
			{ id: "tower", text: "this tower (r)" },
			{ id: R.key, text: "r" },
			{ id: S.key, text: "s" },
			{ id: "all", text: "every repository" },
		]);
	});

	test("a place this tower's controller filed into is in the tower scope while it has an open ticket", () => {
		file("Mine");
		const theirs = file("Filed over there", { repo: S });
		expect(build()).toMatchObject({ multiRepo: true });
		expect(filterOf(build(), "scope").text).toBe("this tower (r, s)");
		store.closeTicket(theirs, CTRL, "dropped", clock);
		expect(build()).toMatchObject({ multiRepo: false });
		expect(filterOf(build(), "scope").text).toBe("this tower (r)");
	});

	test("two repositories with one label show the folder of each", () => {
		const twin: Repo = { key: "/elsewhere/r/.git", label: "r", main: "/elsewhere/r" };
		file("Mine");
		file("Theirs", { repo: twin });
		const all = build({ scope: "all" });
		expect(rowsOf(all, "new").map(row => row.repo)).toEqual(["r (/)", "r (/elsewhere)"]);
	});

	test("a folder place beside a repository of the same label shows its folder, not its key", () => {
		file("Mine");
		file("Theirs", { repo: { key: "folder:/c/r", label: "r", main: "/c/r", folder: true } });
		const all = build({ scope: "all" });
		expect(rowsOf(all, "new").map(row => row.repo)).toEqual(["r (/)", "r (/c/r)"]);
	});

	test("local mode keeps the grandparent folder for a non-/.git repository key", () => {
		file("One", { repo: { key: "/a/b/sub.git", label: "sub", main: "/a/b/sub" } });
		file("Two", { repo: { key: "/c/d/sub.git", label: "sub", main: "/c/d/sub" } });
		const all = build({ scope: "all" });
		expect(rowsOf(all, "new").map(row => row.repo)).toEqual(["sub (/a)", "sub (/c)"]);
	});

	test("a key no ticket has is refused", () => {
		expect(() => build({ scope: "/nope/.git" })).toThrow(new AirportError("no repository /nope/.git has tickets"));
	});

	test("a tower outside any repository has its folder as its place, and every repository with no ticket says so", () => {
		const bare = build({}, towerOf([], null));
		expect(bare.empty).toBeUndefined();
		expect(filterOf(bare, "scope").choices).toEqual([
			{ id: "tower", text: "this tower (Team)" },
			{ id: "all", text: "every repository" },
		]);
		expect(bare.queues.map(queue => queue.count)).toEqual([0, 0, 0, 0, 0]);
		expect(build({ scope: "all" }, towerOf([], null)).empty).toBe(NO_TICKETS_ANYWHERE);
	});
});

describe("badges", () => {
	test("each state has its pill", () => {
		seedAll();
		const badges = new Map(
			build({ scope: "all" })
				.queues.flatMap(queue => queue.rows)
				.map(row => [row.id, row.badge]),
		);
		expect(badges.get(4)).toMatchObject({ text: "new", tone: "dim" });
		expect(badges.get(1)).toEqual({ text: "ready", tone: "accent", about: "In the queue, in the order flights take them" });
		expect(badges.get(8)).toEqual({ text: "in progress", tone: "working", about: "Claimed by a flight" });
		expect(badges.get(11)).toEqual({ text: "done", tone: "done", about: "Reported done by its flight; the controller closes it or sends it back" });
		expect(badges.get(13)).toMatchObject({ text: "merged", tone: "ansi5" });
		expect(badges.get(14)).toMatchObject({ text: "dropped", tone: "dim" });
	});

	test("every badge on a board and on its pages says what it means", () => {
		seedAll();
		const pages = Array.from({ length: 16 }, (_, n) => buildPage(store, n + 1, "sp1", NOW));
		const walk = (value: unknown, found: Badge[]): Badge[] => {
			if (Array.isArray(value)) for (const item of value) walk(item, found);
			else if (typeof value === "object" && value !== null) {
				for (const [key, item] of Object.entries(value)) {
					if (key === "badge") found.push(item as Badge);
					else walk(item, found);
				}
			}
			return found;
		};
		for (const json of [build({ scope: "all" }), ...pages].map(part => JSON.parse(JSON.stringify(part)))) {
			const badges = walk(json, []);
			expect(badges.length).toBeGreaterThan(0);
			for (const found of badges) expect(found.about.trim()).not.toBe("");
		}
	});

	test("a closed row shows when it closed as the latest entry, and who was assigned", () => {
		const id = file("Done thing");
		claim(id, A);
		finish(id, A);
		store.closeTicket(id, CTRL, "merged", next());
		expect(rowsOf(build(), "closed")[0]).toMatchObject({ id, assignee: "a · a", latest: "closed as merged by controller" });
	});

	test("a row's latest reads a sent back ticket as sent back to its flight, and a released one with the first line of its reason", () => {
		const sentBack = file("Sent back");
		claim(sentBack, A);
		finish(sentBack, A);
		store.give(sentBack, "sp1/a@t7", true, "", next(), A);
		const released = file("Released");
		claim(released, B);
		store.release(released, B, "view", "stalled\nfor days", next());
		const rows = build().queues.flatMap(queue => queue.rows);
		expect(rows.find(row => row.id === sentBack)?.latest).toBe("sent back to a");
		expect(rows.find(row => row.id === released)?.latest).toBe("released by view: stalled");
	});

	test("a closed ticket's badge and page say how it closed: merged, dropped or completed", () => {
		const ids = (["merged", "dropped", "completed"] as const).map(as => {
			const id = file(`Closed as ${as}`);
			store.closeTicket(id, CTRL, as, next());
			return id;
		});
		const badges = new Map(rowsOf(build(), "closed").map(row => [row.id, row.badge]));
		expect(ids.map(id => badges.get(id))).toMatchObject([
			{ text: "merged", tone: "ansi5" },
			{ text: "dropped", tone: "dim" },
			{ text: "completed", tone: "done" },
		]);
		expect(buildPage(store, ids[2], "sp1", NOW).facts).toContainEqual({ label: "Closed as", value: "completed", tone: "done" });
	});
});

describe("text that agents wrote", () => {
	test("is scrubbed of control and bidirectional characters in rows, with no fitting", () => {
		const long = "x".repeat(60);
		const id = file(`Evil \u001b]0;pwned\u0007 \u202ereversed ${long}`, { by: A });
		store.ready(R.key, [id], CTRL, next());
		claim(id, A);
		store.note(id, A, "\u001b[31mred\u001b[0m\u0085 text\nsecond", next(), "feat/\u001b[1mbold");
		const board = build();
		const [row] = rowsOf(board, "progress");
		expect(row.title).toBe(`Evil \ufffd]0;pwned\ufffd \ufffdreversed ${long}`);
		expect(row.branch).toBe("feat/\ufffd[1mbold");
		expect(JSON.stringify(board)).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/);
	});

	test("is scrubbed in a page, line by line, with the line breaks kept", () => {
		const id = file("T\u001bitle", { body: "one \u001b[31mred\ntwo\u202e\nthree\there" });
		claim(id, A);
		store.note(id, A, "step\u0007 one\nstep two", next());
		const page = buildPage(store, id, "sp1", NOW);
		expect(page.title).toBe("T\ufffditle");
		expect(page.body).toBe("one \ufffd[31mred\ntwo\ufffd\nthree here");
		expect(page.timeline[3]).toMatchObject({ body: "step\ufffd one\nstep two" });
	});
});

describe("ago", () => {
	const at = (age: number): string => ago(NOW - age, NOW);

	test("is now under a minute, then minutes, hours and days", () => {
		expect(at(0)).toBe("now");
		expect(at(MINUTE - 1)).toBe("now");
		expect(at(MINUTE)).toBe("1m");
		expect(at(HOUR - 1)).toBe("59m");
		expect(at(HOUR)).toBe("1h");
		expect(at(DAY - 1)).toBe("23h");
		expect(at(DAY)).toBe("1d");
		expect(at(30 * DAY)).toBe("30d");
	});

	test("is a date beyond 30 days", () => {
		const before = new Date(2026, 9, 3, 12).getTime();
		expect(ago(before, before + 30 * DAY + 1)).toBe("Oct 3");
		expect(ago(before, before + 365 * DAY)).toBe("Oct 3");
	});

	test("is now for a time ahead of the clock", () => {
		expect(at(-5 * MINUTE)).toBe("now");
	});
});

describe("since", () => {
	const at = (age: number): string => since(NOW - age, NOW);

	test("is just now under a minute, then the age and ago", () => {
		expect(at(MINUTE - 1)).toBe("just now");
		expect(at(MINUTE)).toBe("1m ago");
		expect(at(30 * DAY)).toBe("30d ago");
	});

	test("is on a date beyond 30 days", () => {
		const before = new Date(2026, 9, 3, 12).getTime();
		expect(since(before, before + 30 * DAY + 1)).toBe("on Oct 3");
	});
});

describe("pull requests", () => {
	/** A done ticket whose flight reported `pull`. */
	const withPull = (pull: string): number => {
		const id = file("Has a pull");
		claim(id, A);
		finish(id, A, { pull });
		return id;
	};
	const factOf = (id: number) => buildPage(store, id, "sp1", NOW).facts.find(fact => fact.label === "Pull request");

	test("pullText is #n for an https pull request URL and words for anything else", () => {
		expect(pullText("https://github.com/o/r/pull/40")).toBe("#40");
		expect(pullText("https://github.com/o/r/pull/40/files")).toBe("pull request");
		expect(pullText("https://github.com/o/r/pulls")).toBe("pull request");
		expect(pullText("http://github.com/o/r/pull/40")).toBe("pull request");
		expect(pullText("somewhere else")).toBe("pull request");
	});

	test("an https URL is a link on the row and the page", () => {
		const id = withPull("https://github.com/o/r/pull/40");
		expect(rowsOf(build(), "done")[0]).toMatchObject({ pull: "https://github.com/o/r/pull/40", pullText: "#40" });
		expect(buildPage(store, id, "sp1", NOW).pull).toBe("https://github.com/o/r/pull/40");
		expect(factOf(id)).toEqual({ label: "Pull request", value: "#40", url: "https://github.com/o/r/pull/40" });
	});

	test("a file:, javascript:, custom-scheme or plain-text value is never a link: the row has none and the page shows the text alone", () => {
		const pulls = ["file:///etc/passwd", "javascript:alert(1)", "myapp://open/pull/40", "http://github.com/o/r/pull/40", "https:", "see the thread"];
		const ids = pulls.map(withPull);
		const rows = rowsOf(build(), "done");
		for (const [index, id] of ids.entries()) {
			const row = rows.find(each => each.id === id)!;
			expect(row.pull).toBeUndefined();
			expect(row.pullText).toBeUndefined();
			expect(buildPage(store, id, "sp1", NOW).pull).toBeUndefined();
			expect(factOf(id)!.url).toBeUndefined();
			expect(factOf(id)!.value).toBe(pulls[index]);
		}
	});
});

describe("the page", () => {
	/** A ticket with every fact: under a parent, assigned, with a branch and a pull request, closed as merged. */
	const seedFull = (): number => {
		const parent = file("Parent");
		const id = file("Child", { parent, by: A, body: "line one\nline two" });
		claim(id, A);
		store.note(id, A, "started", next(), "feat/child");
		finish(id, A, { pull: "https://github.com/o/r/pull/40" });
		store.closeTicket(id, CTRL, "merged", next());
		return id;
	};

	test("has its facts in order, each only when known", () => {
		const id = seedFull();
		const page = buildPage(store, id, "sp1", NOW);
		expect(page).toMatchObject({ id, title: "Child", badge: { text: "merged", tone: "ansi5" }, repo: "r", branch: "feat/child", pull: "https://github.com/o/r/pull/40", body: "line one\nline two" });
		expect(page.facts).toEqual([
			{ label: "Held by", value: "a" },
			{ label: "Branch", value: "feat/child" },
			{ label: "Pull request", value: "#40", url: "https://github.com/o/r/pull/40" },
			{ label: "Under", value: "#1 Parent", ticket: 1 },
			{ label: "Filed by", value: "a" },
			{ label: "Filed", value: "2026-11-19 14:02" },
			{ label: "Last entry", value: "2026-11-19 14:06" },
			{ label: "Closed as", value: "merged", tone: "ansi5" },
		]);
	});

	test("a ticket with nothing but its filing has only the facts it has", () => {
		const id = file("Plain");
		expect(buildPage(store, id, "sp1", NOW).facts.map(fact => fact.label)).toEqual(["Filed by", "Filed", "Last entry"]);
	});

	test("without a space names show whole", () => {
		const id = seedFull();
		const page = buildPage(store, id, undefined, NOW);
		expect(page.facts[0]).toEqual({ label: "Held by", value: A });
		expect(page.timeline[0].author).toBe(A);
		expect(buildPage(store, 1, undefined, NOW).timeline[0].author).toBe(CTRL);
		expect(buildPage(store, 1, "sp1", NOW).timeline[0].author).toBe("controller");
	});

	test("lists the tickets under it with the badge each has", () => {
		const parent = file("Parent");
		const merged = file("Merged child", { parent });
		const blocked = file("Blocked child", { parent });
		const plain = file("Plain child", { parent });
		store.closeTicket(merged, CTRL, "merged", next());
		claim(blocked, A);
		noted(blocked, A, "help");
		expect(buildPage(store, parent, "sp1", NOW).under).toMatchObject([
			{ id: merged, title: "Merged child", badge: { text: "merged", tone: "ansi5" } },
			{ id: blocked, title: "Blocked child", badge: { text: "in progress", tone: "working" } },
			{ id: plain, title: "Plain child", badge: { text: "new", tone: "dim" } },
		]);
		expect(buildPage(store, merged, "sp1", NOW).under).toEqual([]);
	});

	test("its timeline is the log and the notes oldest first, each with its style, badge and when", () => {
		const id = file("Everything");
		claim(id, A);
		store.note(id, A, "going", next());
		store.note(id, A, "chose X", next());
		store.note(id, CTRL, "try Y", next());
		store.release(id, A, "view", "stalled\nfor days", next());
		const timeline = buildPage(store, id, "sp1", NOW).timeline;
		expect(timeline.map(entry => (entry.style === "event" ? [entry.kind, entry.style, entry.tone] : [entry.kind, entry.style, entry.badge.text, entry.badge.tone]))).toEqual([
			["filed", "event", "dim"],
			["promoted", "event", "accent"],
			["claimed", "event", "working"],
			["note", "comment", "note", "ansi4"],
			["note", "comment", "note", "ansi4"],
			["note", "comment", "note", "ansi4"],
			["released", "event", "ansi3"],
		]);
		expect(timeline.map(entry => (entry.style === "event" ? entry.text : entry.body))).toEqual(["filed by controller", "promoted into the queue by controller", "claimed by a", "going", "chose X", "try Y", "released by view: stalled"]);
		expect(timeline[0]).toMatchObject({ author: "controller", when: "2026-11-19 14:01", ago: "2h" });
		for (const entry of timeline.filter(entry => entry.style === "event")) expect(Object.keys(entry).sort()).toEqual(["ago", "author", "kind", "style", "text", "tone", "when"]);
	});

	test("its timeline shows each log kind as an event with its words, and a done after the report note it came with", () => {
		const id = file("Journey");
		store.ready(R.key, [id], CTRL, next());
		store.give(id, A, false, "Start with the parser", next(), null);
		claim(id, A);
		finish(id, A);
		store.give(id, A, true, "", next(), A);
		claim(id, A);
		store.letGo(id, A, "stuck on the API", undefined, next());
		claim(id, A);
		store.release(id, A, "view", "stalled", next());
		store.closeTicket(id, CTRL, "merged", next());
		const timeline = buildPage(store, id, "sp1", NOW).timeline;
		expect(timeline.map(entry => [entry.kind, entry.style, entry.style === "event" ? entry.text : entry.body])).toEqual([
			["filed", "event", "filed by controller"],
			["promoted", "event", "promoted into the queue by controller"],
			["given", "event", "given to a: Start with the parser"],
			["claimed", "event", "claimed by a"],
			["note", "comment", "Finished"],
			["done", "event", "reported done by a"],
			["sent back", "event", "sent back to a"],
			["claimed", "event", "claimed by a"],
			["let go", "event", "let go by a: stuck on the API"],
			["claimed", "event", "claimed by a"],
			["released", "event", "released by view: stalled"],
			["closed", "event", "closed as merged by controller"],
		]);
		expect(timeline.map(entry => (entry.style === "event" ? entry.tone : "comment"))).toEqual(["dim", "accent", "accent", "working", "comment", "done", "accent", "working", "ansi3", "working", "ansi3", "ansi5"]);
	});

	test("a done report is a plain comment, and the done event follows it", () => {
		const id = file("Done");
		claim(id, A);
		finish(id, A);
		const timeline = buildPage(store, id, "sp1", NOW).timeline;
		expect(timeline.at(-2)).toMatchObject({ kind: "note", style: "comment", body: "Finished" });
		expect(timeline.at(-1)).toEqual({ kind: "done", style: "event", tone: "done", author: "a", when: expect.any(String), ago: expect.any(String), text: "reported done by a" });
	});

	test("a ticket that does not exist is refused", () => {
		expect(() => buildPage(store, 99, "sp1", NOW)).toThrow();
	});
});

describe("boardJson", () => {
	test("prints the board of a workspace's tower, runs no hc command, and says nothing about flights", async () => {
		const f = await staffed();
		addFlight(f, "a");
		f.world.calls.length = 0;
		const board = JSON.parse(await boardJson(f.ctx, "sp1", {})) as Board;
		expect(f.world.calls.filter(call => call[0] === "hc")).toEqual([]);
		expect(board).toMatchObject({ watch: f.state, watchFile: path.join(f.state, TICKET_FILE) });
		expect(board.filters.map(filter => filter.id)).toEqual(["scope", "assignee", "label"]);
		expect(board).not.toHaveProperty("flights");
		expect(board).not.toHaveProperty("unreadable");
		expect(board.queues).toHaveLength(5);
	});

	test("a workspace with no tower is refused", async () => {
		const f = await staffed();
		await expect(boardJson(f.ctx, "sp9", {})).rejects.toThrow("this workspace has no tower yet");
	});

	test("boardJson lists closed tickets and exposes scope choices across repositories", async () => {
		const f = await staffed();
		const tickets = openTickets(path.join(f.state, TICKET_FILE));
		const closedId = tickets.file({ repo: `${f.repo}/.git`, repoLabel: "alpha", title: "Closed item", body: "Body", by: "controller:sp1" }, NOW).id;
		tickets.closeTicket(closedId, "controller:sp1", "completed", NOW + 1);
		tickets.file({ repo: "/other/repo/.git", repoLabel: "beta", title: "Other repo item", body: "Body", by: "controller:sp2" }, NOW + 2);
		tickets.dispose();
		const board = JSON.parse(await boardJson(f.ctx, "sp1", {})) as Board;
		expect(board.queues.find(q => q.id === "closed")?.rows.map(r => r.title)).toEqual(["Closed item"]);
		expect(board.filters[0].choices.map(c => c.id)).toContain("/other/repo/.git");
	});

	test("pageJson falls back to no flight titles when the tower store is unreadable", async () => {
		const f = await staffed();
		const tickets = openTickets(path.join(f.state, TICKET_FILE));
		const id = tickets.file({ repo: `${f.repo}/.git`, repoLabel: "alpha", title: "Corrupt tower page", body: "Body", by: "controller:sp1" }, NOW).id;
		tickets.dispose();
		fs.writeFileSync(paths(f.state, "sp1").store, "{corrupt json");
		const page = JSON.parse(await pageJson(f.ctx, id, "sp1")) as Page;
		expect(page.title).toBe("Corrupt tower page");
	});
});
