import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { wakeName } from "../../../core/store/deliveries.ts";
import { type Fixture, staffed, wakeFiles } from "../../../testing/world.ts";
import { inboxCommand } from "../../inbox/commands.ts";
import { type Inbox, inboxFile, inboxWake, openInbox } from "../../../core/store/inbox/store.ts";

const MINUTE = 60_000;
const REFUSAL = "the inbox's commands write as the user";

interface Row {
	id: number;
	subject: string;
	labels: string[];
	count: number;
	unread: number;
	waits: boolean;
	newest: { author: string; preview: string; ago: string };
}
/** What `list` prints. */
interface Listing {
	v: number;
	space: string;
	label: string;
	watch: string;
	watchFile: string;
	unread: number;
	unreadThreads: number;
	newestUnread: number;
	threads: Row[];
}
/** A message or a marker of a thread: the fields of the other kind are absent. */
interface Item {
	kind: "message" | "moved";
	id?: number;
	author?: string;
	text?: string;
	ago?: string;
	unread?: boolean;
	ask?: string;
	sentNow?: boolean;
	seenByOther?: boolean;
	movedFrom?: { thread: number; subject: string };
	message?: number;
	to?: { id: number; subject: string };
}
/** What `thread` prints. */
interface Shown {
	v: number;
	id: number;
	subject: string;
	labels: string[];
	waits: boolean;
	archived: boolean;
	newest: number;
	items: Item[];
}
/** What `write`, `move` and `set` print: `message` only from `write`. */
interface Made {
	thread: number;
	message: number;
}

/** Runs `airport inbox <argv>` as a person and parses its JSON, which is a `T`. */
const run = <T>(f: Fixture, ...argv: string[]): T => JSON.parse(inboxCommand(f.ctx, argv));
/** Runs `fn` on the store the commands read, open for that call only. */
const store = <T>(f: Fixture, fn: (box: Inbox) => T): T => {
	const box = openInbox(inboxFile(f.state));
	try {
		return fn(box);
	} finally {
		box.dispose();
	}
};
/** The controller's message in tower sp1: to `thread`, else a new thread of `subject`. */
const controller = (box: Inbox, text: string, at: number, { thread, subject = "Topic", ask }: { thread?: number; subject?: string; ask?: boolean } = {}) =>
	box.write({ space: "sp1", author: "controller", text, thread, subject: thread === undefined ? subject : undefined, ask }, at);
const subjectsOf = (list: Listing): string[] => list.threads.map(row => row.subject);

/** A thread with an ask the user answered (send now, read by the controller), a later message, and a message moved out to a thread of its own. */
const release = (f: Fixture) => {
	const now = f.ctx.now();
	return store(f, box => {
		const first = controller(box, "Which branch?", now - 5 * MINUTE, { subject: "Release", ask: true });
		const reply = box.write({ space: "sp1", author: "user", thread: first.thread, text: "main", sentNow: true }, now - 4 * MINUTE);
		const later = controller(box, "Cut it.", now - 2 * MINUTE, { thread: first.thread });
		const docs = controller(box, "Separately: the docs.", now - MINUTE, { thread: first.thread });
		box.see("sp1", [reply.message], "controller");
		return { first, reply, later, docs, out: box.move("sp1", docs.message, "Docs", "controller", now - 30_000) };
	});
};

