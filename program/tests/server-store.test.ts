import { describe, expect, test } from "bun:test";
import type { ListedTicket as ServerListedTicket, Ticket as ServerTicket, TicketState as ServerTicketState, TicketUpdate as ServerTicketUpdate, TicketView as ServerTicketView } from "../../client/index.ts";
import type { LogKind } from "../../core/store/tickets/types.ts";
import { toListedTicket, toTicketView } from "../server-store.ts";

function makeTicket(overrides: Partial<ServerTicket> = {}): ServerTicket {
	return {
		id: 1,
		place_key: "/repo/.git",
		place_label: "alpha",
		title: "Work",
		body: "Details",
		state: "ready",
		rank: 1,
		filed_by: "controller:sp1",
		holder: null,
		assigned_to: null,
		claimed_at: null,
		branch: null,
		pull: null,
		closed_as: null,
		parent: null,
		created_at: 100,
		updated_at: 200,
		...overrides,
	};
}

function makeUpdate(overrides: Partial<ServerTicketUpdate> = {}): ServerTicketUpdate {
	return {
		id: 1,
		ticket_id: 1,
		state: "new",
		author: "controller:sp1",
		text: "",
		branch: null,
		pull: null,
		closed_as: null,
		at: 100,
		...overrides,
	};
}

