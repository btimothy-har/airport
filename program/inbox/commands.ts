/**
 * The person's side of the inbox: `airport inbox list|thread|write|move|set <space id> ...`, run in a terminal of the person's own (the
 * panel runs them too). Each prints JSON and is refused where an agent runs; `write`, `move` and `set` write as the user. They read no terminal list.
 */
import * as fs from "node:fs";
import { touchWake } from "../../core/store/deliveries.ts";
import { refuseAsAgent } from "../flights/guards.ts";
import type { Context } from "../../core/host/run.ts";
import { AirportError, load, paths } from "../../core/store/store.ts";
import { ago, scrub } from "../../core/format/text.ts";
import { type Inbox, InboxError, inboxFile, inboxWake, type Message, openInbox } from "../../core/store/inbox/store.ts";

/** The JSON's version: the panel shows "Close this pane and run airport open inbox" when it meets another, as a pane left open across an upgrade keeps the old script. */
const VERSION = 1;
const PREVIEW = 100;

interface Call {
	ctx: Context;
	box: Inbox;
	space: string;
	label: string;
	/** The second positional argument: a thread's or a message's number, as the person typed it. */
	target: string;
	values: Map<string, string>;
	flags: Set<string>;
}

function numberOf(text: string, what: string): number {
	const value = Number(text);
	if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < 1) throw new AirportError(`${what} needs a whole number from 1`);
	return value;
}

/** Every line scrubbed: an agent wrote the text, and an escape sequence or a bidirectional control would act on a terminal or reorder what is shown. */
const clean = (text: string): string => text.split("\n").map(scrub).join("\n");
const preview = (text: string): string => {
	const line = [...scrub(text.split("\n")[0])];
	return line.length > PREVIEW ? `${line.slice(0, PREVIEW - 1).join("")}…` : line.join("");
};

function list({ ctx, box, space, label, flags }: Call): string {
	// Watched by its real path, so the paths Herdr reports under it start with `watchFile` whatever link (`/tmp`) leads to it.
	const home = fs.realpathSync(ctx.home);
	const threads = box.list(space, "user", { show: flags.has("--archived") ? "archived" : "inbox" }).map(row => ({
		id: row.id,
		subject: scrub(row.subject),
		labels: row.labels,
		count: row.count,
		unread: row.unreadForUser,
		waits: row.waits,
		newest: { author: row.last.author, preview: preview(row.last.text), ago: ago(row.last.at, ctx.now()) },
	}));
	// The tower's totals, whatever listing is shown: the panel draws them and sums nothing.
	const unread = box.unread(space, "user");
	const newestUnread = Math.max(0, ...unread.map(each => each.id));
	const unreadThreads = new Set(unread.map(each => each.thread)).size;
	return JSON.stringify({ v: VERSION, space, label: scrub(label), watch: home, watchFile: inboxFile(home), unread: unread.length, unreadThreads, newestUnread, threads });
}

const messageItem = (message: Message, now: number) => ({
	kind: "message" as const,
	id: message.id,
	author: message.author,
	text: clean(message.text),
	ago: ago(message.at, now),
	// The user has not read a message of the controller's; a message of the user's has been read by the controller.
	unread: message.author === "controller" && !message.seen,
	ask: message.ask,
	sentNow: message.sentNow,
	seenByOther: message.author === "user" && message.seen,
	...(message.movedFrom && { movedFrom: { thread: message.movedFrom.thread, subject: scrub(message.movedFrom.subject) } }),
});

/** The thread's messages and, where one moved out, a marker, in id order, and whether the store counts it archived (the panel must not work that out). `--seen` marks every message shown as seen after reading them, so what shows as unread was unread. */
function thread({ ctx, box, space, target, flags }: Call): string {
	const view = box.read(space, numberOf(target, "thread"), "user");
	const now = ctx.now();
	const moved = view.moved.map(move => ({ place: move.message, item: { kind: "moved" as const, message: move.message, to: { id: move.to.thread, subject: scrub(move.to.subject) } } }));
	const items = [...view.messages.map(message => ({ place: message.id, item: messageItem(message, now) })), ...moved].sort((a, b) => a.place - b.place).map(({ item }) => item);
	const seen = flags.has("--seen");
	if (seen) box.see(space, view.messages.map(message => message.id), "user");
	// Reading the controller's last message can be what puts the thread away, so the state is read after the marking.
	const archived = seen ? box.read(space, view.id, "user").archived : view.archived;
	return JSON.stringify({ v: VERSION, id: view.id, subject: scrub(view.subject), labels: view.labels, waits: view.waits, archived, newest: view.messages.at(-1)!.id, items });
}

