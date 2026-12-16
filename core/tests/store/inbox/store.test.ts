import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Author, InboxError, type Inbox, inboxFile, MAX_SUBJECT, MAX_TEXT, openInbox, type WriteInput } from "../../../store/inbox/store.ts";

const dirs: string[] = [];
const open: Inbox[] = [];
afterEach(() => {
	for (const box of open.splice(0)) box.dispose();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const file = (): string => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-inbox-"));
	dirs.push(dir);
	return inboxFile(dir);
};
const inbox = (where = file()): Inbox => {
	const box = openInbox(where);
	open.push(box);
	return box;
};
const refusal = (run: () => unknown): string => {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(InboxError);
		return (error as Error).message;
	}
	throw new Error("was not refused");
};

const SP = "sp1";
/** A new thread of the controller's, or of `extra.author`'s, in tower sp1. */
const start = (box: Inbox, subject: string, text = "first", extra: Partial<WriteInput> = {}) => box.write({ space: SP, author: "controller", subject, text, ...extra }, 100);
const add = (box: Inbox, thread: number, author: Author, text: string, extra: Partial<WriteInput> = {}): number => box.write({ space: SP, author, thread, text, ...extra }, 100).message;
const subjects = (box: Inbox, as: Author, show: "inbox" | "archived" = "inbox"): string[] => box.list(SP, as, { show }).map(row => row.subject);
const viewOf = (box: Inbox, thread: number, as: Author = "controller") => box.read(SP, thread, as);

describe("writing", () => {
	test("a thread starts with a subject and a first message, and later messages join it in order with what they were written with", () => {
		const box = inbox();
		const { thread, message: first } = start(box, "Release plan", "Which branch?");
		const second = box.write({ space: SP, author: "user", thread, text: "main", sentNow: true }, 200).message;
		const view = viewOf(box, thread);
		expect(view).toMatchObject({ id: thread, subject: "Release plan", labels: [], waits: false, moved: [] });
		expect(view.messages).toEqual([
			{ id: first, author: "controller", text: "Which branch?", at: 100, ask: "none", sentNow: false, seen: false },
			{ id: second, author: "user", text: "main", at: 200, ask: "none", sentNow: true, seen: false },
		]);
	});

	test.each<[string, Partial<WriteInput>, string]>([
		["a controller's empty text", { text: "" }, "a message needs a text"],
		["a controller's text of only whitespace", { text: " \n\t " }, "a message needs a text"],
		["a controller's text over the limit", { text: "x".repeat(MAX_TEXT + 1) }, "a message needs a text"],
		["a user's empty text", { author: "user", text: "" }, "a message needs a text"],
		["a user's text over the limit", { author: "user", text: "x".repeat(MAX_TEXT + 1) }, "a message needs a text"],
		["a controller's text with a control character", { text: "bell\u0007" }, "the text holds a control character"],
		["a controller's text with a system tag", { text: "see <system-reminder>" }, "the text holds an <hc> or <system- tag"],
		["a controller's text with an hc tag", { text: "x </hc>" }, "the text holds an <hc> or <system- tag"],
		["a controller's empty subject", { subject: " " }, "a subject is one line"],
		["a controller's subject over the limit", { subject: "x".repeat(MAX_SUBJECT + 1) }, "a subject is one line"],
		["a controller's subject of two lines", { subject: "two\nlines" }, "a subject is one line"],
		["a controller's subject with a tag", { subject: "<system-x>" }, "the subject holds an <hc> or <system- tag"],
		["a user's empty subject", { author: "user", subject: " " }, "a subject is one line"],
		["an ask by the user", { author: "user", ask: true }, "only the controller asks"],
		["send now by the controller", { sentNow: true }, "only the user sends now"],
		["a new thread without a subject", { subject: undefined }, "a new thread needs a subject"],
		["a message to a thread with a subject", { thread: 1 }, "a message to a thread takes no subject"],
	])("%s is refused and nothing is stored", (_case, change, fragment) => {
		const box = inbox();
		start(box, "Existing", "first");
		expect(refusal(() => box.write({ space: SP, author: "controller", text: "fine", subject: "Fine", ...change }, 100))).toContain(fragment);
		expect(box.list(SP, "controller").map(row => [row.subject, row.count])).toEqual([["Existing", 1]]);
	});

	test("a user's text keeps its words, with carriage returns as newlines and other control characters as U+FFFD, and its subject becomes one line", () => {
		const box = inbox();
		const { thread } = box.write({ space: SP, author: "user", subject: "line one\nline two\ttab", text: "a\r\nb\rc\u0007d <system-x> e\tf  \n" }, 1);
		const view = viewOf(box, thread);
		expect(view.subject).toBe("line one line two tab");
		expect(view.messages[0].text).toBe("a\nb\nc\ufffdd <system-x> e\tf");
	});

	test("two handles on one file writing in turn keep every message, each with a number of its own", () => {
		const where = file();
		const [a, b] = [inbox(where), inbox(where)];
		const { thread } = start(a, "Shared");
		for (let round = 0; round < 5; round++) {
			add(a, thread, "controller", `a${round}`);
			add(b, thread, "user", `b${round}`);
		}
		const ids = viewOf(a, thread).messages.map(message => message.id);
		expect(ids).toHaveLength(11);
		expect(new Set(ids).size).toBe(11);
		expect(viewOf(b, thread).messages.map(message => message.text)).toEqual(["first", "a0", "b0", "a1", "b1", "a2", "b2", "a3", "b3", "a4", "b4"]);
	});
});

