import * as path from "node:path";
import { httpsUrl } from "../../core/format/links.ts";
import { logLine, timeline } from "../../core/store/tickets/entries.ts";
import { controllerName } from "../../core/store/tickets/names.ts";
import { OPEN_STATES, TicketError, type CloseReason, type EntryKind, type Label, type LabelColour, type ListedTicket, type LogEntry, type LogKind, type Note, type TicketState, type Tickets } from "../../core/store/tickets/types.ts";
import { shownPlaces, towerPlaces } from "../flights/ticket-views.ts";
import type { Context } from "../../core/host/run.ts";
import { AirportError, type Tower, folderKey, placeOf, reposOf } from "../../core/store/store.ts";
import { type TitledFlight, ago, holderText, moreText, scrub, SHOWN, stamp, waitsForText, who } from "../../core/format/text.ts";
import { openProgramStore } from "../store.ts";
// The Herdr mod `airport-tickets` draws what these types say: which tickets, in which state and order, the filters and their choices, and the badges' words, colours and meanings are chosen here. The mod's own buttons and labels are its chrome.

/** A Herdr theme colour name; the mod draws `theme()[tone]`. */
export type Tone = "accent" | "working" | "blocked" | "done" | "idle" | "dim" | "ansi1" | "ansi2" | "ansi3" | "ansi4" | "ansi5" | "ansi6";
/** `about` is one line saying what the badge means, for a hover. */
export interface Badge { text: string; tone: Tone; about: string }
export type QueueId = "new" | "ready" | "progress" | "done" | "closed";
/** A label as the board draws it: its name in its colour. */
export interface Chip { text: string; tone: Tone }

export interface Row {
	id: number;
	title: string;
	badge: Badge;
	repo: string;
	assignee?: string;
	branch?: string;
	/** An `https:` URL, the only kind the mod opens: any other `pull` an agent wrote is not a link. */
	pull?: string;
	/** What `pull` reads as: `#40`, or `pull request`. */
	pullText?: string;
	parent?: number;
	/** `under #<parent> <title>`, only when the parent is not in the queue, so the row stands at depth 0 with a parent. */
	parentText?: string;
	/** 1: shown under its parent, which is the nearest depth-0 row above it in the same queue. */
	depth: 0 | 1;
	/** `<closed>/<all> under it closed`, for a ticket with tickets under it. */
	underText?: string;
	/** `waits for #<a>, #<b>` (`waitsForText`): the tickets it waits for that are not closed, the first three and `+N more`; absent when there are none. */
	afterText?: string;
	/** Its labels by name, the first three and a `+N more` chip; absent when it has none. */
	labels?: Chip[];
	/** Ready queue only: `#<n> in queue`, its place in its own place's queue, whatever the filters hide. */
	positionText?: string;
	ago: string;
	latest: string;
}

export interface Queue {
	id: QueueId;
	name: string;
	about: string;
	count: number;
	rows: Row[];
	empty: string;
	/** Whether the Columns layout shows it: work only, so not the tickets not yet promoted and not the closed; List shows every queue. */
	inColumns: boolean;
}

export interface Choice { id: string; text: string }

/** A drop-down the mod draws: `chosen` is a choice's id, `default` the id that clears it. */
export interface Filter {
	id: "scope" | "assignee" | "label";
	name: string;
	chosen: string;
	text: string;
	default: string;
	set: boolean;
	choices: Choice[];
}

export interface Board {
	label: string;
	/** The folder the mod watches, and the ticket file in it: the folder also holds the controllers' omp sessions, whose changes are not the board's. */
	watch: string;
	watchFile: string;
	filters: Filter[];
	queues: Queue[];
	multiRepo: boolean;
	empty?: string;
}

/** A note is drawn as a comment with its badge; a log entry as an event, one line in `logLine`'s words with a dot of its tone. */
export type Entry = { kind: EntryKind; author: string; when: string; ago: string } & (
	| { style: "comment"; badge: Badge; body: string }
	| { style: "event"; tone: Tone; text: string }
);

