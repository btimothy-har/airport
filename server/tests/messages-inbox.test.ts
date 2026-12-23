import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import {
	ackNext,
	api,
	cleanupMessageFixture,
	setupMessageTower,
	type ControllerInboxResponse,
	type InboxUnreadCounts,
} from "./messages-fixture.ts";

afterEach(cleanupMessageFixture);

describe("controller inbox message_cursor, scrubbing, and schema", () => {
	test("marking inbox read with an exact message_cursor leaves newer pilot messages unread", async () => {
		const { srv, towerId, ctrl, pilotA, putFlight } = await setupMessageTower();
		await putFlight("owl-1", "t1");

		expect((await api(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "controller", text: "first" })).status).toBe(200);
		expect((await api(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "controller", text: "second" })).status).toBe(200);

		const before = await api<ControllerInboxResponse>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/inbox`);
		expect(before.body.counts.messages).toBe(2);
		const [m1, m2] = before.body.messages;

		const marked = await api<InboxUnreadCounts>(srv, ctrl, "POST", `/api/v1/towers/${towerId}/inbox/read`, {
			message_cursor: m1!.id,
		});
		expect(marked.status).toBe(200);
		expect(marked.body.messages).toBe(1);

		const after = await api<ControllerInboxResponse>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/inbox`);
		expect(after.body.counts.messages).toBe(1);
		expect(after.body.messages.map(m => m.id)).toEqual([m2!.id]);
		const state = await api<{ message_cursor: number }>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/controller`);
		expect(state.body.message_cursor).toBe(m1!.id);
	});

	test("message_cursor clamps to tower max id including controller messages, advances monotonically, and leaves later pilot messages unread", async () => {
		const { home, srv, towerId, ctrl, pilotA, putFlight } = await setupMessageTower([
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
		]);
		await putFlight("owl-1", "t1");

		expect((await api(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "controller", text: "pilot one" })).status).toBe(200);
		const firstInbox = await api<ControllerInboxResponse>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/inbox`);
		const pilotMsgId = firstInbox.body.messages[0]!.id;

		// Send a controller->pilot message so tower MAX(id) advances past the pilot message.
		const acked = ackNext(srv, pilotA, "t1", "idle_started");
		const sendCtrl = await api(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, {
			to: "owl-1",
			text: "controller reply",
		});
		await acked;
		expect(sendCtrl.status).toBe(200);

		const db = new Database(path.join(home, "airport.db"), { readonly: true });
		const maxId = db.query<{ max_id: number }, [string]>("SELECT MAX(id) AS max_id FROM messages WHERE tower_id = ?").get(towerId)!.max_id;
		db.close();
		expect(maxId).toBeGreaterThan(pilotMsgId);

		// Huge cursor clamps to tower MAX(id) (the controller->pilot message id).
		expect((await api(srv, ctrl, "POST", `/api/v1/towers/${towerId}/inbox/read`, { message_cursor: 99999 })).status).toBe(200);
		expect((await api<{ message_cursor: number }>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/controller`)).body.message_cursor).toBe(maxId);

		// Lower cursor must not move message_cursor backwards.
		expect((await api(srv, ctrl, "POST", `/api/v1/towers/${towerId}/inbox/read`, { message_cursor: pilotMsgId })).status).toBe(200);
		expect((await api<{ message_cursor: number }>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/controller`)).body.message_cursor).toBe(maxId);

		// A later pilot message still arrives unread.
		expect((await api(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "controller", text: "pilot two" })).status).toBe(200);
		const after = await api<ControllerInboxResponse>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/inbox`);
		expect(after.body.counts.messages).toBe(1);
		expect(after.body.messages.map(m => m.text)).toEqual(["pilot two"]);
		expect(after.body.messages[0]!.id).toBeGreaterThan(maxId);
	});

	test("inbox replaces unsafe bidi characters in message text with U+FFFD on read", async () => {
		const { srv, towerId, ctrl, pilotA, putFlight } = await setupMessageTower();
		await putFlight("owl-1", "t1");

		expect(
			(await api(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, {
				to: "controller",
				text: "check \u202ethis",
			})).status,
		).toBe(200);

		const inbox = await api<ControllerInboxResponse>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/inbox`);
		expect(inbox.body.messages).toHaveLength(1);
		expect(inbox.body.messages[0]!.text).toBe("check \uFFFDthis");
	});

	test("fresh database schema creates messages table with expected columns and sender constraints", async () => {
		const { home, towerId } = await setupMessageTower();

		const db = new Database(path.join(home, "airport.db"));
		try {
			const tables = new Set(
				db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name),
			);
			expect(tables.has("messages")).toBe(true);

			const colsOf = (table: string) =>
				db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(c => c.name);
			expect(colsOf("messages").sort()).toEqual(["at", "id", "recipient", "sender", "sender_kind", "text", "tower_id"]);

			for (const [label, senderKind, sender] of [
				["unknown sender_kind", "human", "alice"],
				["program with sender", "program", "airport"],
				["pilot without sender", "pilot", null],
				["controller without sender", "controller", null],
			] as const) {
				expect(
					() =>
						db.run(
							"INSERT INTO messages (tower_id, sender_kind, sender, recipient, text, at) VALUES (?, ?, ?, 'controller', 'x', 1)",
							[towerId, senderKind, sender],
						),
					label,
				).toThrow();
			}
		} finally {
			db.close();
		}
	});
});
