import { describe, expect, test } from "bun:test";
import type { ListedTicket as ServerListedTicket, Ticket as ServerTicket, TicketUpdate as ServerTicketUpdate, TicketView as ServerTicketView } from "../../../client/index.ts";
import { toFlight, toListedTicket, toNewsEntry, toTicketView } from "../../store/server-map.ts";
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
		closed_as: null,
		at: 1000,
		...overrides,
	};
}

describe("core/store/server-map explicit update kinds", () => {
	test("same-millisecond takeover followed by note maps latest_update to note and preserves takeover in log", () => {
		const takeover = sampleUpdate({ id: 3, state: "claimed", kind: "takeover", author: "t1/f2@term2", text: "taking over", at: 1000 });
		const note = sampleUpdate({ id: 4, state: null, kind: "note", author: "t1/f2@term2", text: "progress", at: 1000 });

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
			links: [{ id: 1, ticket_id: 1, kind: "branch", value: "feat/x", author: "t1/f2@term2", update_id: 4, at: 1000 }],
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
		expect(mapped.links).toEqual([
			{ id: 1, ticketId: 1, kind: "branch", value: "feat/x", author: "t1/f2@term2", updateId: 4, at: 1000 },
		]);
	});

	test.each([
		["filed", "filed"],
		["block", "blocked"],
		["done", "done"],
		["release", "let go"],
		["release_session_end", "released"],
	] as const)("toNewsEntry maps %s to %s", (kind, expected) => {
		expect(toNewsEntry(sampleUpdate({ kind })).kind).toBe(expected);
	});

	test.each([
		["rerank (empty)", sampleUpdate({ state: "ready", kind: "rerank", text: "" }), { type: "log", kind: "promoted", author: "t1/f1@term1", text: "", at: 1000 }],
		["return", sampleUpdate({ state: "ready", kind: "return", text: "reopen" }), { type: "log", kind: "released", author: "t1/f1@term1", text: "reopen", at: 1000 }],
		["release_session_end", sampleUpdate({ state: "ready", kind: "release_session_end", text: "ended" }), { type: "log", kind: "released", author: "t1/f1@term1", text: "ended", at: 1000 }],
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

	test("toFlight preserves callsign as id and server FlightId as flightId", () => {
		const mapped = toFlight({
			id: "fl_0123456789abcdef",
			callsign: "kestrel-42",
			pilot_agent_id: "ag_0123456789abcdef",
			title: "Nightly export",
			charter: "Ship export",
			repo: { key: "/work/repo", label: "repo", main: "/work/repo" },
			terminal: "t8",
			launched: 1_000,
			copy: { kind: "full", path: "/work/wt", branch: "wt/kestrel-42", base: "main" },
		});
		expect(mapped.id).toBe("kestrel-42");
		expect(mapped.flightId).toBe("fl_0123456789abcdef");
	});

	test("toListedTicket preserves holdingFlightId and holdingAgentId when present and omits them when absent", () => {
		const withIds = toListedTicket({
			ticket: sampleTicket({ holding_flight_id: "fl_0000000000000002", holding_agent_id: "ag_0000000000000002" }),
			latest_update: sampleUpdate(),
			done_by: null,
			under: null,
			open_waits_for: [],
			labels: [],
		});
		expect(withIds.holdingFlightId).toBe("fl_0000000000000002");
		expect(withIds.holdingAgentId).toBe("ag_0000000000000002");
		const withoutIds = toListedTicket({
			ticket: sampleTicket({ holder: null }),
			latest_update: sampleUpdate(),
			done_by: null,
			under: null,
			open_waits_for: [],
			labels: [],
		});
		expect(withoutIds.holdingFlightId).toBeUndefined();
		expect(withoutIds.holdingAgentId).toBeUndefined();
	});
});
