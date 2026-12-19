import { describe, expect, test } from "bun:test";
import type { ListedTicket as ServerListedTicket, Ticket as ServerTicket, TicketUpdate as ServerTicketUpdate, TicketView as ServerTicketView } from "../../../client/index.ts";
import { SERVER_OLDER_MESSAGE } from "../../format/text.ts";
import { requireUpdateKind, toListedTicket, toNewsEntry, toTicketView } from "../../store/server-map.ts";
import { AirportError } from "../../store/store.ts";
function sampleTicket(overrides: Partial<ServerTicket> = {}): ServerTicket {
	return {
		id: 1,
		place_key: "/work/repo",
		place_label: "Repo",
		title: "Example",
		body: "Details",
		state: "claimed",
		rank: null,
		filed_by: "human",
		holder: "t1/f2@term2",
		assigned_to: null,
		claimed_at: 1000,
		branch: null,
		pull: null,
		closed_as: null,
		parent: null,
		created_at: 900,
		updated_at: 1000,
		...overrides,
	};
}

function sampleUpdate(overrides: Partial<ServerTicketUpdate> = {}): ServerTicketUpdate {
	return {
		id: 1,
		ticket_id: 1,
		state: "claimed",
		kind: "claim",
		author: "t1/f1@term1",
		text: "",
		branch: null,
		pull: null,
		closed_as: null,
		at: 1000,
		...overrides,
	};
}

describe("core/store/server-map explicit update kinds", () => {
	test("same-millisecond takeover followed by note maps latest_update to note and preserves takeover in log", () => {
		const takeover = sampleUpdate({ id: 3, state: "claimed", kind: "takeover", author: "t1/f2@term2", text: "taking over", at: 1000 });
		const note = sampleUpdate({ id: 4, state: "claimed", kind: "note", author: "t1/f2@term2", text: "progress", at: 1000 });

		const listed: ServerListedTicket = {
			ticket: sampleTicket({ holder: "t1/f2@term2", claimed_at: 1000 }),
			latest_update: note,
			done_by: null,
			under: null,
			open_waits_for: [],
			labels: [],
		};
		expect(toListedTicket(listed).latest).toEqual({ type: "note", author: "t1/f2@term2", at: 1000 });

		const view: ServerTicketView = {
			ticket: sampleTicket({ holder: "t1/f2@term2", claimed_at: 1000 }),
			updates: [
				sampleUpdate({ id: 1, state: "new", kind: "filed", author: "human", text: "filed", at: 900 }),
				sampleUpdate({ id: 2, state: "ready", kind: "promote", author: "controller:t1", text: "", at: 950 }),
				takeover,
				note,
			],
			children: [],
			parent_ref: null,
			waits_for: [],
			labels: [],
		};
		const mapped = toTicketView(view);
		expect(mapped.log.map(entry => [entry.kind, entry.author])).toEqual([
			["filed", "human"],
			["promoted", "controller:t1"],
			["claimed", "t1/f2@term2"],
		]);
		expect(mapped.notes.map(n => [n.id, n.body])).toEqual([
			[3, "taking over"],
			[4, "progress"],
		]);
	});

	test.each([
		["filed", "filed"],
		["block", "blocked"],
		["done", "done"],
		["release", "let go"],
		["release_session_end", "released"],
		["release_workspace_gone", "released"],
	] as const)("toNewsEntry maps %s to %s", (kind, expected) => {
		expect(toNewsEntry(sampleUpdate({ kind })).kind).toBe(expected);
	});

	test.each([
		["rerank (empty)", sampleUpdate({ state: "ready", kind: "rerank", text: "" }), { type: "log", kind: "promoted", author: "t1/f1@term1", text: "", at: 1000 }],
		["return", sampleUpdate({ state: "ready", kind: "return", text: "reopen" }), { type: "log", kind: "released", author: "t1/f1@term1", text: "reopen", at: 1000 }],
		["release_session_end", sampleUpdate({ state: "ready", kind: "release_session_end", text: "ended" }), { type: "log", kind: "released", author: "t1/f1@term1", text: "ended", at: 1000 }],
		["release_workspace_gone", sampleUpdate({ state: "ready", kind: "release_workspace_gone", text: "gone" }), { type: "log", kind: "released", author: "t1/f1@term1", text: "gone", at: 1000 }],
		["empty legacy blocked note", sampleUpdate({ state: "blocked", kind: "note", text: "" }), { type: "log", kind: "blocked", author: "t1/f1@term1", text: "", at: 1000 }],
	] as const)("toListedTicket maps %s", (_label, update, expectedLatest) => {
		const listed = toListedTicket({
			ticket: sampleTicket(),
			latest_update: update,
			done_by: null,
			under: null,
			open_waits_for: [],
			labels: [],
		});
		expect(listed.latest).toEqual(expectedLatest);
	});

	test("missing update kind from an older server throws SERVER_OLDER_MESSAGE with server_older kind", () => {
		const withoutKind = { ...sampleUpdate() } as Partial<ServerTicketUpdate>;
		delete withoutKind.kind;
		const stale = withoutKind as ServerTicketUpdate;
		const expected = new AirportError(SERVER_OLDER_MESSAGE, "server_older");

		for (const call of [
			() => requireUpdateKind(stale),
			() => toListedTicket({ ticket: sampleTicket(), latest_update: stale, done_by: null, under: null, open_waits_for: [], labels: [] }),
			() => toTicketView({ ticket: sampleTicket(), updates: [stale], children: [], parent_ref: null, waits_for: [], labels: [] }),
			() => toNewsEntry(stale),
		]) {
			try {
				call();
				expect.unreachable("should have thrown");
			} catch (err) {
				expect(err).toEqual(expected);
				expect((err as AirportError).kind).toBe("server_older");
			}
		}
	});
});
