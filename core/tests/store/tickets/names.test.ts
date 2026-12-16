import { describe, expect, test } from "bun:test";
import { logLine } from "../../../store/tickets/entries.ts";
import { controllerName, flightOfSession, mayTake, sessionName, sessionPrefix, terminalOfSession } from "../../../store/tickets/names.ts";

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

describe("mayTake", () => {
	test("lets a session take what another session of its own flight holds, whether the tower lists the flight or not", () => {
		expect(mayTake("sp1/a@t2", "sp1/a@t1", [])).toBe(true);
		expect(mayTake("sp1/a@t2", "sp1/a@t1", ["a"])).toBe(true);
	});

	test("lets a session take what a session of a flight of its workspace holds only when the tower no longer lists that flight", () => {
		expect(mayTake("sp1/a@t2", "sp1/b@t3", ["c"])).toBe(true);
		expect(mayTake("sp1/a@t2", "sp1/b@t3", [])).toBe(true);
		expect(mayTake("sp1/a@t2", "sp1/b@t3", ["b"])).toBe(false);
	});

	test("keeps a restarted flight live: another flight cannot take what its earlier session holds, and its current session can", () => {
		expect(mayTake("sp1/a@t1", "sp1/b@t1", ["a", "b"])).toBe(false);
		expect(mayTake("sp1/b@t2", "sp1/b@t1", ["a", "b"])).toBe(true);
	});

	test("lets a session take what a closed flight's session holds, whichever of its sessions that was", () => {
		expect(mayTake("sp1/a@t1", "sp1/b@t1", ["a"])).toBe(true);
		expect(mayTake("sp1/a@t1", "sp1/b@t2", ["a"])).toBe(true);
	});

	test("does not take a flight for another whose name it starts", () => {
		expect(mayTake("sp1/a@t2", "sp1/ab@t3", ["ab"])).toBe(false);
		expect(mayTake("sp1/c@t2", "sp1/ab@t3", ["a"])).toBe(true);
	});

	test("never lets a session take from another workspace, even a flight of the same name", () => {
		expect(mayTake("sp1/a@t2", "sp2/b@t3", [])).toBe(false);
		expect(mayTake("sp1/a@t2", "sp2/a@t1", [])).toBe(false);
	});
});
