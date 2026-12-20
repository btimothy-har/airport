import { describe, expect, test } from "bun:test";
import { linesOf, logLine, timeline } from "../../../store/tickets/entries.ts";
import { controllerName, flightOfSession, sessionName, sessionPrefix, terminalOfSession } from "../../../store/tickets/names.ts";
import type { LogEntry, Note } from "../../../store/tickets/types.ts";

describe("session and controller names", () => {
	test("builds a session name from the space, the flight and the terminal, and its prefixes", () => {
		expect(sessionName("sp1", "fix-build", "t7")).toBe("sp1/fix-build@t7");
		expect(sessionPrefix("sp1")).toBe("sp1/");
		expect(sessionPrefix("sp1", "fix-build")).toBe("sp1/fix-build@");
		expect(sessionName("sp1", "a", "t7").startsWith(sessionPrefix("sp1", "a"))).toBe(true);
		expect(controllerName("sp1")).toBe("controller:sp1");
	});

	test("reads the flight and the terminal back from a session name", () => {
		expect(flightOfSession("sp1/fix-build@t7")).toBe("fix-build");
		expect(terminalOfSession("sp1/fix-build@t7")).toBe("t7");
	});

	test("has no terminal in a controller's name and returns a name of another shape whole", () => {
		expect(terminalOfSession(controllerName("sp1"))).toBeUndefined();
		expect(flightOfSession(controllerName("sp1"))).toBe("controller:sp1");
		expect(flightOfSession("flight")).toBe("flight");
	});
});

describe("logLine", () => {
	const shown = (author: string): string => author.toUpperCase();

	test("shows only the first line of the text, ended by a line break of any kind", () => {
		expect(logLine({ kind: "released", author: "sp1/a", text: "the reason\nmore" }, shown)).toBe("released by SP1/A: the reason");
		expect(logLine({ kind: "released", author: "sp1/a", text: "the reason\u2028more" }, shown)).toBe("released by SP1/A: the reason");
		expect(logLine({ kind: "released", author: "sp1/a", text: "" }, shown)).toBe("released by SP1/A");
	});
});

test("linesOf splits every supported line break and treats CRLF as one", () => {
	expect(linesOf("a\r\nb\nc\rd\ve\ff\u0085g\u2028h\u2029i")).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
});

describe("timeline", () => {
	const entry = (kind: LogEntry["kind"], at: number): LogEntry => ({ type: "log", ticket: 1, kind, author: "sp1/a@t7", text: "", at });
	const note = (id: number, at: number, body: string): Note => ({ type: "note", id, ticket: 1, author: "sp1/a@t7", body, at });

	test("keeps log order when the clock reverses and puts a note before the first log stamped no earlier than it", () => {
		const filed = entry("filed", 1_000);
		const promoted = entry("promoted", 4_000);
		const claimed = entry("claimed", 2_000);
		const done = entry("done", 5_000);
		const midway = note(1, 3_000, "midway");
		const last = note(2, 9_000, "at the end");
		expect(timeline({ notes: [last, midway], log: [filed, promoted, claimed, done] })).toEqual([filed, midway, promoted, claimed, done, last]);
	});

	test("puts notes before a same-time log entry in their given order", () => {
		const finished = note(1, 4_000, "finished");
		const noted = note(2, 4_000, "noted");
		const done = entry("done", 4_000);
		expect(timeline({ notes: [finished, noted], log: [done] })).toEqual([finished, noted, done]);
	});
});