export interface Fact { label: string; value: string; tone?: Tone; ticket?: number; url?: string }

export interface Page {
	id: number;
	title: string;
	badge: Badge;
	repo: string;
	branch?: string;
	/** An `https:` URL, as `Row.pull`. */
	pull?: string;
	facts: Fact[];
	/** Every label it has, by name. */
	labels: Chip[];
	under: { id: number; title: string; badge: Badge }[];
	body: string;
	timeline: Entry[];
}

export interface BoardQuery { scope?: string; assignee?: string; label?: string; find?: string }

type Scope = { kind: "tower" } | { kind: "repo"; key: string; label: string } | { kind: "all" };

type RepoLabel = { key: string; label: string };

/** The places a board can show: the tower's own ("this tower") and every place that has a ticket. */
interface Places { towerRepos: RepoLabel[]; ticketRepos: RepoLabel[] }

const FOLDER_PREFIX = folderKey("");

// A repository's key is its git common dir, `<main checkout>/.git`, shown as the folder that holds the checkout; a folder place's key is `folder:<folder>`, shown as the folder.
const folderOf = (key: string): string => (key.startsWith(FOLDER_PREFIX) ? key.slice(FOLDER_PREFIX.length) : path.dirname(path.dirname(key)));

/** `repo` as it shows among `repos`: a label that another repository has too is followed by the folder holding the main checkout, so the rows differ. */
const labelAmong = ({ key, label }: RepoLabel, repos: RepoLabel[]): RepoLabel => ({ key, label: repos.some(other => other.key !== key && other.label === label) ? `${label} (${folderOf(key)})` : label });

const scopeRepos = (scope: Scope, places: Places): RepoLabel[] => {
	if (scope.kind === "repo") return [labelAmong(scope, places.ticketRepos)];
	const repos = scope.kind === "tower" ? places.towerRepos : places.ticketRepos;
	return repos.map(repo => labelAmong(repo, repos));
};

interface ScopeRow {
	/** What the row stands for: `tower`, a repository's key or `all`. */
	id: string;
	text: string;
	scope: Scope;
}

const scopeRows = (places: Places): ScopeRow[] => {
	const labels = places.towerRepos.map(repo => repo.label).join(", ");
	return [
		{ id: "tower", text: `this tower (${labels})`, scope: { kind: "tower" } },
		...places.ticketRepos.map((repo): ScopeRow => ({ id: repo.key, text: labelAmong(repo, places.ticketRepos).label, scope: { kind: "repo", key: repo.key, label: repo.label } })),
		{ id: "all", text: "every repository", scope: { kind: "all" } },
	];
};

export const NO_TICKETS_ANYWHERE = "no repository has tickets yet";

/** What each open state means, for the hover on its queue and on its pill. */
const STATE_ABOUT: Record<Exclude<TicketState, "closed">, string> = {
	new: "Filed, not in the queue yet",
	ready: "In the queue, in the order flights take them",
	claimed: "Claimed by a flight",
	blocked: "Blocked while held by a flight",
	done: "Reported done by its flight; the controller closes it or sends it back",
};
const QUEUES: { id: QueueId; name: string; about: string; empty: string; inColumns: boolean }[] = [
	{ id: "new", name: "New", about: STATE_ABOUT.new, empty: "No new tickets.", inColumns: false },
	{ id: "ready", name: "Ready", about: STATE_ABOUT.ready, empty: "No ready tickets.", inColumns: true },
	{ id: "progress", name: "In progress", about: STATE_ABOUT.claimed, empty: "Nothing in progress.", inColumns: true },
	{ id: "done", name: "Done", about: STATE_ABOUT.done, empty: "No done tickets.", inColumns: true },
	{ id: "closed", name: "Closed", about: "Merged, dropped, or completed with nothing to merge", empty: "Nothing closed.", inColumns: false },
];