describe("towers", () => {
	test.each<[string, (box: Inbox, other: { thread: number; message: number }) => unknown, string]>([
		["a write to its thread", (box, other) => box.write({ space: SP, author: "controller", thread: other.thread, text: "x" }, 1), "no thread"],
		["a read of it", (box, other) => viewOf(box, other.thread), "no thread"],
		["a change of its labels", (box, other) => box.set(SP, other.thread, { labels: ["x"] }), "no thread"],
		["a move of its message", (box, other) => box.move(SP, other.message, "Moved", "controller", 1), "no message"],
		["an archive of its thread", (box, other) => box.archive(SP, other.thread), "no thread"],
	])("%s from another tower is refused and changes nothing", (_case, run, fragment) => {
		const box = inbox();
		const other = box.write({ space: "other", author: "controller", subject: "Theirs", text: "one" }, 1);
		box.write({ space: "other", author: "controller", thread: other.thread, text: "two" }, 1);
		const before = box.read("other", other.thread, "controller");
		expect(refusal(() => run(box, other))).toContain(fragment);
		expect(box.read("other", other.thread, "controller")).toEqual(before);
		expect([box.list(SP, "controller"), box.unread(SP, "user")]).toEqual([[], []]);
	});

	test("moveSpace gives every thread of one tower to another, with its messages, and leaves a third alone", () => {
		const box = inbox();
		const kept = box.write({ space: "sp2", author: "controller", subject: "Kept", text: "k" }, 1);
		start(box, "One");
		const { thread } = start(box, "Two");
		add(box, thread, "user", "reply");
		box.moveSpace(SP, "sp3");
		expect([subjects(box, "user"), box.list("sp2", "user").map(row => row.id)]).toEqual([[], [kept.thread]]);
		expect(box.list("sp3", "user").map(row => [row.subject, row.count])).toEqual([["Two", 2], ["One", 1]]);
	});
});

