import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MAX_ENTRY_LENGTH, MAX_EVIDENCE_LENGTH, MAX_LIMIT, MAX_REASON, MAX_STANDING, openScratchpad, SCRATCHPAD_FILE, score, ScratchpadError, type Scratchpad } from "../../store/scratchpad.ts";

const dirs: string[] = [];
const open: Scratchpad[] = [];
afterEach(() => {
	for (const pad of open.splice(0)) pad.dispose();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-scratchpad-"));
	dirs.push(dir);
	return dir;
}
const pad = (file = path.join(folder(), SCRATCHPAD_FILE)): Scratchpad => {
	const opened = openScratchpad(file);
	open.push(opened);
	return opened;
};
const refusal = (run: () => unknown): string => {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(ScratchpadError);
		return (error as Error).message;
	}
	throw new Error("was not refused");
};

describe("the scratchpad's store", () => {
	test("an entry is kept trimmed with the time it was written and the flag it was given, and numbers go up", () => {
		const p = pad();
		const first = p.write("sp1", "  wait for kestrel  ", false, 100);
		const second = p.write("sp1", "never merge docs without a look", true, 90);
		expect(first).toEqual({ id: 1, space: "sp1", text: "wait for kestrel", at: 100, standingRule: false, struck: null, reason: null, evidence: null });
		expect(second).toMatchObject({ id: 2, at: 90, standingRule: true });
		// The log is read in the order it was written, whatever times the callers read.
		expect(p.all("sp1").map(entry => entry.id)).toEqual([1, 2]);
	});

	test("an entry holds 1 to 1000 characters counted by code point, and a refusal writes nothing", () => {
		const p = pad();
		const message = "an entry needs a text of 1 to 1000 characters";
		expect(refusal(() => p.write("sp1", "", false, 1))).toBe(message);
		expect(refusal(() => p.write("sp1", " \n\t ", false, 1))).toBe(message);
		expect(refusal(() => p.write("sp1", "x".repeat(MAX_ENTRY_LENGTH + 1), false, 1))).toBe(message);
		// Each of these is two UTF-16 units: 1000 of them are 1000 characters.
		expect(p.write("sp1", "😀".repeat(MAX_ENTRY_LENGTH), false, 1).text).toHaveLength(2 * MAX_ENTRY_LENGTH);
		expect(refusal(() => p.write("sp1", "😀".repeat(MAX_ENTRY_LENGTH + 1), false, 1))).toBe(message);
		expect(p.all("sp1")).toHaveLength(1);
	});

	test("evidence is optional, kept trimmed, holds 1 to 3000 characters counted by code point, and a refusal writes nothing", () => {
		const p = pad();
		const message = "evidence is 1 to 3000 characters";
		expect(p.write("sp1", "merge docs on green", true, 1, "  The user, in the chat: merge docs on green.  ").evidence).toBe("The user, in the chat: merge docs on green.");
		expect(refusal(() => p.write("sp1", "x", false, 1, ""))).toBe(message);
		expect(refusal(() => p.write("sp1", "x", false, 1, " \n\t "))).toBe(message);
		expect(refusal(() => p.write("sp1", "x", false, 1, "x".repeat(MAX_EVIDENCE_LENGTH + 1)))).toBe(message);
		// Each of these is two UTF-16 units: 3000 of them are 3000 characters.
		expect(p.write("sp1", "x", false, 1, "😀".repeat(MAX_EVIDENCE_LENGTH)).evidence).toHaveLength(2 * MAX_EVIDENCE_LENGTH);
		expect(refusal(() => p.write("sp1", "x", false, 1, "😀".repeat(MAX_EVIDENCE_LENGTH + 1)))).toBe(message);
		// The text keeps its own limit whatever the evidence holds.
		expect(refusal(() => p.write("sp1", "x".repeat(MAX_ENTRY_LENGTH + 1), false, 1, "fine"))).toBe("an entry needs a text of 1 to 1000 characters");
		expect(p.all("sp1")).toHaveLength(2);
	});

	test("a struck entry keeps its evidence, and a search matches the text and never the evidence", () => {
		const p = pad();
		const written = p.write("sp1", "merge docs on green", true, 1, "kestrel said: wombat protocol");
		expect(p.find("sp1", { text: "wombat" }).entries).toEqual([]);
		expect(p.find("sp1", { text: "merge" }).entries).toEqual([written]);
		expect(p.strike("sp1", written.id, "done", 2).evidence).toBe("kestrel said: wombat protocol");
		expect(p.get("sp1", [written.id])[0].evidence).toBe("kestrel said: wombat protocol");
	});

	test(`at most ${MAX_STANDING} entries stand in a tower, rules included, and a strike makes room`, () => {
		const p = pad();
		for (let n = 1; n <= MAX_STANDING; n++) p.write("sp1", `entry ${n}`, n % 2 === 0, n);
		expect(refusal(() => p.write("sp1", "one more", false, 99))).toBe(`${MAX_STANDING} entries stand: strike the ones that are done first`);
		expect(refusal(() => p.write("sp1", "one more rule", true, 99))).toBe(`${MAX_STANDING} entries stand: strike the ones that are done first`);
		expect(p.all("sp1")).toHaveLength(MAX_STANDING);
		// Another tower has its own room.
		expect(p.write("sp2", "elsewhere", false, 99).id).toBe(MAX_STANDING + 1);
		p.strike("sp1", 3, "done", 100);
		expect(p.write("sp1", "one more", false, 101).id).toBe(MAX_STANDING + 2);
		expect(refusal(() => p.write("sp1", "and another", false, 102))).toBe(`${MAX_STANDING} entries stand: strike the ones that are done first`);
	});

	test("a strike sets the time and the reason once, changes nothing else, and needs a reason of 1 to 200 characters", () => {
		const p = pad();
		const written = p.write("sp1", "wait for kestrel", true, 10);
		expect(refusal(() => p.strike("sp1", written.id, "", 20))).toBe("a strike needs a reason of 1 to 200 characters");
		expect(refusal(() => p.strike("sp1", written.id, "  \n ", 20))).toBe("a strike needs a reason of 1 to 200 characters");
		expect(refusal(() => p.strike("sp1", written.id, "x".repeat(MAX_REASON + 1), 20))).toBe("a strike needs a reason of 1 to 200 characters");
		expect(p.all("sp1")[0].struck).toBeNull();
		// 200 characters of two UTF-16 units each, with whitespace runs made one space.
		expect(p.strike("sp1", written.id, "😀".repeat(MAX_REASON), 20).reason).toHaveLength(2 * MAX_REASON);
		expect(refusal(() => p.strike("sp1", written.id, "again", 30))).toBe(`S${written.id} is struck already`);
		const [kept] = p.all("sp1");
		expect(kept).toEqual({ ...written, struck: 20, reason: "😀".repeat(MAX_REASON) });
		const other = p.write("sp1", "another", false, 40);
		expect(p.strike("sp1", other.id, "  was   replaced\nby S1 ", 50).reason).toBe("was replaced by S1");
	});

	test("a strike of a number that does not exist answers no entry", () => {
		const p = pad();
		expect(refusal(() => p.strike("sp1", 7, "why", 1))).toBe("no entry S7");
	});

	test("two towers in one file never meet: every operation is filtered by the tower, a number of the other's included", () => {
		const p = pad();
		const mine = p.write("sp1", "merge docs on green", true, 1);
		const theirs = p.write("sp2", "merge docs on red", true, 2);
		expect(p.all("sp1")).toEqual([mine]);
		expect(p.all("sp2")).toEqual([theirs]);
		expect(p.get("sp1", [mine.id, theirs.id])).toEqual([mine]);
		expect(p.find("sp1", { text: "merge" }).entries).toEqual([mine]);
		expect(p.find("sp1", { standingRule: true, struck: true }).entries).toEqual([mine]);
		expect(refusal(() => p.strike("sp1", theirs.id, "mine now", 3))).toBe(`no entry S${theirs.id}`);
		expect(p.all("sp2")[0].struck).toBeNull();
	});

	test("move gives every entry of one tower to another with its number, struck ones and evidence included, and leaves a third tower's alone", () => {
		const p = pad();
		p.write("sp1", "a rule", true, 1, "said by the user");
		p.write("spx", "somebody else's", false, 2);
		const done = p.write("sp1", "done thing", false, 3);
		p.strike("sp1", done.id, "done", 4);
		const before = p.all("sp1");
		expect(p.move("sp1", "sp9")).toBe(2);
		expect(p.all("sp1")).toEqual([]);
		expect(p.all("sp9")).toEqual(before.map(entry => ({ ...entry, space: "sp9" })));
		expect(p.all("spx").map(entry => entry.id)).toEqual([2]);
		expect(p.move("sp1", "sp9")).toBe(0);
	});

	test("find answers the newest first, only entries that stand unless asked, only rules when asked, and at most the limit with the rest counted", () => {
		const p = pad();
		for (let n = 1; n <= 12; n++) p.write("sp1", `entry ${n}`, n === 2 || n === 5, n);
		p.strike("sp1", 4, "done", 20);
		const ids = (query: Parameters<Scratchpad["find"]>[1]): number[] => p.find("sp1", query).entries.map(entry => entry.id);
		expect(ids({})).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 3, 2]);
		expect(p.find("sp1", {}).more).toBe(1);
		expect(ids({ limit: MAX_LIMIT })).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 3, 2, 1]);
		expect(p.find("sp1", { limit: 3 })).toMatchObject({ more: 8 });
		expect(ids({ struck: true, limit: MAX_LIMIT })).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
		expect(ids({ standingRule: true })).toEqual([5, 2]);
		expect(ids({ standingRule: false, limit: 2 })).toEqual([12, 11]);
		expect(refusal(() => p.find("sp1", { limit: 0 }))).toBe(`limit is 1 to ${MAX_LIMIT}`);
		expect(refusal(() => p.find("sp1", { limit: MAX_LIMIT + 1 }))).toBe(`limit is 1 to ${MAX_LIMIT}`);
		expect(refusal(() => p.find("sp1", { limit: 2.5 }))).toBe(`limit is 1 to ${MAX_LIMIT}`);
		expect(refusal(() => p.find("sp1", { text: "x".repeat(201) }))).toBe("a search text is at most 200 characters");
		expect(p.find("sp1", { text: "x".repeat(200) }).entries).toEqual([]);
	});

	test("find with a text answers the closest match first, newest first among equals, and nothing for no match", () => {
		const p = pad();
		p.write("sp1", "Waiting for kestrel-42's report on #12 before I propose the landing order", false, 1);
		p.write("sp1", "Merge docs pull requests once their checks pass", true, 2);
		p.write("sp1", "Landing order of #12 and #14: the fix first", false, 3);
		p.write("sp1", "Tell the user the landing order", false, 4);
		const texts = (text: string): string[] => p.find("sp1", { text }).entries.map(entry => entry.text.slice(0, 7));
		expect(texts("landing order")).toEqual(["Tell th", "Landing", "Waiting"]);
		expect(texts("mrege docs")).toEqual(["Merge d"]);
		expect(texts("zzz")).toEqual([]);
		expect(p.find("sp1", { text: "zzz" })).toEqual({ entries: [], more: 0 });
	});

	test("find with a text puts a closer match before a newer one", () => {
		const p = pad();
		p.write("sp1", "Landing order of the fix", false, 1);
		p.write("sp1", "Landing gear check", false, 2);
		expect(p.find("sp1", { text: "landing order" }).entries.map(entry => entry.text.slice(0, 12))).toEqual(["Landing orde", "Landing gear"]);
	});

	test("get answers the named entries in the order named, once each, leaving out what is not the tower's, and takes 1 to 10", () => {
		const p = pad();
		for (let n = 1; n <= 12; n++) p.write("sp1", `entry ${n}`, false, n);
		p.strike("sp1", 2, "done", 20);
		expect(p.get("sp1", [5, 99, 2, 5, 1]).map(entry => entry.id)).toEqual([5, 2, 1]);
		expect(p.get("sp1", [2])[0]).toMatchObject({ struck: 20, reason: "done" });
		expect(refusal(() => p.get("sp1", []))).toBe("get takes 1 to 10 entries");
		expect(refusal(() => p.get("sp1", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]))).toBe("get takes 1 to 10 entries");
		expect(p.get("sp1", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toHaveLength(10);
	});

	test("the file is made owner-only and a later connection reads what an earlier one wrote", () => {
		const file = path.join(folder(), SCRATCHPAD_FILE);
		pad(file).write("sp1", "kept", false, 1);
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		expect(pad(file).all("sp1").map(entry => entry.text)).toEqual(["kept"]);
	});

	test("a file of another version is refused in the store's words", () => {
		const file = path.join(folder(), SCRATCHPAD_FILE);
		openScratchpad(file).dispose();
		const db = new Database(file);
		db.run("PRAGMA user_version = 2");
		db.close();
		expect(refusal(() => openScratchpad(file))).toContain("scratchpad.db has version 2");
	});

	test("a write waits for another process's open write transaction and then counts its entry, so the limit holds", async () => {
		const file = path.join(folder(), SCRATCHPAD_FILE);
		const p = pad(file);
		for (let n = 1; n < MAX_STANDING; n++) p.write("sp1", `entry ${n}`, false, n);
		// The other process holds the 30th entry, uncommitted, for half a second.
		const script = `
			import { Database } from "bun:sqlite";
			const db = new Database(${JSON.stringify(file)});
			db.run("PRAGMA busy_timeout = 5000");
			db.run("BEGIN IMMEDIATE");
			db.run("INSERT INTO entries (space, text, at) VALUES ('sp1', 'held', 1)");
			console.log("locked");
			Bun.sleepSync(500);
			db.run("COMMIT");
			db.close();
		`;
		const holder = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
		await holder.stdout.getReader().read();
		expect(refusal(() => p.write("sp1", "too many", false, 99))).toBe(`${MAX_STANDING} entries stand: strike the ones that are done first`);
		await holder.exited;
		expect(p.all("sp1").map(entry => entry.text)).toHaveLength(MAX_STANDING);
		expect(p.all("sp1").at(-1)?.text).toBe("held");
	});
});