const QUEUE_OF: Record<TicketState, QueueId> = { new: "new", ready: "ready", claimed: "progress", blocked: "progress", done: "done", closed: "closed" };

const badge = (text: string, tone: Tone, about: string): Badge => ({ text, tone, about });

/** Multi-line text, each line scrubbed; the line breaks stay. */
const clean = (text: string): string => text.split("\n").map(scrub).join("\n");

/** `#40` for an `https:` pull request URL that ends in `/pull/<n>`, else `pull request`. */
export const pullText = (pull: string): string => {
	const number = httpsUrl(pull)?.match(/\/pull\/(\d+)$/)?.[1];
	return number === undefined ? "pull request" : `#${number}`;
};

const CLOSED_BADGES: Record<CloseReason, Badge> = {
	merged: badge("merged", "ansi5", "Closed: its work was merged"),
	dropped: badge("dropped", "dim", "Closed without a merge"),
	completed: badge("completed", "done", "Closed: finished with nothing to merge"),
};

function stateBadge({ state, closedAs }: { state: TicketState; closedAs: CloseReason | null }): Badge {
	switch (state) {
		case "new":
			return badge("new", "dim", STATE_ABOUT.new);
		case "ready":
			return badge("ready", "accent", STATE_ABOUT.ready);
		case "claimed":
			return badge("in progress", "working", STATE_ABOUT.claimed);
		case "blocked":
			return badge("blocked", "ansi3", STATE_ABOUT.blocked);
		case "done":
			return badge("done", "done", STATE_ABOUT.done);
		case "closed":
			return CLOSED_BADGES[closedAs ?? "dropped"];
	}
}

const NOTE_BADGE = badge("note", "ansi4", "A note: a controller's or a flight's, or the report a flight wrote when it reported done");

/** The colour of an event's dot; its words are `logLine`'s. */
const LOG_TONES: Record<LogKind, Tone> = { filed: "dim", promoted: "accent", given: "accent", claimed: "working", blocked: "ansi3", "sent back": "accent", released: "ansi3", "let go": "ansi3", done: "done", closed: "ansi5" };

/** A label's colour as the theme's ANSI colour of that name. */
const LABEL_TONES: Record<LabelColour, Tone> = { red: "ansi1", green: "ansi2", yellow: "ansi3", blue: "ansi4", magenta: "ansi5", cyan: "ansi6" };
const chipsOf = (labels: Label[]): Chip[] => labels.map(({ name, colour }) => ({ text: scrub(name), tone: LABEL_TONES[colour] }));

/** Each ticket directly after its parent when the parent is in `list`, the rest in their order. */
function nested(list: ListedTicket[]): { ticket: ListedTicket; depth: 0 | 1 }[] {
	const ids = new Set(list.map(ticket => ticket.id));
	return list
		.filter(ticket => ticket.parent === undefined || !ids.has(ticket.parent))
		.flatMap(top => [{ ticket: top, depth: 0 as const }, ...list.filter(ticket => ticket.parent === top.id).map(ticket => ({ ticket, depth: 1 as const }))]);
}

/**
 * The board of the workspace `tower.space`: the tickets of the chosen scope in five queues. A flight shows only as the holder of a ticket it claimed or reported done (the facet is still called `assignee` in the query and the mod; it is shown as "Held by"): a ticket assigned and not claimed yet has no holder.
 * `watch` is what the mod watches for changes.
 */
function resolveScope(towerRepos: RepoLabel[], ticketRepos: RepoLabel[], query: BoardQuery): { scopes: ScopeRow[]; scope: string; chosen: ScopeRow; repos: RepoLabel[] } {
	const scopes = scopeRows({ towerRepos, ticketRepos });
	const scope = query.scope ?? "tower";
	const chosen = scopes.find(row => row.id === scope);
	if (!chosen) throw new AirportError(`no repository ${scope} has tickets`);
	return { scopes, scope, chosen, repos: scopeRepos(chosen.scope, { towerRepos, ticketRepos }) };
}