describe("asks", () => {
	test("a user's message answers the asks open in its thread and a later ask waits again", () => {
		const box = inbox();
		const { thread } = start(box, "Branch", "main or next?", { ask: true });
		expect(viewOf(box, thread)).toMatchObject({ waits: true, messages: [{ ask: "waits" }] });
		add(box, thread, "user", "main");
		expect(viewOf(box, thread)).toMatchObject({ waits: false, messages: [{ ask: "answered" }, { ask: "none" }] });
		add(box, thread, "controller", "and the tag?", { ask: true });
		expect(viewOf(box, thread).waits).toBe(true);
	});

	test("the controller marks the asks of a thread answered when the user answered elsewhere", () => {
		const box = inbox();
		const { thread } = start(box, "Branch", "main or next?", { ask: true });
		box.set(SP, thread, { answered: true });
		expect(viewOf(box, thread)).toMatchObject({ waits: false, messages: [{ ask: "answered" }] });
	});

	test("an ask keeps its state when its message moves to a new thread: waiting stays waiting, answered stays answered", () => {
		const box = inbox();
		const waiting = start(box, "Waiting", "background");
		const asking = add(box, waiting.thread, "controller", "which one?", { ask: true });
		const answered = start(box, "Answered", "which one?", { ask: true });
		add(box, answered.thread, "user", "this one");
		add(box, answered.thread, "controller", "thanks");
		const moved = [box.move(SP, asking, "Waiting out", "controller", 1), box.move(SP, answered.message, "Answered out", "controller", 1)];
		expect(moved.map(thread => viewOf(box, thread).waits)).toEqual([true, false]);
		expect(viewOf(box, moved[1]).messages[0].ask).toBe("answered");
		expect(viewOf(box, waiting.thread).waits).toBe(false);
	});
});

describe("the lists", () => {
	test("waiting threads come first, then the thread with the newest message", () => {
		const box = inbox();
		start(box, "Waits", "which?", { ask: true });
		const older = start(box, "Older");
		start(box, "Newest");
		expect(subjects(box, "user")).toEqual(["Waits", "Newest", "Older"]);
		add(box, older.thread, "controller", "more");
		expect(subjects(box, "user")).toEqual(["Waits", "Older", "Newest"]);
	});

	test("a row counts the messages each party has not seen", () => {
		const box = inbox();
		const { thread, message } = start(box, "Counted");
		add(box, thread, "controller", "second");
		add(box, thread, "user", "reply");
		expect(box.list(SP, "user")[0]).toMatchObject({ id: thread, count: 3, unreadForUser: 2, unreadForController: 1 });
		box.see(SP, [message], "user");
		expect(box.list(SP, "user")[0]).toMatchObject({ unreadForUser: 1, unreadForController: 1 });
	});

	test("a row carries its newest message", () => {
		const box = inbox();
		const { thread } = start(box, "Latest", "first");
		add(box, thread, "user", "the reply");
		expect(box.list(SP, "user")[0].last).toEqual({ author: "user", text: "the reply", at: 100 });
	});

	test("an archived thread leaves the user's list, shows in the archived one, and a newer message brings it back", () => {
		const box = inbox();
		const { thread, message } = start(box, "Done");
		box.see(SP, [message], "user");
		box.set(SP, thread, { archive: message });
		expect([subjects(box, "user"), subjects(box, "user", "archived")]).toEqual([[], ["Done"]]);
		add(box, thread, "controller", "one more");
		expect([subjects(box, "user"), subjects(box, "user", "archived")]).toEqual([["Done"], []]);
	});

	test("archiving through an id beyond the thread's newest message is refused and the thread stays", () => {
		const box = inbox();
		const { thread, message } = start(box, "Early");
		expect(refusal(() => box.set(SP, thread, { archive: message + 1 }))).toContain("archive takes the id of the newest message seen");
		expect(subjects(box, "user")).toEqual(["Early"]);
	});

	test("the user's list also holds an archived thread with a message of the controller's it has not seen", () => {
		const box = inbox();
		const { thread, message } = start(box, "Buried");
		box.set(SP, thread, { archive: message });
		expect([subjects(box, "user"), subjects(box, "user", "archived")]).toEqual([["Buried"], []]);
		box.see(SP, [message], "user");
		expect([subjects(box, "user"), subjects(box, "user", "archived")]).toEqual([[], ["Buried"]]);
	});

	test("an ask the controller archived stays in the user's list after they read it, until they answer", () => {
		const box = inbox();
		const { thread, message } = start(box, "Branch?", "main or next?", { ask: true });
		box.see(SP, [message], "user");
		box.set(SP, thread, { archive: message });
		expect(subjects(box, "user")).toEqual(["Branch?"]);
		const reply = add(box, thread, "user", "main");
		box.set(SP, thread, { archive: reply });
		expect([subjects(box, "user"), subjects(box, "user", "archived")]).toEqual([[], ["Branch?"]]);
	});
});

