import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import {
	ackNext,
	api,
	cleanupMessageFixture,
	openMessageSse,
	setupMessageTower,
	withdrawNext,
	type Err,
	type Inbox,
	type SendRes,
} from "./messages-fixture.ts";

afterEach(cleanupMessageFixture);

describe("direct messages logging, long controller messages, and SSE", () => {
	test("pilot to controller stores a trimmed direct message, updates inbox, and emits message_created and inbox_unread_updated SSE", async () => {
		const { srv, towerId, ctrl, pilotA, putFlight } = await setupMessageTower();
		await putFlight("owl-1", "t1");
		const sse = await openMessageSse(srv, ctrl, `tower_id=${towerId}&scope=message_created,inbox_unread_updated`);
		try {
			const toCtrl = await api<SendRes>(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, {
				to: "controller",
				text: "  need ruling  ",
			});
			expect(toCtrl.status).toBe(200);
			expect(toCtrl.body).toEqual({ text: "sent to the controller: it reads it with its updates" });
			expect("delivery_id" in toCtrl.body).toBe(false);
			expect("outcome" in toCtrl.body).toBe(false);

			const inbox = (await api<Inbox>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/inbox`)).body;
			expect(inbox.counts).toEqual({ total: 1, updates: 0, messages: 1, conditions: 0 });
			expect(inbox.messages).toHaveLength(1);
			const msg = inbox.messages[0]!;
			expect(msg).toMatchObject({
				tower_id: towerId,
				sender_kind: "pilot",
				sender: "owl-1",
				recipient: "controller",
				text: "need ruling",
			});
			expect(typeof msg.at).toBe("number");
			expect(inbox.message_cursor).toBe(msg.id);

			await sse.waitFor(list =>
				list.some(f => f.event === "message_created") &&
				list.some(f => f.event === "inbox_unread_updated" && f.data.data.messages === 1),
			);
			expect(sse.frames.find(f => f.event === "message_created")?.data.data).toEqual({
				message_id: msg.id,
				tower_id: towerId,
				sender_kind: "pilot",
			});
			expect(sse.frames.find(f => f.event === "inbox_unread_updated")?.data.data).toEqual({
				tower_id: towerId,
				total: 1,
				updates: 0,
				messages: 1,
				conditions: 0,
			});
		} finally {
			sse.close();
		}
	});

	test("controller and pilot live flight sends log to messages, emit message_created, and stay out of controller inbox", async () => {
		const { home, srv, towerId, ctrl, pilotA, pilotB, putFlight } = await setupMessageTower([
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
			{ address: "t2", state: "live", status: { app: "omp", state: "working" } },
		]);
		await putFlight("owl-1", "t1");
		await putFlight("wren-2", "t2");

		const sse = await openMessageSse(srv, ctrl, `tower_id=${towerId}&scope=message_created,inbox_unread_updated`);
		try {
			const padded = `  ${"x".repeat(2005)}  `;
			const p1 = ackNext(srv, pilotA, "t1", "idle_started");
			const r1 = await api<SendRes>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "owl-1", text: padded });
			await p1;
			expect(r1.status).toBe(200);

			const p2 = ackNext(srv, pilotB, "t2", "queued_aside");
			const r2 = await api<SendRes>(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "wren-2", text: "  hi  " });
			await p2;
			expect(r2.status).toBe(200);

			const p3 = ackNext(srv, pilotB, "t2", "failed");
			const r3 = await api<Err>(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "wren-2", text: "fail" });
			await p3;
			expect(r3.status).toBe(409);

			await sse.waitFor(list => list.filter(f => f.event === "message_created").length === 3);
			const db = new Database(path.join(home, "airport.db"), { readonly: true });
			const rows = db
				.query<{ id: number; tower_id: string; sender_kind: string; sender: string | null; recipient: string; text: string }, [string]>(
					"SELECT id, tower_id, sender_kind, sender, recipient, text FROM messages WHERE tower_id = ? ORDER BY id ASC",
				)
				.all(towerId);
			db.close();
			expect(rows).toEqual([
				{ id: rows[0]!.id, tower_id: towerId, sender_kind: "controller", sender: "controller", recipient: "owl-1", text: padded },
				{ id: rows[1]!.id, tower_id: towerId, sender_kind: "pilot", sender: "owl-1", recipient: "wren-2", text: "hi" },
				{ id: rows[2]!.id, tower_id: towerId, sender_kind: "pilot", sender: "owl-1", recipient: "wren-2", text: "fail" },
			]);
			expect(sse.frames.filter(f => f.event === "message_created").map(f => f.data.data)).toEqual([
				{ message_id: rows[0]!.id, tower_id: towerId, sender_kind: "controller" },
				{ message_id: rows[1]!.id, tower_id: towerId, sender_kind: "pilot" },
				{ message_id: rows[2]!.id, tower_id: towerId, sender_kind: "pilot" },
			]);

			const inbox = (await api<Inbox>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/inbox`)).body;
			expect(inbox.counts.messages).toBe(0);
			expect(inbox.messages).toEqual([]);

			// Sentinel pilot->controller message proves neither earlier send emitted inbox_unread_updated.
			expect((await api<SendRes>(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "controller", text: "sentinel" })).status).toBe(200);
			await sse.waitFor(list => list.some(f => f.event === "inbox_unread_updated" && f.data.data.messages === 1));
			const unreadFrames = sse.frames.filter(f => f.event === "inbox_unread_updated");
			expect(unreadFrames).toHaveLength(1);
			expect(unreadFrames[0]!.data.data.messages).toBe(1);
		} finally {
			sse.close();
		}
	});

	test("long controller message is delivered to the live flight and stored whole in messages", async () => {
		const { home, srv, towerId, ctrl, pilotA, putFlight } = await setupMessageTower([
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
		]);
		await putFlight("owl-1", "t1");

		const longText = "a".repeat(10_000);
		const acked = ackNext(srv, pilotA, "t1", "idle_started");
		const res = await api<SendRes>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, {
			to: "owl-1",
			text: longText,
		});
		const delivery = await acked;
		expect(res).toEqual({
			status: 200,
			body: { delivery_id: delivery.id, outcome: "idle_started", text: "sent to owl-1" },
		});
		expect(delivery.payload).toBe(longText);

		const db = new Database(path.join(home, "airport.db"), { readonly: true });
		const rows = db
			.query<{ sender_kind: string; sender: string | null; recipient: string; text: string }, [string]>(
				"SELECT sender_kind, sender, recipient, text FROM messages WHERE tower_id = ?",
			)
			.all(towerId);
		db.close();
		expect(rows).toEqual([
			{ sender_kind: "controller", sender: "controller", recipient: "owl-1", text: longText },
		]);
	});

	test("withdrawn pilot delivery returns 409", async () => {
		const { srv, towerId, ctrl, putFlight } = await setupMessageTower([
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
		]);
		await putFlight("owl-1", "t1");

		const withdraw = withdrawNext(srv, ctrl, "t1");
		const res = await api<Err>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, {
			to: "owl-1",
			text: "hello",
		});
		await withdraw;
		expect(res.status).toBe(409);
		expect(res.body.error).toBe("conflict");
	});
});