function formatBoard(
	tower: Tower,
	{ scopes, scope, chosen, repos }: { scopes: ScopeRow[]; scope: string; chosen: ScopeRow; repos: RepoLabel[] },
	listed: ListedTicket[],
	now: number,
	watch: Pick<Board, "watch" | "watchFile">,
	query: BoardQuery,
): Board {
	const { space } = tower;
	const repoLabels = new Map(repos.map(repo => [repo.key, repo.label]));
	const titles = new Map(listed.map(ticket => [ticket.id, ticket.title]));
	const assigneeOf = (ticket: ListedTicket): string | undefined => (ticket.holder === null ? undefined : scrub(who(ticket.holder, space)));
	const names = [...new Set(listed.flatMap(ticket => assigneeOf(ticket) ?? []))].sort();
	const labelsInScope = [...new Set(listed.flatMap(ticket => ticket.labels?.map(found => found.name) ?? []))].sort();
	// A ready ticket's place in its own place's queue, counted over every ticket listed: the filters hide tickets, they never renumber them.
	const placeCounts = new Map<string, number>();
	const positionTexts = new Map<number, string>();
	for (const ticket of listed) {
		if (ticket.state !== "ready") continue;
		const count = (placeCounts.get(ticket.repo) ?? 0) + 1;
		placeCounts.set(ticket.repo, count);
		positionTexts.set(ticket.id, `#${count} in queue`);
	}

	const assignee = query.assignee || undefined;
	// Folded as the store folds a name, so `Bug` finds `bug`.
	const label = query.label?.trim().toLowerCase() || undefined;
	const find = query.find?.trim() || undefined;
	const needle = find?.toLowerCase();
	const kept = listed.filter(
		ticket =>
			(assignee === undefined || (assignee === "-" ? ticket.holder === null : assigneeOf(ticket) === assignee)) &&
			(label === undefined || ticket.labels?.some(found => found.name === label) === true) &&
			(needle === undefined || `#${ticket.id} ${ticket.title}`.toLowerCase().includes(needle)),
	);

	const lists: Record<QueueId, ListedTicket[]> = { new: [], ready: [], progress: [], done: [], closed: [] };
	for (const ticket of kept) lists[QUEUE_OF[ticket.state]].push(ticket);
	// Array.prototype.sort is stable: tickets that tie keep the order `list` gave them.
	lists.progress.sort((a, b) => {
		const [first, second] = [a, b].map(ticket => who(ticket.holder ?? "", space));
		return first < second ? -1 : first > second ? 1 : 0;
	});
	lists.done.sort((a, b) => b.latest.at - a.latest.at);
	lists.closed.sort((a, b) => b.latest.at - a.latest.at);

	const row = ({ id, title, state, holder, branch, pull, parent, under, openAfter, labels, latest, repo, repoLabel, closedAs }: ListedTicket, depth: 0 | 1): Row => {
		const link = httpsUrl(pull);
		return {
			id,
			title: scrub(title),
			badge: stateBadge({ state, closedAs }),
			repo: scrub(repoLabels.get(repo) ?? repoLabel),
			assignee: holder === null ? undefined : scrub(holderText(holder, space, tower.flights)),
			branch: branch === null ? undefined : scrub(branch),
			pull: link,
			pullText: link === undefined ? undefined : pullText(link),
			parent,
			parentText: depth === 0 && parent !== undefined ? `under #${parent} ${scrub(titles.get(parent) ?? "")}` : undefined,
			depth,
			underText: under === undefined ? undefined : `${under.closed}/${under.all} under it closed`,
			afterText: openAfter === undefined ? undefined : waitsForText(openAfter),
			labels:
				labels === undefined
					? undefined
					: [...chipsOf(labels.slice(0, SHOWN)), ...(labels.length > SHOWN ? [{ text: moreText(labels.length - SHOWN), tone: "dim" as const }] : [])],
			positionText: positionTexts.get(id),
			ago: ago(latest.at, now),
			latest: latest.type === "note" ? `note by ${scrub(who(latest.author, space))}` : scrub(logLine(latest, author => who(author, space))),
		};
	};

	const scopeChoices = scopes.map(({ id, text }) => ({ id, text: scrub(text) }));
	const assigneeChoices = [{ id: "", text: "anyone" }, { id: "-", text: "nobody" }, ...names.map(name => ({ id: name, text: name }))];
	const assigneeChosen = assignee ?? "";
	const labelChoices = [{ id: "", text: "any" }, ...labelsInScope.map(name => ({ id: name, text: scrub(name) }))];
	const labelChosen = label ?? "";
	return {
		label: scrub(tower.label),
		...watch,
		filters: [
			{ id: "scope", name: "Place", chosen: scope, text: scrub(chosen.text), default: "tower", set: scope !== "tower", choices: scopeChoices },
			{
				id: "assignee",
				name: "Held by",
				chosen: assigneeChosen,
				// A name no ticket in scope has is not among the choices; it shows as typed.
				text: assigneeChoices.find(choice => choice.id === assigneeChosen)?.text ?? assigneeChosen,
				default: "",
				set: assigneeChosen !== "",
				choices: assigneeChoices,
			},
			{
				id: "label",
				name: "Label",
				chosen: labelChosen,
				// A label chosen before the place changed, that no ticket in scope has, stays chosen and shows by its name (folded, as the store keeps it).
				text: labelChoices.find(choice => choice.id === labelChosen)?.text ?? scrub(labelChosen),
				default: "",
				set: labelChosen !== "",
				choices: labelChoices,
			},
		],
		queues: QUEUES.map(queue => ({ ...queue, count: lists[queue.id].length, rows: nested(lists[queue.id]).map(({ ticket, depth }) => row(ticket, depth)) })),
		multiRepo: repos.length > 1,
		// The tower's own place is always in its scope, so only every repository can have none.
		empty: repos.length > 0 ? undefined : NO_TICKETS_ANYWHERE,
	};
}