describe("airport inbox list", () => {
	test("prints the tower's threads, waiting first, with unread counts, the newest message and the paths to watch, and no other tower's", async () => {
		const f = await staffed();
		const now = f.ctx.now();
		const { asked, noted, rolled } = store(f, box => {
			const asked = controller(box, "Which branch should I cut?\nI can do main or next.", now - 3 * MINUTE, { subject: "Branch?", ask: true });
			const noted = controller(box, "Deployed.", now - 2 * MINUTE, { subject: "FYI" });
			const rolled = controller(box, "Rolled out.", now - 90_000, { thread: noted.thread });
			box.write({ space: "sp1", author: "user", thread: noted.thread, text: "Thanks" }, now - MINUTE);
			box.write({ space: "sp2", author: "controller", subject: "Another tower", text: "x" }, now);
			return { asked, noted, rolled };
		});
		const home = fs.realpathSync(f.state);
		// The newest unread message is not the newest message: the user's own is.
		expect(run<Listing>(f, "list", "sp1")).toEqual({
			v: 1,
			space: "sp1",
			label: "alpha",
			watch: home,
			watchFile: path.join(home, "threads.db"),
			unread: 3,
			unreadThreads: 2,
			newestUnread: rolled.message,
			threads: [
				{ id: asked.thread, subject: "Branch?", labels: [], count: 1, unread: 1, waits: true, newest: { author: "controller", preview: "Which branch should I cut?", ago: "3m" } },
				{ id: noted.thread, subject: "FYI", labels: [], count: 3, unread: 2, waits: false, newest: { author: "user", preview: "Thanks", ago: "1m" } },
			],
		});
	});

	/** A thread the user has read and archived, and an open one. */
	const archivedAndOpen = (f: Fixture): void =>
		store(f, box => {
			const done = controller(box, "done", 1, { subject: "Done" });
			box.see("sp1", [done.message], "user");
			box.set("sp1", done.thread, { archive: done.message });
			controller(box, "open", 2, { subject: "Open" });
		});

	test("--archived shows the archived threads and the plain list the others", async () => {
		const f = await staffed();
		archivedAndOpen(f);
		expect([subjectsOf(run<Listing>(f, "list", "sp1", "--archived")), subjectsOf(run<Listing>(f, "list", "sp1"))]).toEqual([["Done"], ["Open"]]);
	});

	test("the unread totals are the tower's, whatever listing is shown", async () => {
		const f = await staffed();
		archivedAndOpen(f);
		expect(run<Listing>(f, "list", "sp1", "--archived")).toMatchObject({ unread: 1, unreadThreads: 1 });
	});

	test("subjects, previews and text come out scrubbed of bidirectional controls", async () => {
		const f = await staffed();
		const { thread } = store(f, box => controller(box, "Look\u202e at this\tnow\nsecond\u202e", 1, { subject: "Bidi\u202e subject" }));
		const row = run<Listing>(f, "list", "sp1").threads[0];
		expect([row.subject, row.newest.preview]).toEqual(["Bidi\ufffd subject", "Look\ufffd at this now"]);
		expect(run<Shown>(f, "thread", "sp1", String(thread)).items[0].text).toBe("Look\ufffd at this now\nsecond\ufffd");
	});
});