describe("the controller's archive", () => {
	// c and u write as the controller and the user (the first starts the thread), see has the controller read the user's messages, archive is the controller's archive; ids count from 1 in step order.
	test.each<[string, string[], { through: number; stays: boolean }]>([
		["its own message is the newest", ["c"], { through: 1, stays: false }],
		["it archived before", ["c", "archive"], { through: 1, stays: false }],
		["a reply of the user's it has not read comes after", ["c", "u"], { through: 1, stays: true }],
		["a message of the user's it has not read came before", ["u", "c"], { through: 2, stays: true }],
		["it has read the reply", ["c", "u", "see"], { through: 2, stays: false }],
		["only the user wrote, and it has read that", ["u", "see"], { through: 1, stays: false }],
		["a reply came after an earlier archive", ["c", "archive", "u"], { through: 1, stays: true }],
		["the user archived through their own newer reply", ["c", "u", "userArchive"], { through: 2, stays: true }],
	])("archiving when %s answers how far it went and whether the thread stays, and the list agrees", (_case, [first, ...rest], answer) => {
		const box = inbox();
		const { thread } = box.write({ space: SP, author: first === "c" ? "controller" : "user", subject: "Order", text: "first" }, 100);
		const steps: Record<string, () => unknown> = {
			c: () => add(box, thread, "controller", "c"),
			u: () => add(box, thread, "user", "u"),
			see: () => box.see(SP, box.unread(SP, "controller").map(row => row.id), "controller"),
			archive: () => box.archive(SP, thread),
			userArchive: () => box.set(SP, thread, { archive: 2 }),
		};
		for (const step of rest) steps[step]();
		expect(box.archive(SP, thread)).toEqual(answer);
		expect(box.list(SP, "controller").some(row => row.id === thread)).toBe(answer.stays);
	});

	test("undoing the archive puts the thread back in the controller's list at once", () => {
		const box = inbox();
		const { thread } = start(box, "Done");
		box.archive(SP, thread);
		expect(subjects(box, "controller")).toEqual([]);
		box.set(SP, thread, { archive: 0 });
		expect(subjects(box, "controller")).toEqual(["Done"]);
	});

	test("an archive of the user's through less than the controller archived through keeps the controller's mark", () => {
		const box = inbox();
		const { thread, message } = start(box, "Shared", "one");
		box.see(SP, [message, add(box, thread, "controller", "two")], "user");
		box.archive(SP, thread);
		box.set(SP, thread, { archive: message });
		expect(subjects(box, "user", "archived")).toEqual(["Shared"]);
	});

	test("a thread with nothing in it that the controller wrote or read is refused and stays in the list", () => {
		const box = inbox();
		const { thread } = box.write({ space: SP, author: "user", subject: "From the user", text: "hello" }, 100);
		expect(refusal(() => box.archive(SP, thread))).toBe("read the thread before you archive it: nothing in it is yours or read yet");
		expect(subjects(box, "controller")).toEqual(["From the user"]);
	});
});

