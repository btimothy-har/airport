/**
 * The checks the ticket and flight tools make before an operation runs: role, fields and tower.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as path from "node:path";
import { gitSandbox } from "../../../testing/world.ts";
import { LISTING, ALPHA, CONTROLLER_ENV, SERVER_FLIGHT_ENV, boot, refused, closeRigs } from "../../../testing/extension-rig.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("ticket and flight checks", () => {
	test("a role's refusal comes before the missing fields and the tower, and says which role cannot do what", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		for (const [op, said] of [["ready", "make tickets ready"], ["under", "put tickets under a parent"], ["close", "close"]]) {
			expect(await flight.run("ticket", { op })).toEqual(refused(`a flight cannot ${said}`));
			expect(await flight.run("ticket", { op, tickets: [1], ticket: 1, as: "merged" })).toEqual(refused(`a flight cannot ${said}`));
		}
		for (const noTower of [false, true]) {
			const controller = await boot(CONTROLLER_ENV, { tower: noTower });
			for (const [op, said] of [["claim", "claim"], ["done", "report tickets done"], ["release", "release"]]) {
				expect(await controller.run("ticket", { op })).toEqual(refused(`a controller cannot ${said}`));
				expect(await controller.run("ticket", { op, ticket: 1, tickets: [1], text: "t" })).toEqual(refused(`a controller cannot ${said}`));
			}
		}
	});

	test("an operation lacking a field, or given it empty, says it needs all the fields of that operation for that role, in order, whichever field is the one missing", async () => {
		const valid: Record<string, unknown> = { ticket: 1, tickets: [1], title: "t", text: "x", as: "merged", flight: "a", charter: "c", seconds: 10 };
		// What each operation needs, as the sheet's tables give it.
		const needed: [string, "ticket" | "flight", Record<string, string[]>][] = [
			["controller", "ticket", { read: ["ticket"], file: ["title", "text"], note: ["ticket", "text"], ready: ["tickets"], under: ["tickets"], close: ["ticket", "as"] }],
			["flight", "ticket", { read: ["ticket"], file: ["title", "text"], claim: ["ticket"], note: ["ticket", "text"], done: ["tickets", "text"], release: ["ticket", "text"] }],
			["controller", "flight", { new: ["title", "charter"], start: ["flight"], assign: ["flight", "ticket"], send: ["flight", "text"], close: ["flight"], watch: ["seconds"] }],
		];
		const wrong: string[] = [];
		for (const [who, tool, operations] of needed) {
			const rig = await boot(who === "controller" ? CONTROLLER_ENV : SERVER_FLIGHT_ENV);
			for (const [op, fields] of Object.entries(operations)) {
				for (const field of fields) {
					const others = Object.fromEntries(fields.filter(name => name !== field).map(name => [name, valid[name]]));
					const variants: [string, object][] = [["absent", others]];
					if (typeof valid[field] === "string") variants.push(["empty", { ...others, [field]: "" }]);
					if (Array.isArray(valid[field])) variants.push(["empty", { ...others, [field]: [] }]);
					for (const [how, params] of variants) {
						const outcome = await rig.run(tool, { op, ...params });
						if (outcome.isError !== true || outcome.text !== `${op} needs ${fields.map(name => (name === "tickets" ? "ticket or tickets" : name)).join(", ")}`) wrong.push(`${who}'s ${tool} ${op} with ${field} ${how} says: ${outcome.text}`);
					}
				}
			}
		}
		expect(wrong).toEqual([]);
	});

	test("a number of 0, a list holding a 0 and a text of spaces are given, so they reach the operation, which answers in its own words", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const id = (await controller.server!.admin.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Fix the parser", body: "Make it accept tabs." })).id;
		expect(await controller.run("ticket", { op: "read", ticket: 0 })).toEqual(refused("not found on the airport server"));
		expect(await controller.run("ticket", { op: "file", title: "  ", text: "b" })).toEqual(refused("a ticket needs a title of one line, 1 to 120 characters"));
		expect(await controller.run("ticket", { op: "file", title: "t", text: " \n" })).toEqual(refused("a ticket needs a text of 1 to 8000 characters"));
		for (const params of [{ op: "note", ticket: id, text: "  " }, { op: "note", ticket: 0, text: "x" }, { op: "close", ticket: 0, as: "merged" }, { op: "ready", tickets: [0] }]) {
			expect((await controller.run("ticket", params)).text).not.toMatch(/^(note|close|ready) needs /);
		}
		expect((await controller.run("flight", { op: "send", flight: " ", text: " " })).text).not.toMatch(/^send needs /);
		expect((await controller.run("flight", { op: "assign", flight: "a", ticket: 0 })).text).not.toMatch(/^assign needs /);
		expect((await controller.run("flight", { op: "close", flight: " " })).text).not.toMatch(/^close needs /);
		expect((await controller.run("flight", { op: "new", flight: " ", title: " ", charter: " " })).text).not.toMatch(/^new needs /);
		expect((await controller.run("flight", { op: "start", flight: " " })).text).not.toMatch(/^start needs /);
		const flight = await boot(SERVER_FLIGHT_ENV);
		const mine = (await flight.server!.admin.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Fix the parser", body: "Make it accept tabs." })).id;
		await flight.server!.admin.tickets.postUpdate(mine, { state: "ready", text: "" });
		await flight.run("ticket", { op: "claim", ticket: mine });
		expect(await flight.run("ticket", { op: "claim", ticket: 0 })).toEqual(refused("not found on the airport server"));
		const given = [{ op: "note", ticket: mine, text: "  " }, { op: "done", tickets: [mine], text: "  " }, { op: "note", ticket: 0, text: "x" }, { op: "done", tickets: [0], text: "x" }];
		for (const params of given) expect((await flight.run("ticket", params)).text).not.toMatch(/^(note|done) needs /);
	});

	test("a lone ticket of 0 is given like a 0 in tickets, so the controller's ready reaches the store, which answers in its own words", async () => {
		const controller = await boot(CONTROLLER_ENV);
		expect(await controller.run("ticket", { op: "ready", ticket: 0 })).toEqual(refused("not found on the airport server"));
	});

	test("a lone ticket of 0 is given like a 0 in tickets, so a flight's done reaches the store, which answers in its own words", async () => {
		const flight = await boot(SERVER_FLIGHT_ENV);
		expect(await flight.run("ticket", { op: "done", ticket: 0, text: "x" })).toEqual(refused("not found on the airport server"));
	});

	test("a parent of 0 is given, so it reaches the store, which answers in its own words", async () => {
		const controller = await boot(CONTROLLER_ENV);
		expect(await controller.run("ticket", { op: "file", title: "t", text: "b", parent: 0 })).toEqual(refused("parent ticket #0 not found"));
		await controller.server!.admin.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Fix the parser", body: "Make it accept tabs." });
		expect(await controller.run("ticket", { op: "under", ticket: 1, parent: 0 })).toEqual(refused("parent ticket #0 not found"));
		const flight = await boot(SERVER_FLIGHT_ENV);
		expect(await flight.run("ticket", { op: "file", title: "t", text: "b", parent: 0 })).toEqual(refused("parent ticket #0 not found"));
	});

	test("the fields come before the tower, and the tower before the operation's own checks, for the controller's tickets and flights", async () => {
		const controller = await boot(CONTROLLER_ENV, { tower: false });
		expect(await controller.run("ticket", { op: "ready", tickets: [] })).toEqual(refused("ready needs ticket or tickets"));
		expect(await controller.run("ticket", { op: "close", ticket: 1 })).toEqual(refused("close needs ticket, as"));
		expect(await controller.run("ticket", { op: "ready", tickets: [99] })).toEqual(refused("this workspace has no tower yet"));
		expect(await controller.run("ticket", { op: "list", repo: "/nowhere" })).toEqual(refused("this workspace has no tower yet"));
		expect(await controller.run("ticket", { op: "file", title: "t", text: "b", repo: "/nowhere" })).toEqual(refused("this workspace has no tower yet"));
		expect(await controller.run("ticket", { op: "close", ticket: 99, as: "merged" })).toEqual(refused("this workspace has no tower yet"));
		expect(await controller.run("ticket", { op: "note", ticket: 99, text: "x" })).toEqual(refused("this workspace has no tower yet"));
		const flightCases: [object, string][] = [
			[{ op: "new" }, "new needs title, charter"],
			[{ op: "new", flight: "a", title: "t" }, "new needs title, charter"],
			[{ op: "new", flight: "a", title: "t", charter: "" }, "new needs title, charter"],
			[{ op: "start" }, "start needs flight"],
			[{ op: "assign", flight: "a" }, "assign needs flight, ticket"],
			[{ op: "assign", ticket: 3 }, "assign needs flight, ticket"],
			[{ op: "send", flight: "a" }, "send needs flight, text"],
			[{ op: "send", flight: "a", text: "" }, "send needs flight, text"],
			[{ op: "close" }, "close needs flight"],
			[{ op: "watch" }, "watch needs seconds"],
		];
		for (const [params, text] of flightCases) expect(await controller.run("flight", params)).toEqual(refused(text));
		const withTower = await boot(CONTROLLER_ENV);
		for (const [params, text] of flightCases) expect(await withTower.run("flight", params)).toEqual(refused(text));
		expect(await withTower.run("ticket", { op: "close", ticket: 99 })).toEqual(refused("close needs ticket, as"));
		expect(await withTower.run("ticket", { op: "file", title: "t", text: "b", repo: "/nowhere" })).toEqual(refused("/nowhere names no folder"));
		expect(await withTower.run("ticket", { op: "file", repo: "/nowhere" })).toEqual(refused("file needs title, text"));
		expect(await withTower.run("ticket", { op: "list", repo: "/nowhere" })).toEqual(refused("/nowhere names no folder"));
		expect(await withTower.run("ticket", { op: "file" })).toEqual(refused("file needs title, text"));
		expect(await withTower.run("flight", { op: "watch", seconds: 3 })).toEqual(refused("watch needs 0 or 5 to 86400 seconds"));
		expect(await controller.run("flight", { op: "watch", seconds: 3 })).toEqual(refused("this workspace has no tower yet"));
	});

	test("a flight call that names its flight with id instead of flight is refused by naming flight, and runs nothing", async () => {
		const controller = await boot(CONTROLLER_ENV);
		expect(await controller.run("flight", { op: "start", id: "a" })).toEqual(refused("start needs flight"));
	});

	test("a controller without a tower refuses all its ticket operations but read, and all flight operations", async () => {
		const controller = await boot(CONTROLLER_ENV, { tower: false });
		const id = (await controller.server!.admin.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Fix the parser", body: "Make it accept tabs." })).id;
		const asked = [{ op: "list" }, { op: "file", title: "t", text: "b" }, { op: "note", ticket: id, text: "x" }, { op: "ready", tickets: [id] }, { op: "close", ticket: id, as: "dropped" }];
		for (const params of asked) expect(await controller.run("ticket", params)).toEqual(refused("this workspace has no tower yet"));
		const read = await controller.run("ticket", { op: "read", ticket: id });
		expect(read.isError).toBeUndefined();
		expect(read.text).toContain("Title: Fix the parser");
		const flights = [{ op: "new", flight: "a", title: "t", charter: "c" }, { op: "start", flight: "a" }, { op: "assign", flight: "a", ticket: id }, { op: "send", flight: "a", text: "x" }, { op: "close", flight: "a" }, { op: "status" }, { op: "updates" }, { op: "watch", seconds: 10 }];
		for (const params of flights) expect(await controller.run("flight", params)).toEqual(refused("this workspace has no tower yet"));
		expect((await controller.server!.admin.tickets.get(id)).ticket.state).toBe("new");
	});

	test("the controller's tower is read at each use, not once", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await controller.server!.admin.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "Fix the parser", body: "Make it accept tabs." });
		// The server has no delete-tower API. Snapshot and remove/re-insert the row in this rig's disposable database.
		const dbPath = path.join(controller.server!.running.home, "airport.db");
		const removeTower = (): { tower: Record<string, unknown>; state: Record<string, unknown> } => {
			const db = new Database(dbPath, { create: false });
			try {
				const tower = db.query("SELECT * FROM towers WHERE id = ?").get(controller.space) as Record<string, unknown>;
				const state = db.query("SELECT * FROM tower_state WHERE tower_id = ?").get(controller.space) as Record<string, unknown>;
				db.run("DELETE FROM tower_state WHERE tower_id = ?", [controller.space]);
				db.run("DELETE FROM towers WHERE id = ?", [controller.space]);
				return { tower, state };
			} finally {
				db.close();
			}
		};
		const restoreTower = ({ tower, state }: { tower: Record<string, unknown>; state: Record<string, unknown> }): void => {
			const tCols = Object.keys(tower);
			const sCols = Object.keys(state);
			const db = new Database(dbPath, { create: false });
			try {
				db.run(`INSERT INTO towers (${tCols.join(", ")}) VALUES (${tCols.map(() => "?").join(", ")})`, tCols.map(c => tower[c] as never));
				db.run(`INSERT INTO tower_state (${sCols.join(", ")}) VALUES (${sCols.map(() => "?").join(", ")})`, sCols.map(c => state[c] as never));
			} finally {
				db.close();
			}
		};
		const savedRow = removeTower();
		expect(await controller.run("ticket", { op: "list" })).toEqual(refused("this workspace has no tower yet"));
		restoreTower(savedRow);
		expect((await controller.run("ticket", { op: "list" })).text).toStartWith(LISTING);
		removeTower();
		expect(await controller.run("ticket", { op: "list" })).toEqual(refused("this workspace has no tower yet"));
		expect(await controller.run("flight", { op: "status" })).toEqual(refused("this workspace has no tower yet"));
	});

	test("an unreachable server is refused with a clear message", async () => {
		const controller = await boot({ ...CONTROLLER_ENV, AIRPORT_SERVER_URL: "http://127.0.0.1:1", AIRPORT_SERVER_URL_FILE: undefined });
		expect(await controller.run("ticket", { op: "list" })).toEqual(refused("the airport server could not be reached"));
		expect(await controller.run("flight", { op: "status" })).toEqual(refused("the airport server could not be reached"));
	}, 15_000);
});