describe("airport inbox thread", () => {
	test("prints the messages and a marker where one moved out, in id order, with what each shows of unread, ask, send now and whether the controller read it", async () => {
		const f = await staffed();
		const { first, reply, later, docs, out } = release(f);
		const shown = run<Shown>(f, "thread", "sp1", String(first.thread));
		expect(shown).toMatchObject({ v: 1, id: first.thread, subject: "Release", labels: [], waits: false, archived: false, newest: later.message });
		expect(shown.items).toEqual([
			{ kind: "message", id: first.message, author: "controller", text: "Which branch?", ago: "5m", unread: true, ask: "answered", sentNow: false, seenByOther: false },
			{ kind: "message", id: reply.message, author: "user", text: "main", ago: "4m", unread: false, ask: "none", sentNow: true, seenByOther: true },
			{ kind: "message", id: later.message, author: "controller", text: "Cut it.", ago: "2m", unread: true, ask: "none", sentNow: false, seenByOther: false },
			{ kind: "moved", message: docs.message, to: { id: out, subject: "Docs" } },
		]);
	});

	test("says whether the thread is archived: through its newest message, and no longer once a newer one comes", async () => {
		const f = await staffed();
		const done = store(f, box => {
			const made = controller(box, "done", f.ctx.now() - MINUTE, { subject: "Done" });
			box.see("sp1", [made.message], "user");
			box.set("sp1", made.thread, { archive: made.message });
			return made;
		});
		expect(run<Shown>(f, "thread", "sp1", String(done.thread)).archived).toBe(true);

		store(f, box => controller(box, "one more", f.ctx.now(), { thread: done.thread }));
		expect(run<Shown>(f, "thread", "sp1", String(done.thread)).archived).toBe(false);
	});

	test("a thread with an ask that waits is not archived for the user, even when the controller archived it", async () => {
		const f = await staffed();
		const asked = store(f, box => {
			const made = controller(box, "main or next?", f.ctx.now() - MINUTE, { subject: "Branch?", ask: true });
			box.see("sp1", [made.message], "user");
			box.set("sp1", made.thread, { archive: made.message });
			return made;
		});
		expect(run<Shown>(f, "thread", "sp1", String(asked.thread))).toMatchObject({ waits: true, archived: false, items: [{ ask: "waits" }] });
	});

	test("a message moved in shows where it came from", async () => {
		const f = await staffed();
		const { first, docs, out } = release(f);
		expect(run<Shown>(f, "thread", "sp1", String(out)).items).toMatchObject([{ kind: "message", id: docs.message, text: "Separately: the docs.", movedFrom: { thread: first.thread, subject: "Release" } }]);
	});

	test("--seen marks what it shows as seen by the user, and what it showed as unread was unread before", async () => {
		const f = await staffed();
		const { first } = release(f);
		const unread = (...flags: string[]): boolean[] => run<Shown>(f, "thread", "sp1", String(first.thread), ...flags).items.flatMap(item => (item.unread === undefined ? [] : [item.unread]));
		const counts = (): number[] => run<Listing>(f, "list", "sp1").threads.filter(row => row.subject === "Release").map(row => row.unread);
		expect([unread("--seen"), unread(), counts()]).toEqual([[true, false, true], [false, false, false], [0]]);
	});

	test("--seen says the thread is archived when reading the controller's last message is what puts it away", async () => {
		const f = await staffed();
		const done = store(f, box => {
			const made = controller(box, "Shipped.", f.ctx.now() - MINUTE, { subject: "Done" });
			box.archive("sp1", made.thread);
			return made;
		});
		const archived = (...flags: string[]): boolean => run<Shown>(f, "thread", "sp1", String(done.thread), ...flags).archived;
		expect([archived(), archived("--seen"), archived()]).toEqual([false, true, true]);
	});
});

describe("airport inbox write", () => {
	test("adds the user's message to a thread, answers its asks and touches the wake file of the tower's controller", async () => {
		const f = await staffed();
		const { thread, message } = store(f, box => controller(box, "main or next?", f.ctx.now() - MINUTE, { ask: true }));
		const made = run<Made>(f, "write", "sp1", "--thread", String(thread), "--text", "main");
		expect(wakeFiles(f)).toEqual([wakeName(inboxWake("sp1"))]);
		expect(store(f, box => box.read("sp1", thread, "user").messages.map(each => [each.id, each.author, each.text, each.sentNow, each.ask]))).toEqual([[message, "controller", "main or next?", false, "answered"], [made.message, "user", "main", false, "none"]]);
	});

	test("--send-now flags the message as sent now, and a text that looks like an option is taken whole", async () => {
		const f = await staffed();
		const { thread } = store(f, box => controller(box, "main or next?", f.ctx.now() - MINUTE));
		const made = run<Made>(f, "write", "sp1", "--thread", String(thread), "--text", "main --send-now", "--send-now");
		expect(store(f, box => box.read("sp1", thread, "user").messages.at(-1))).toMatchObject({ id: made.message, text: "main --send-now", sentNow: true });
	});

	test("with a subject starts a thread, scrubbing the user's text", async () => {
		const f = await staffed();
		const made = run<Made>(f, "write", "sp1", "--subject", "New  topic", "--text", "hello\r\nthere\u0007");
		expect(store(f, box => [box.read("sp1", made.thread, "user").subject, box.read("sp1", made.thread, "user").messages[0].text])).toEqual(["New topic", "hello\nthere\ufffd"]);
	});
});