describe("reading and seeing", () => {
	test("reading a thread marks nothing seen", () => {
		const box = inbox();
		const { thread } = start(box, "Unread");
		add(box, thread, "user", "reply");
		viewOf(box, thread);
		expect([box.unread(SP, "user").length, box.unread(SP, "controller").length]).toEqual([1, 1]);
	});

	test("a thread reads as archived for the party whose inbox it has left, and the two can differ", () => {
		const box = inbox();
		const open = start(box, "Open");
		const done = start(box, "Done");
		const asked = start(box, "Branch?", "main or next?", { ask: true });
		box.see(SP, [done.message, asked.message], "user");
		box.set(SP, done.thread, { archive: done.message });
		box.set(SP, asked.thread, { archive: asked.message });
		const archived = [open, done, asked].map(({ thread }) => [viewOf(box, thread, "controller").archived, viewOf(box, thread, "user").archived]);
		expect(archived).toEqual([[false, false], [true, true], [true, false]]);
		expect([box.list(SP, "controller", { show: "archived" }), box.list(SP, "user", { show: "archived" })].map(rows => rows.map(row => row.id))).toEqual([[asked.thread, done.thread], [done.thread]]);
	});

	test("seeing marks exactly the messages given and leaves the viewer's own alone", () => {
		const box = inbox();
		const { thread, message: first } = start(box, "Seen");
		const second = add(box, thread, "controller", "second");
		const reply = add(box, thread, "user", "reply", { sentNow: true });
		box.see(SP, [first, reply], "user");
		expect(box.unread(SP, "user")).toEqual([{ id: second, thread, at: 100, sentNow: false }]);
		expect(box.unread(SP, "controller")).toEqual([{ id: reply, thread, at: 100, sentNow: true }]);
	});

	test("seeing with one message of another tower in the call refuses the whole call and marks none", () => {
		const box = inbox();
		const mine = start(box, "Mine");
		const theirs = box.write({ space: "other", author: "controller", subject: "Theirs", text: "x" }, 1);
		expect(refusal(() => box.see(SP, [mine.message, theirs.message], "user"))).toContain("no message");
		expect(box.unread(SP, "user").map(row => row.id)).toEqual([mine.message]);
	});
});

describe("moving a message out", () => {
	test("a message moves to a thread of its own, the replies stay, and both threads show the move", () => {
		const box = inbox();
		const { thread, message: first } = start(box, "Release");
		const second = add(box, thread, "controller", "separate topic");
		const reply = add(box, thread, "user", "reply");
		const out = box.move(SP, second, "Second topic", "controller", 300);
		expect(viewOf(box, thread)).toMatchObject({ messages: [{ id: first }, { id: reply }], moved: [{ message: second, to: { thread: out, subject: "Second topic" }, by: "controller", at: 300 }] });
		expect(viewOf(box, out)).toMatchObject({ subject: "Second topic", moved: [], messages: [{ id: second, movedFrom: { thread, subject: "Release", by: "controller" } }] });
	});

	test("the last message of a thread is refused and stays", () => {
		const box = inbox();
		const { thread, message } = start(box, "Alone");
		expect(refusal(() => box.move(SP, message, "Elsewhere", "controller", 1))).toContain("keeps at least one message");
		expect(viewOf(box, thread).messages).toHaveLength(1);
	});

	test("a message moved twice leaves a marker in each thread it left", () => {
		const box = inbox();
		const { thread: a } = start(box, "A");
		const traveller = add(box, a, "controller", "travels");
		add(box, a, "controller", "stays");
		const b = box.move(SP, traveller, "B", "controller", 1);
		add(box, b, "user", "reply in B");
		const c = box.move(SP, traveller, "C", "user", 2);
		expect([viewOf(box, a).moved, viewOf(box, b).moved].map(moved => moved.map(move => move.to.subject))).toEqual([["B"], ["C"]]);
		expect(viewOf(box, c).messages[0].movedFrom).toMatchObject({ thread: b, subject: "B", by: "user" });
	});
});