function write({ ctx, box, space, values, flags }: Call): string {
	const given = values.get("--thread");
	const made = box.write({ space, author: "user", text: values.get("--text")!, thread: given === undefined ? undefined : numberOf(given, "--thread"), subject: values.get("--subject"), sentNow: flags.has("--send-now") }, ctx.now());
	// After the commit, so a controller woken by it finds the message.
	touchWake(ctx.home, inboxWake(space), ctx.now());
	return JSON.stringify(made);
}

const move = ({ ctx, box, space, target, values }: Call): string => JSON.stringify({ thread: box.move(space, numberOf(target, "message"), values.get("--subject")!, "user", ctx.now()) });

function set({ box, space, target, values, flags }: Call): string {
	const labels = values.get("--labels");
	const archive = values.get("--archive");
	if (labels === undefined && archive === undefined && !flags.has("--unarchive")) throw new AirportError("inbox set needs --labels, --archive or --unarchive");
	if (archive !== undefined && flags.has("--unarchive")) throw new AirportError("inbox set takes --archive or --unarchive, not both");
	const id = numberOf(target, "thread");
	// The label box of the panel is passed as it is: an entry empty after trimming is dropped here, the store trims the rest.
	box.set(space, id, { labels: labels?.split(",").filter(entry => entry.trim() !== ""), archive: archive !== undefined ? numberOf(archive, "--archive") : flags.has("--unarchive") ? 0 : undefined });
	return JSON.stringify({ thread: id });
}

interface Command {
	/** The positional arguments, the workspace id first. */
	words: string[];
	valued: string[];
	flags: string[];
	/** The options that must be given. */
	required?: string[];
	run: (call: Call) => string;
}
const COMMANDS: Record<string, Command> = {
	list: { words: ["space id"], valued: [], flags: ["--archived"], run: list },
	thread: { words: ["space id", "thread"], valued: [], flags: ["--seen"], run: thread },
	write: { words: ["space id"], valued: ["--text", "--thread", "--subject"], flags: ["--send-now"], required: ["--text"], run: write },
	move: { words: ["space id", "message"], valued: ["--subject"], flags: [], required: ["--subject"], run: move },
	set: { words: ["space id", "thread"], valued: ["--labels", "--archive"], flags: ["--unarchive"], run: set },
};

/** The arguments after the command: an option's value is taken whole, so text that looks like an option (`--text --send-now`) is never read as one. */
function parse(name: string, command: Command, rest: string[]): { words: string[]; values: Map<string, string>; flags: Set<string> } {
	const words: string[] = [];
	const values = new Map<string, string>();
	const flags = new Set<string>();
	for (let at = 0; at < rest.length; at++) {
		const arg = rest[at];
		if (!arg.startsWith("--")) words.push(arg);
		else if (command.valued.includes(arg)) {
			if (at + 1 >= rest.length) throw new AirportError(`${arg} needs a value`);
			values.set(arg, rest[++at]);
		} else if (command.flags.includes(arg)) flags.add(arg);
		else throw new AirportError(`inbox ${name}: unknown option ${arg}`);
	}
	if (words.length !== command.words.length) throw new AirportError(`inbox ${name} needs ${command.words.map(word => `<${word}>`).join(" ")}`);
	for (const option of command.required ?? []) if (!values.has(option)) throw new AirportError(`inbox ${name} needs ${option}`);
	return { words, values, flags };
}

/** `argv` is what follows `inbox`: the command, the workspace id, then its arguments. Refused where an airport session or an omp agent's shell runs it. */
export function inboxCommand(ctx: Context, argv: string[]): string {
	refuseAsAgent(ctx, "the inbox's commands write as the user: the controller writes to it with its inbox tool");
	const [name, ...rest] = argv;
	// Not `COMMANDS[name]` alone: `constructor` and the like are properties of every object.
	if (name === undefined || !Object.hasOwn(COMMANDS, name)) throw new AirportError(`inbox needs ${Object.keys(COMMANDS).join(" or ")}`);
	const command = COMMANDS[name];
	const { words, values, flags } = parse(name, command, rest);
	const [space, target] = words;
	const tower = load(paths(ctx.home, space));
	if (!tower) throw new AirportError(`no tower for workspace ${space}`);
	try {
		const box = openInbox(inboxFile(ctx.home));
		try {
			return command.run({ ctx, box, space, label: tower.label, target, values, flags });
		} finally {
			box.dispose();
		}
	} catch (error) {
		throw error instanceof InboxError ? new AirportError(error.message) : error;
	}
}