describe("program/server-store shared ticket update classifier", () => {
	const cases: Array<{
		name: string;
		ticket: Partial<ServerTicket>;
		updates: ServerTicketUpdate[];
		expectedLatest: ReturnType<typeof toListedTicket>["latest"];
		expectedViewLogKinds: LogKind[];
		expectedViewNoteBodies: string[];
	}> = [
		{
			name: "initial filing",
			ticket: { state: "new" },
			updates: [makeUpdate({ id: 1, state: "new", text: "auto-filed", at: 100 })],
			expectedLatest: { type: "log", kind: "filed", author: "controller:sp1", text: "", at: 100 },
			expectedViewLogKinds: ["filed"],
			expectedViewNoteBodies: [],
		},
		{
			name: "note on new",
			ticket: { state: "new" },
			updates: [
				makeUpdate({ id: 1, state: "new", at: 100 }),
				makeUpdate({ id: 2, state: "new", text: "clarification", at: 110 }),
			],
			expectedLatest: { type: "note", author: "controller:sp1", at: 110 },
			expectedViewLogKinds: ["filed"],
			expectedViewNoteBodies: ["clarification"],
		},
		{
			name: "promote with text",
			ticket: { state: "ready" },
			updates: [
				makeUpdate({ id: 1, state: "new", at: 100 }),
				makeUpdate({ id: 2, state: "ready", text: "priority for sprint", at: 120 }),
			],
			expectedLatest: { type: "log", kind: "promoted", author: "controller:sp1", text: "priority for sprint", at: 120 },
			expectedViewLogKinds: ["filed", "promoted"],
			expectedViewNoteBodies: ["priority for sprint"],
		},
		{
			name: "note on ready",
			ticket: { state: "ready" },
			updates: [
				makeUpdate({ id: 1, state: "new", at: 100 }),
				makeUpdate({ id: 2, state: "ready", at: 120 }),
				makeUpdate({ id: 3, state: "ready", text: "extra context", at: 130 }),
			],
			expectedLatest: { type: "note", author: "controller:sp1", at: 130 },
			expectedViewLogKinds: ["filed", "promoted"],
			expectedViewNoteBodies: ["extra context"],
		},
		{
			name: "claim with text",
			ticket: { state: "claimed", holder: "sp1/f1@t1", claimed_at: 140 },
			updates: [
				makeUpdate({ id: 1, state: "new", at: 100 }),
				makeUpdate({ id: 2, state: "ready", at: 120 }),
				makeUpdate({ id: 3, state: "claimed", author: "sp1/f1@t1", text: "starting", at: 140 }),
			],
			expectedLatest: { type: "log", kind: "claimed", author: "sp1/f1@t1", text: "", at: 140 },
			expectedViewLogKinds: ["filed", "promoted", "claimed"],
			expectedViewNoteBodies: ["starting"],
		},
		{
			name: "holder note after controller note on claimed ticket",
			ticket: { state: "claimed", holder: "sp1/f1@t1", claimed_at: 140 },
			updates: [
				makeUpdate({ id: 1, state: "new", at: 100 }),
				makeUpdate({ id: 2, state: "ready", at: 120 }),
				makeUpdate({ id: 3, state: "claimed", author: "sp1/f1@t1", text: "starting", at: 140 }),
				makeUpdate({ id: 4, state: "claimed", author: "controller:sp1", text: "check-in", at: 150 }),
				makeUpdate({ id: 5, state: "claimed", author: "sp1/f1@t1", text: "making progress", at: 160 }),
			],
			expectedLatest: { type: "note", author: "sp1/f1@t1", at: 160 },
			expectedViewLogKinds: ["filed", "promoted", "claimed"],
			expectedViewNoteBodies: ["starting", "check-in", "making progress"],
		},
		{
			name: "take-over claim by another pilot",
			ticket: { state: "claimed", holder: "sp1/f2@t2", claimed_at: 170 },
			updates: [
				makeUpdate({ id: 1, state: "new", at: 100 }),
				makeUpdate({ id: 2, state: "ready", at: 120 }),
				makeUpdate({ id: 3, state: "claimed", author: "sp1/f1@t1", at: 140 }),
				makeUpdate({ id: 4, state: "claimed", author: "sp1/f2@t2", text: "taking over", at: 170 }),
			],
			expectedLatest: { type: "log", kind: "claimed", author: "sp1/f2@t2", text: "", at: 170 },
			expectedViewLogKinds: ["filed", "promoted", "claimed", "claimed"],
			expectedViewNoteBodies: ["taking over"],
		},
		{
			name: "note by new holder after take-over",
			ticket: { state: "claimed", holder: "sp1/f2@t2", claimed_at: 170 },
			updates: [
				makeUpdate({ id: 1, state: "new", at: 100 }),
				makeUpdate({ id: 2, state: "ready", at: 120 }),
				makeUpdate({ id: 3, state: "claimed", author: "sp1/f1@t1", at: 140 }),
				makeUpdate({ id: 4, state: "claimed", author: "sp1/f2@t2", text: "taking over", at: 170 }),
				makeUpdate({ id: 5, state: "claimed", author: "sp1/f2@t2", text: "progress update", at: 180 }),
			],
			expectedLatest: { type: "note", author: "sp1/f2@t2", at: 180 },
			expectedViewLogKinds: ["filed", "promoted", "claimed", "claimed"],
			expectedViewNoteBodies: ["taking over", "progress update"],
		},
		{
			name: "note on blocked",
			ticket: { state: "blocked", holder: "sp1/f1@t1", claimed_at: 140 },
			updates: [
				makeUpdate({ id: 1, state: "new", at: 100 }),
				makeUpdate({ id: 2, state: "ready", at: 120 }),
				makeUpdate({ id: 3, state: "claimed", author: "sp1/f1@t1", at: 140 }),
				makeUpdate({ id: 4, state: "blocked", author: "sp1/f1@t1", text: "waiting on API", at: 150 }),
				makeUpdate({ id: 5, state: "blocked", author: "sp1/f1@t1", text: "still waiting", at: 160 }),
			],
			expectedLatest: { type: "note", author: "sp1/f1@t1", at: 160 },
			expectedViewLogKinds: ["filed", "promoted", "claimed", "blocked"],
			expectedViewNoteBodies: ["still waiting"],
		},
		{
			name: "unblock from blocked to claimed",
			ticket: { state: "claimed", holder: "sp1/f1@t1", claimed_at: 140 },
			updates: [
				makeUpdate({ id: 1, state: "new", at: 100 }),
				makeUpdate({ id: 2, state: "ready", at: 120 }),
				makeUpdate({ id: 3, state: "claimed", author: "sp1/f1@t1", at: 140 }),
				makeUpdate({ id: 4, state: "blocked", author: "sp1/f1@t1", text: "waiting on API", at: 150 }),
				makeUpdate({ id: 5, state: "claimed", author: "sp1/f1@t1", text: "API ready", at: 180 }),
			],
			expectedLatest: { type: "log", kind: "claimed", author: "sp1/f1@t1", text: "", at: 180 },
			expectedViewLogKinds: ["filed", "promoted", "claimed", "blocked", "claimed"],
			expectedViewNoteBodies: ["API ready"],
		},
		{
			name: "release from claimed keeps reason",
			ticket: { state: "ready", holder: null, claimed_at: null },
			updates: [
				makeUpdate({ id: 1, state: "new", at: 100 }),
				makeUpdate({ id: 2, state: "ready", at: 120 }),
				makeUpdate({ id: 3, state: "claimed", author: "sp1/f1@t1", at: 140 }),
				makeUpdate({ id: 4, state: "ready", author: "sp1/f1@t1", text: "blocked by infra", at: 190 }),
			],
			expectedLatest: { type: "log", kind: "released", author: "sp1/f1@t1", text: "blocked by infra", at: 190 },
			expectedViewLogKinds: ["filed", "promoted", "claimed", "released"],
			expectedViewNoteBodies: [],
		},
		{
			name: "note on done",
			ticket: { state: "done", holder: "sp1/f1@t1", claimed_at: 140 },
			updates: [
				makeUpdate({ id: 1, state: "new", at: 100 }),
				makeUpdate({ id: 2, state: "ready", at: 120 }),
				makeUpdate({ id: 3, state: "claimed", author: "sp1/f1@t1", at: 140 }),
				makeUpdate({ id: 4, state: "done", author: "sp1/f1@t1", text: "all green", at: 200 }),
				makeUpdate({ id: 5, state: "done", author: "controller:sp1", text: "reviewing now", at: 210 }),
			],
			expectedLatest: { type: "note", author: "controller:sp1", at: 210 },
			expectedViewLogKinds: ["filed", "promoted", "claimed", "done"],
			expectedViewNoteBodies: ["all green", "reviewing now"],
		},
		{
			name: "closed with reason and text",
			ticket: { state: "closed", closed_as: "merged" },
			updates: [
				makeUpdate({ id: 1, state: "new", at: 100 }),
				makeUpdate({ id: 2, state: "closed", author: "controller:sp1", closed_as: "merged", text: "merged in pr#99", at: 220 }),
			],
			expectedLatest: { type: "log", kind: "closed", author: "controller:sp1", text: "merged", at: 220 },
			expectedViewLogKinds: ["filed", "closed"],
			expectedViewNoteBodies: [],
		},
	];

	for (const c of cases) {
		test(c.name, () => {
			const ticket = makeTicket(c.ticket);
			const latestUpdate = c.updates[c.updates.length - 1];
			const previousState: ServerTicketState | null = c.updates.length >= 2 ? c.updates[c.updates.length - 2].state : null;
			const listedItem: ServerListedTicket = {
				ticket,
				latest_update: latestUpdate,
				previous_state: previousState,
				under: null,
				open_waits_for: [],
				labels: [],
			};
			const listed = toListedTicket(listedItem);
			expect(listed.latest).toEqual(c.expectedLatest);

			const viewInput: ServerTicketView = {
				ticket,
				updates: c.updates,
				children: [],
				parent_ref: null,
				waits_for: [],
				labels: [],
			};
			const view = toTicketView(viewInput);
			expect(view.log.map(entry => entry.kind)).toEqual(c.expectedViewLogKinds);
			expect(view.notes.map(note => note.body)).toEqual(c.expectedViewNoteBodies);
		});
	}
});