describe("labels", () => {
	test.each<[string, string[], string[]]>([
		["Bug and bug are one label", ["Bug", "bug"], ["bug"]],
		["labels are trimmed and ascending", [" b ", "a-1"], ["a-1", "b"]],
	])("%s", (_case, given, kept) => {
		const box = inbox();
		const { thread } = start(box, "Tagged");
		box.set(SP, thread, { labels: given });
		expect(viewOf(box, thread).labels).toEqual(kept);
	});

	test("a new set replaces the old one and an empty set clears it", () => {
		const box = inbox();
		const { thread } = start(box, "Tagged");
		box.set(SP, thread, { labels: ["a", "b"] });
		box.set(SP, thread, { labels: ["c"] });
		expect(box.list(SP, "user")[0].labels).toEqual(["c"]);
		box.set(SP, thread, { labels: [] });
		expect(viewOf(box, thread).labels).toEqual([]);
	});

	test.each<[string, string[], string]>([
		["nine labels", ["a", "b", "c", "d", "e", "f", "g", "h", "i"], "a thread has at most 8 labels"],
		["a label with a space", ["two words"], "a label is 1 to 24 characters"],
		["a label of 25 characters", ["x".repeat(25)], "a label is 1 to 24 characters"],
		["a label that starts with a hyphen", ["-x"], "a label is 1 to 24 characters"],
		["a label with the Kelvin sign, whose lower case is ASCII", ["\u212A"], "a label is 1 to 24 characters"],
	])("%s is refused and the old labels stay", (_case, given, fragment) => {
		const box = inbox();
		const { thread } = start(box, "Tagged");
		box.set(SP, thread, { labels: ["keep"] });
		expect(refusal(() => box.set(SP, thread, { labels: given }))).toContain(fragment);
		expect(viewOf(box, thread).labels).toEqual(["keep"]);
	});
});

describe("the file", () => {
	test("a fresh file is version 1 and a file of a later version is refused with the restart text", () => {
		const where = file();
		openInbox(where).dispose();
		const db = new Database(where);
		expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBe(1);
		db.run("PRAGMA user_version = 2");
		db.close();
		expect(refusal(() => openInbox(where))).toBe("threads.db has version 2, which this airport does not read (it reads 1): restart this session if a newer airport is installed");
	});
});

/** Tower sp1 with four threads (T1 labelled docs and read, T2 archived, T3 waiting on the user's call, T4 with a reply the controller has not read) and tower sp2 with one, written last. */
function crowded(box: Inbox) {
	const t1 = box.write({ space: SP, author: "controller", subject: "Release notes draft", text: "Draft 1 is in the pull request." }, 1000).thread;
	box.write({ space: SP, author: "user", thread: t1, text: "Add the import fix." }, 2000);
	box.write({ space: SP, author: "controller", thread: t1, text: "Added the import fix." }, 3000);
	box.see(SP, [1, 3], "user");
	box.see(SP, [2], "controller");
	box.set(SP, t1, { labels: ["docs"] });
	const t2 = box.write({ space: SP, author: "controller", subject: "Flaky test in CI: retry added", text: "importer_spec failed 3 of 20 runs; I added one retry." }, 4000).thread;
	box.see(SP, [4], "user");
	box.archive(SP, t2);
	const t3 = box.write({ space: SP, author: "controller", subject: "Which branch should I cut the 1.5 release from?", text: "Cut 1.5 from main, or wait for next?", ask: true }, 5000).thread;
	const t4 = box.write({ space: SP, author: "controller", subject: "Docs checklist", text: "Proposed: changelog entry, README row." }, 6000).thread;
	box.write({ space: SP, author: "user", thread: t4, text: "Add the migration note too." }, 7000);
	box.see(SP, [6], "user");
	box.write({ space: "sp2", author: "controller", subject: "Other tower", text: "Not yours." }, 8000);
	return { t1, t2, t3, t4 };
}
const ids = (rows: { id: number }[]): number[] => rows.map(row => row.id);

describe("a listing by scope", () => {
	test("holds the inbox by default, the archive or both, each row saying whether it is archived for the asker", () => {
		const box = inbox();
		crowded(box);

		expect(ids(box.list(SP, "controller"))).toEqual([3, 4, 1]);
		const all = box.list(SP, "controller", { show: "all" });
		expect(all.map(row => [row.id, row.archived])).toEqual([[3, false], [4, false], [2, true], [1, false]]);
		expect(ids(box.list(SP, "controller", { show: "archived" }))).toEqual([2]);
		expect(ids(box.list(SP, "user", { show: "archived" }))).toEqual([2]);
	});
});

