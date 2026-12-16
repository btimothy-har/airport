/**
 * The checks the ticket and flight tools make before an operation runs: role, fields and tower.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { paths } from "../../../core/store/store.ts";
import { gitSandbox, flight } from "../../../testing/world.ts";
import { TICKET_FILE } from "../../../core/store/tickets/schema.ts";
import { TicketError } from "../../../core/store/tickets/types.ts";
import { NOW, SPACE, CONTROLLER_NAME, LISTING, ALPHA, BRAVO, CONTROLLER_ENV, FLIGHT_ENV, boot, refused, filed, claimed, closeRigs } from "../../../testing/extension-rig.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("ticket and flight checks", () => {
	test("a role's refusal comes before the missing fields and the tower, and says which role cannot do what", async () => {
		const flight = await boot(FLIGHT_ENV);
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
			const rig = await boot(who === "controller" ? CONTROLLER_ENV : FLIGHT_ENV);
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
		const id = filed(controller.tickets);
		expect(await controller.run("ticket", { op: "read", ticket: 0 })).toEqual(refused("no ticket #0"));
		expect(await controller.run("ticket", { op: "file", title: "  ", text: "b" })).toEqual(refused("a ticket needs a title of one line, 1 to 120 characters"));
		expect(await controller.run("ticket", { op: "file", title: "t", text: " \n" })).toEqual(refused("a ticket needs a text of 1 to 8000 characters"));
		for (const params of [{ op: "note", ticket: id, text: "  " }, { op: "note", ticket: 0, text: "x" }, { op: "close", ticket: 0, as: "merged" }, { op: "ready", tickets: [0] }]) {
			expect((await controller.run("ticket", params)).text).not.toMatch(/^(note|close|ready) needs /);
		}
		controller.program({ out: "ran" });
		for (const params of [{ op: "send", flight: " ", text: " " }, { op: "new", flight: " ", title: " ", charter: " " }, { op: "start", flight: " " }, { op: "assign", flight: "a", ticket: 0 }, { op: "close", flight: " " }]) {
			expect(await controller.run("flight", params)).toEqual({ text: "ran" });
		}
		expect(controller.calls()).toHaveLength(5);
		const flight = await boot(FLIGHT_ENV);
		const mine = claimed(flight.tickets);
		expect(await flight.run("ticket", { op: "claim", ticket: 0 })).toEqual(refused("no ticket #0"));
		const given = [{ op: "note", ticket: mine, text: "  " }, { op: "done", tickets: [mine], text: "  " }, { op: "note", ticket: 0, text: "x" }, { op: "done", tickets: [0], text: "x" }];
		for (const params of given) expect((await flight.run("ticket", params)).text).not.toMatch(/^(note|done) needs /);
	});

	test("a lone ticket of 0 is given like a 0 in tickets, so the controller's ready reaches the store, which answers in its own words", async () => {
		const controller = await boot(CONTROLLER_ENV);
		expect(await controller.run("ticket", { op: "ready", ticket: 0 })).toEqual(refused("no ticket #0"));
	});

	test("a lone ticket of 0 is given like a 0 in tickets, so a flight's done reaches the store, which answers in its own words", async () => {
		const flight = await boot(FLIGHT_ENV);
		expect(await flight.run("ticket", { op: "done", ticket: 0, text: "x" })).toEqual(refused("no ticket #0"));
	});

	test("a parent of 0 is given, so it reaches the store, which answers in its own words", async () => {
		const controller = await boot(CONTROLLER_ENV);
		expect(await controller.run("ticket", { op: "file", title: "t", text: "b", parent: 0 })).toEqual(refused("no ticket #0"));
		filed(controller.tickets);
		expect(await controller.run("ticket", { op: "under", ticket: 1, parent: 0 })).toEqual(refused("no ticket #0"));
		const flight = await boot(FLIGHT_ENV);
		expect(await flight.run("ticket", { op: "file", title: "t", text: "b", parent: 0 })).toEqual(refused("no ticket #0"));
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
		expect(await withTower.run("ticket", { op: "file", title: "t", text: "b", repo: "/nowhere" })).toEqual(refused("/nowhere names no folder, or a bare repository"));
		expect(await withTower.run("ticket", { op: "file", repo: "/nowhere" })).toEqual(refused("file needs title, text"));
		expect(await withTower.run("ticket", { op: "list", repo: "/nowhere" })).toEqual(refused("/nowhere names no folder, or a bare repository"));
		withTower.tower({ repo: undefined });
		expect(await withTower.run("ticket", { op: "file" })).toEqual(refused("file needs title, text"));
		expect(await withTower.run("flight", { op: "watch", seconds: 3 })).toEqual(refused("watch needs 0 or 5 to 86400 seconds"));
		expect(await controller.run("flight", { op: "watch", seconds: 3 })).toEqual(refused("this workspace has no tower yet"));
		expect(controller.calls()).toEqual([]);
		expect(withTower.calls()).toEqual([]);
	});

	test("a flight call that names its flight with id instead of flight is refused by naming flight, and runs nothing", async () => {
		const controller = await boot(CONTROLLER_ENV);
		expect(await controller.run("flight", { op: "start", id: "a" })).toEqual(refused("start needs flight"));
		expect(controller.calls()).toEqual([]);
	});

	test("a flight's operations need no tower; a controller without a store refuses all its ticket operations but read, and all flight operations", async () => {
		const flight = await boot(FLIGHT_ENV);
		expect(await flight.run("ticket", { op: "list" })).toEqual({ text: "No tickets." });
		expect(await flight.run("ticket", { op: "file", title: "t", text: "b" })).toEqual({ text: "filed #1: the controller decides when it is ready" });
		flight.tickets.ready(ALPHA.key, [1], CONTROLLER_NAME, NOW);
		expect(await flight.run("ticket", { op: "claim", ticket: 1 })).toEqual({ text: "claimed #1" });

		const controller = await boot(CONTROLLER_ENV, { tower: false });
		const id = filed(controller.tickets);
		const asked = [{ op: "list" }, { op: "file", title: "t", text: "b" }, { op: "note", ticket: id, text: "x" }, { op: "ready", tickets: [id] }, { op: "close", ticket: id, as: "dropped" }];
		for (const params of asked) expect(await controller.run("ticket", params)).toEqual(refused("this workspace has no tower yet"));
		expect((await controller.run("ticket", { op: "read", ticket: id })).text).toStartWith(`Ticket #${id} [new] in r, filed by controller:sp1`);
		const flights = [{ op: "new", flight: "a", title: "t", charter: "c" }, { op: "start", flight: "a" }, { op: "assign", flight: "a", ticket: id }, { op: "send", flight: "a", text: "x" }, { op: "close", flight: "a" }, { op: "status" }, { op: "updates" }, { op: "watch", seconds: 10 }];
		for (const params of flights) expect(await controller.run("flight", params)).toEqual(refused("this workspace has no tower yet"));
		expect(controller.calls()).toEqual([]);
		expect(controller.tickets.watch(SPACE)).toBe(30);
		expect(controller.tickets.get(id).state).toBe("new");
	});

	test("the controller's tower is read at each use, not once", async () => {
		const controller = await boot(CONTROLLER_ENV, { tower: false });
		filed(controller.tickets);
		expect(await controller.run("ticket", { op: "list" })).toEqual(refused("this workspace has no tower yet"));
		controller.tower({});
		expect((await controller.run("ticket", { op: "list" })).text).toStartWith(LISTING);
		controller.tower({ repo: undefined, flights: [flight("x", { repo: BRAVO })] });
		// What the controller filed in a repository it has no flight in is listed too.
		expect(await controller.run("ticket", { op: "list" })).toEqual({ text: [LISTING, "r:", "#1 [new] Fix the parser"].join("\n") });
		controller.tower(null);
		expect(await controller.run("ticket", { op: "list" })).toEqual(refused("this workspace has no tower yet"));
		expect(await controller.run("flight", { op: "status" })).toEqual(refused("this workspace has no tower yet"));
	});

	test("an unreadable tower store is refused with its own message, and an error that is no refusal is thrown on to omp", async () => {
		const controller = await boot(CONTROLLER_ENV);
		fs.writeFileSync(paths(controller.home, SPACE).store, "{ not json");
		expect(await controller.run("ticket", { op: "list" })).toEqual(refused(`tower store is unreadable: ${paths(controller.home, SPACE).store}`));
		expect(await controller.run("flight", { op: "status" })).toEqual(refused(`tower store is unreadable: ${paths(controller.home, SPACE).store}`));

		// A folder where the ticket file should be: opening it fails with an error of SQLite's, which is neither store's refusal.
		const broken = await boot(CONTROLLER_ENV);
		fs.mkdirSync(path.join(broken.home, TICKET_FILE));
		await expect(broken.run("ticket", { op: "list" })).rejects.toThrow();
		await expect(broken.run("flight", { op: "watch", seconds: 10 })).rejects.toThrow();
		const flight = await boot(FLIGHT_ENV);
		fs.mkdirSync(path.join(flight.home, TICKET_FILE));
		await expect(flight.run("ticket", { op: "list" })).rejects.toThrow();

		// A refusal of the ticket store in a flight operation is passed on as it is.
		const newer = await boot(CONTROLLER_ENV);
		newer.hooks.override.setWatch = () => {
			throw new TicketError("airport.db has version 2, which this airport does not read (it reads 1): restart this session if a newer airport is installed");
		};
		expect(await newer.run("flight", { op: "watch", seconds: 10 })).toEqual(refused("airport.db has version 2, which this airport does not read (it reads 1): restart this session if a newer airport is installed"));
	});
});