describe("airport inbox move and set", () => {
	test("move makes a thread of its own for the message, written as the user, and the thread it left keeps a marker", async () => {
		const f = await staffed();
		const { first, later, docs } = release(f);
		const { thread } = run<Made>(f, "move", "sp1", String(later.message), "--subject", "Cut it");
		expect(store(f, box => [box.read("sp1", thread, "user").messages.map(message => message.id), box.read("sp1", thread, "user").messages[0].movedFrom?.by, box.read("sp1", first.thread, "user").moved.map(move => [move.message, move.by])])).toEqual([[later.message], "user", [[docs.message, "controller"], [later.message, "user"]]]);
	});

	test.each<[string, string, string[]]>([
		["upper case", "Bug,review", ["bug", "review"]],
		["an empty entry", "a,,b", ["a", "b"]],
		["a blank entry and spaces", " b , ,a-1", ["a-1", "b"]],
		["an empty value", "", []],
	])("set --labels with %s replaces the labels, lower case, and drops empty entries", async (_case, given, labels) => {
		const f = await staffed();
		const { thread } = store(f, box => {
			const made = controller(box, "x", 1);
			box.set("sp1", made.thread, { labels: ["old"] });
			return made;
		});
		run(f, "set", "sp1", String(thread), "--labels", given);
		expect(run<Listing>(f, "list", "sp1").threads[0].labels).toEqual(labels);
	});

	test("set --archive hides the thread only through its newest message, and --unarchive brings it back", async () => {
		const f = await staffed();
		const { thread, first, newer } = store(f, box => {
			const first = controller(box, "x", 1);
			const newer = controller(box, "newer", 2, { thread: first.thread });
			box.see("sp1", [first.message, newer.message], "user");
			return { thread: first.thread, first: first.message, newer: newer.message };
		});
		const subjects = (): string[] => subjectsOf(run<Listing>(f, "list", "sp1"));
		run(f, "set", "sp1", String(thread), "--archive", String(first));
		const stale = subjects();
		run(f, "set", "sp1", String(thread), "--archive", String(newer));
		const hidden = subjects();
		run(f, "set", "sp1", String(thread), "--unarchive");
		expect([stale, hidden, subjects()]).toEqual([["Topic"], [], ["Topic"]]);
	});
});

describe("airport inbox refusals", () => {
	const ARGV = [["list", "sp1"], ["thread", "sp1", "1"], ["write", "sp1", "--text", "x"], ["move", "sp1", "1", "--subject", "S"], ["set", "sp1", "1", "--labels", "a"]];
	test.each(ARGV.flatMap(argv => ["AIRPORT_ROLE", "OMPCODE"].map((variable): [string, string, string[]] => [`${argv[0]} with ${variable} set`, variable, argv])))("%s is refused and changes nothing", async (_case, variable, argv) => {
		const f = await staffed();
		const { thread } = store(f, box => controller(box, "one", 1));
		store(f, box => controller(box, "two", 2, { thread }));
		expect(() => inboxCommand({ ...f.ctx, env: { [variable]: "1" } }, argv)).toThrow(REFUSAL);
		expect([store(f, box => box.read("sp1", thread, "user").messages.length), wakeFiles(f)]).toEqual([2, []]);
	});

	test.each<[string, string[], string]>([
		["no command", [], "inbox needs list or thread or write or move or set"],
		["a command named like a property of every object", ["constructor", "sp1"], "inbox needs list or thread or write or move or set"],
		["no workspace", ["list"], "inbox list needs <space id>"],
		["a workspace id that names a path", ["list", "../x"], "not a local workspace id: ../x"],
		["a workspace with no tower", ["list", "sp9"], "no tower for workspace sp9"],
		["a thread that is not there", ["thread", "sp1", "99"], "no thread 99"],
		["a thread that is no number", ["thread", "sp1", "abc"], "thread needs a whole number from 1"],
		["a message that is not there", ["move", "sp1", "99", "--subject", "S"], "no message 99"],
		["a write with no text", ["write", "sp1"], "inbox write needs --text"],
		["the old name of send now", ["write", "sp1", "--text", "x", "--now"], "inbox write: unknown option --now"],
		["an option with no value", ["write", "sp1", "--text"], "--text needs a value"],
		["a set that changes nothing", ["set", "sp1", "1"], "inbox set needs --labels, --archive or --unarchive"],
	])("%s is refused in words that name it", async (_case, argv, message) => {
		const f = await staffed();
		expect(() => inboxCommand(f.ctx, argv)).toThrow(message);
	});
});