describe("the scratchpad's matcher", () => {
	const entries = {
		wait: "Waiting for kestrel-42's report on #12 before I propose the landing order for #12 and #14.",
		many: "Waiting for the report on #120.",
		merge: "Merge a pull request that only changes docs once its checks pass, without asking.",
		retry: "Raise the retry limit before the release.",
		sentences: "Show the user the prompt sentences before merging.",
	};
	const found = (query: string): string[] =>
		Object.entries(entries)
			.map(([name, text]) => ({ name, match: score(query, text) }))
			.filter(({ match }) => match > 0)
			.sort((a, b) => b.match - a.match)
			.map(({ name }) => name);

	test("words that share their first four letters, or are a typo apart, match", () => {
		expect(found("merging")).toEqual(["sentences", "merge"]);
		expect(found("mrege docs")[0]).toBe("merge");
		expect(found("retry limt")).toContain("retry");
		expect(score("mrege", entries.merge)).toBe(1);
		expect(score("limt", entries.retry)).toBe(1);
		expect(found("sentances")).toEqual(["sentences"]);
	});

	test("a number matches only the same number", () => {
		expect(found("12")).toEqual(["wait"]);
		expect(found("120")).toEqual(["many"]);
		expect(found("13")).toEqual([]);
	});

	test("a word with a digit in it matches only the same word, so S12 never finds S13", () => {
		expect(score("s12", "replaced by S12")).toBe(4);
		expect(score("s12", "replaced by S13")).toBe(0);
		expect(score("abcd1", "abcd2 and abcd10")).toBe(0);
	});

	test("an entry with more of the query's words, or closer ones, ranks first, and the words are the same however cased or accented", () => {
		expect(score("landing order", entries.wait)).toBe(8);
		expect(score("order", entries.wait)).toBe(4);
		expect(score("land", entries.wait)).toBe(3);
		expect(score("ndin", entries.wait)).toBe(2);
		expect(score("lndin", entries.wait)).toBe(0);
		expect(score("WAITING pull-request", entries.wait)).toBe(4);
		expect(score("réport", entries.wait)).toBe(4);
		expect(score("zzz", entries.wait)).toBe(0);
		expect(score("", entries.wait)).toBe(0);
		// Words of fewer than 3 characters match only the same word.
		expect(score("on", entries.wait)).toBe(4);
		expect(score("or", entries.wait)).toBe(0);
	});

	test("a query word of 8 or more letters allows two typos, a shorter one only one", () => {
		expect(score("alephnats", "elephants")).toBe(1);
		expect(score("alephat", "elephant")).toBe(0);
		expect(score("elephnat", "elephant")).toBe(1);
	});
});