/**
 * The board of the workspace `tower.space`: the tickets of the chosen scope in five queues. A flight shows only as the holder of a ticket it claimed or reported done (the facet is still called `assignee` in the query and the mod; it is shown as "Held by"): a ticket assigned and not claimed yet has no holder.
 * `watch` is what the mod watches for changes.
 */
export function buildBoard(tickets: Tickets, tower: Tower, now: number, watch: Pick<Board, "watch" | "watchFile">, query: BoardQuery = {}): Board {
	const resolved = resolveScope(towerPlaces(tower, tickets), tickets.repos(), query);
	const listed = tickets.list(resolved.repos.map(repo => repo.key));
	return formatBoard(tower, resolved, listed, now, watch, query);
}

function entryOf(entry: Note | LogEntry, space: string | undefined, now: number): Entry {
	const at = { kind: entry.type === "note" ? ("note" as const) : entry.kind, author: scrub(who(entry.author, space)), when: stamp(entry.at), ago: ago(entry.at, now) };
	if (entry.type === "note") {
		return { ...at, style: "comment", badge: NOTE_BADGE, body: clean(entry.body) };
	}
	return { ...at, style: "event", tone: LOG_TONES[entry.kind], text: scrub(logLine(entry, author => who(author, space))) };
}

function formatPage(
	ticket: ReturnType<Tickets["get"]>,
	children: readonly ReturnType<Tickets["get"]>[],
	space: string | undefined,
	now: number,
	flights: readonly TitledFlight[],
): Page {
	const entries = timeline(ticket);
	const branch = ticket.branch === null ? undefined : scrub(ticket.branch);
	const pull = httpsUrl(ticket.pull);
	const facts: Fact[] = [];
	if (ticket.holder !== null) facts.push({ label: "Held by", value: scrub(holderText(ticket.holder, space, flights)) });
	if (branch !== undefined) facts.push({ label: "Branch", value: branch });
	// A pull request that is no link still shows, as the text an agent wrote.
	if (ticket.pull !== null) facts.push({ label: "Pull request", value: pull === undefined ? scrub(ticket.pull) : pullText(pull), url: pull });
	if (ticket.above) facts.push({ label: "Under", value: scrub(`#${ticket.above.id} ${ticket.above.title}`), ticket: ticket.above.id });
	// One fact per ticket it waits for, its state in words: a fact that links a ticket is drawn in the link's colour, never in a state's.
	for (const waited of ticket.after) facts.push({ label: "Waits for", value: scrub(`#${waited.id} ${waited.title} (${stateBadge(waited).text})`), ticket: waited.id });
	facts.push({ label: "Filed by", value: scrub(who(ticket.filedBy, space)) }, { label: "Filed", value: stamp(ticket.created) }, { label: "Last entry", value: stamp(entries.at(-1)!.at) });
	if (ticket.closedAs !== null) facts.push({ label: "Closed as", value: ticket.closedAs, tone: CLOSED_BADGES[ticket.closedAs].tone });
	return {
		id: ticket.id,
		title: scrub(ticket.title),
		badge: stateBadge(ticket),
		repo: scrub(ticket.repoLabel),
		branch,
		pull,
		facts,
		labels: chipsOf(ticket.labels),
		// A child's badge needs how it closed, which `children` does not carry.
		under: children.map(kid => ({ id: kid.id, title: scrub(kid.title), badge: stateBadge(kid) })),
		body: clean(ticket.body),
		timeline: entries.map(entry => entryOf(entry, space, now)),
	};
}