describe("a listing narrowed by a word or a label", () => {
	test.each<[string, { show?: "all"; word?: string; label?: string }, number[]]>([
		["a word in a message, whatever its case", { word: "FIX" }, [1]],
		["a word in lower case that is capitalised in the message", { word: "readme" }, [4]],
		["a word in a subject only, whatever its case", { word: "WHICH" }, [3]],
		["a word in an archived thread's message, not listed by default", { word: "importer" }, []],
		["the same word with the archive included, not in the subject", { show: "all", word: "importer" }, [2]],
		["a percent sign, which is a plain character", { word: "%" }, []],
		["an underscore, which is a plain character", { show: "all", word: "_" }, [2]],
		["a word with blanks around it", { word: "  fix  " }, [1]],
		["a label", { label: "docs" }, [1]],
		["a label in capitals", { label: "DOCS" }, [1]],
		["a label no thread has", { label: "urgent" }, []],
		["a word and a label that both hold", { word: "fix", label: "docs" }, [1]],
		["a word and a label that do not both hold", { word: "fix", label: "urgent" }, []],
		["a word of 120 characters, the longest taken", { word: "x".repeat(MAX_SUBJECT) }, []],
	])("%s", (_what, filter, expected) => {
		const box = inbox();
		crowded(box);

		expect(ids(box.list(SP, "controller", filter))).toEqual(expected);
	});

	test.each<[string, { word?: string; label?: string }, string]>([
		["an empty word", { word: "" }, "a word is one line of 1 to 120 characters"],
		["a word of blanks", { word: "   " }, "a word is one line of 1 to 120 characters"],
		["a word of two lines", { word: "a\nb" }, "a word is one line of 1 to 120 characters"],
		["a word of 121 characters", { word: "x".repeat(MAX_SUBJECT + 1) }, "a word is one line of 1 to 120 characters"],
		["a word with a control character", { word: "bell\u0007" }, "a word is one line of 1 to 120 characters"],
		["a label that breaks the label rule", { label: "Bad Label" }, "a label is 1 to 24 characters: letters and digits, words joined by single hyphens"],
	])("%s is refused", (_what, filter, message) => {
		const box = inbox();
		crowded(box);

		expect(refusal(() => box.list(SP, "controller", filter))).toBe(message);
	});

	test("never reaches another tower's thread", () => {
		const box = inbox();
		crowded(box);

		expect(box.list("sp2", "controller", { word: "yours" }).map(row => row.subject)).toEqual(["Other tower"]);
		expect(ids(box.list(SP, "controller", { word: "yours" }))).toEqual([]);
		expect(ids(box.list(SP, "controller", { show: "all", word: "Not yours" }))).toEqual([]);
	});
});

describe("the order of a thread's messages", () => {
	test("is the order they were written in, whichever writer's clock was read first", () => {
		const where = file();
		const [a, b] = [inbox(where), inbox(where)];
		const { thread } = a.write({ space: SP, author: "controller", subject: "Two writers", text: "one" }, 1000);

		a.write({ space: SP, author: "controller", thread, text: "two" }, 2000);
		b.write({ space: SP, author: "user", thread, text: "three" }, 1500);
		b.write({ space: SP, author: "user", thread, text: "four" }, 1800);
		a.write({ space: SP, author: "controller", thread, text: "five" }, 2500);
		const second = a.write({ space: SP, author: "controller", subject: "Another", text: "first of another" }, 500);

		const messages = viewOf(a, thread).messages;
		expect(messages.map(message => message.text)).toEqual(["one", "two", "three", "four", "five"]);
		expect(messages.map(message => message.at)).toEqual([1000, 2000, 2000, 2000, 2500]);
		expect(viewOf(a, second.thread).messages[0].at).toBe(500);
	});

	test("keeps a moved message's own time, so a later write to its new thread is never earlier than it", () => {
		const box = inbox();
		const { thread } = start(box, "Notes", "first");
		const moving = box.write({ space: SP, author: "user", thread, text: "Add the import fix." }, 2000).message;
		box.write({ space: SP, author: "controller", thread, text: "third" }, 3000);

		const into = box.move(SP, moving, "Flag name", "user", 5000);
		box.write({ space: SP, author: "user", thread: into, text: "later" }, 1500);

		expect(viewOf(box, into).messages.map(message => [message.text, message.at])).toEqual([["Add the import fix.", 2000], ["later", 2000]]);
	});
});