/** The page of ticket `id`; `space` is the workspace whose controller and flights are named short, absent when names show whole. */
export function buildPage(tickets: Tickets, id: number, space: string | undefined, now: number, flights: readonly TitledFlight[] = []): Page {
	const ticket = tickets.get(id);
	const children = ticket.children.map(({ id: child }) => tickets.get(child));
	return formatPage(ticket, children, space, now, flights);
}

/** `airport board`: the board's JSON. It reads no terminal list and changes no ticket. */
export async function boardJson(ctx: Context, space: string, query: BoardQuery): Promise<string> {
	const store = openProgramStore(ctx);
	try {
		const tower = await store.loadTower(space);
		if (!tower) throw new AirportError("this workspace has no tower yet");
		let towerRepos: RepoLabel[];
		if (store.mode === "server") {
			towerRepos = [placeOf(tower)];
		} else {
			const places = reposOf(tower, await store.placesFiledBy(space, controllerName(space)));
			towerRepos = shownPlaces(tower, places, await store.listTickets(space, places.map(repo => repo.key), OPEN_STATES));
		}
		const ticketRepos = await store.ticketRepos(space);
		const resolved = resolveScope(towerRepos, ticketRepos, query);
		const listed = await store.listTickets(space, resolved.repos.map(repo => repo.key));
		return JSON.stringify(formatBoard(tower, resolved, listed, ctx.now(), store.boardWatch(), query));
	} catch (error) {
		throw error instanceof TicketError ? new AirportError(error.message) : error;
	} finally {
		store.dispose();
	}
}

/** `airport ticket <n> --json`: the page's JSON. It reads no terminal list. */
export async function pageJson(ctx: Context, id: number, space: string | undefined): Promise<string> {
	const store = openProgramStore(ctx);
	try {
		const ticket = await store.getTicket(space, id);
		const children = await Promise.all(ticket.children.map(({ id: child }) => store.getTicket(space, child)));
		const flights = space ? ((await store.loadTower(space).catch(error => { if (!(error instanceof AirportError)) throw error; return undefined; }))?.flights ?? []) : [];
		return JSON.stringify(formatPage(ticket, children, space, ctx.now(), flights));
	} catch (error) {
		throw error instanceof TicketError ? new AirportError(error.message) : error;
	} finally {
		store.dispose();
	}
}
