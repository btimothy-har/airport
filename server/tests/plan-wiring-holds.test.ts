import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	ackPlanHold,
	api,
	cleanupWiringTests,
	type AnswerRes,
	type Deliveries,
	type EndRes,
	type Inbox,
	type Plan,
	setupFlight,
	waitPendingDelivery,
} from "./plan-wiring-fixture.ts";

afterEach(cleanupWiringTests);

describe("flight-keyed plan holds, answers, and size notices", () => {
	test("declined blocking item notifies controller inbox and refuse/approve deliver PlanHold", async () => {
		const ctx = await setupFlight(({ resultFile, finish }) => {
			fs.writeFileSync(resultFile, JSON.stringify({
				summary: "Found blocker",
				items: [{ kind: "blocking", title: "Null check", evidence: "line 5" }],
			}));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "done" });

		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, {
			answers: [{ item: "B1", disposition: "declined", reason: "handled upstream" }],
		})).status).toBe(200);
		const held = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "declining",
		});
		expect(held.body.outcome).toBe("held_for_controller");

		const inbox = (await api<Inbox>(ctx.srv, ctx.ctrl, "GET", `/api/v1/towers/${ctx.towerId}/inbox`)).body;
		expect(inbox.conditions.some(c => c.condition === "held" && c.hold_number === 1)).toBe(true);

		const ackRefuse = ackPlanHold(ctx.srv, ctx.pilot, ctx.pilotAgentId);
		const refused = await api<AnswerRes>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/plans/${planId}/answer`, {
			action: "refuse", hold: 1, words: "Please fix it here",
		});
		expect(refused.status).toBe(200);
		expect(String((await ackRefuse).payload)).toContain("Please fix it here");

		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, {
			answers: [{ item: "B1", disposition: "declined", reason: "really upstream" }],
		})).status).toBe(200);
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "declining again" });
		const ackApprove = ackPlanHold(ctx.srv, ctx.pilot, ctx.pilotAgentId);
		const approved = await api<AnswerRes>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/plans/${planId}/answer`, {
			action: "approve", hold: 2, words: "Accepted upstream",
		});
		await ackApprove;
		expect(approved.body.plan.state).toBe("complete");
	});

	test("controller approve and person /act answer both launch background check once when another item was fixed", async () => {
		const ctx = await setupFlight(({ runIndex, resultFile, finish }) => {
			if (runIndex === 1) {
				fs.writeFileSync(resultFile, JSON.stringify({
					summary: "Two blockers",
					items: [
						{ kind: "blocking", title: "Fixable bug", evidence: "line 1" },
						{ kind: "blocking", title: "Declinable item", evidence: "line 2" },
					],
				}));
			} else {
				fs.writeFileSync(resultFile, JSON.stringify({
					summary: "B1 resolved",
					statuses: [{ id: "B1", status: "resolved", evidence: "verified fixed" }],
					new_blocking: [],
				}));
			}
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "l1" });
		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, {
			answers: [
				{ item: "B1", disposition: "fixed", places: ["app.txt:1"] },
				{ item: "B2", disposition: "declined", reason: "accepted risk" },
			],
		})).status).toBe(200);
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "fixed B1, declining B2" });

		// Pilot and controller cannot use /act answer.
		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "answer", action: "approve", words: "no", holds: 1 },
		})).status).toBe(403);
		expect((await api(ctx.srv, ctx.ctrl, "POST", `/api/v1/plans/${planId}/act`, {
			by: "controller", act: { op: "answer", action: "approve", words: "no", holds: 1 },
		})).status).toBe(403);

		// Person answers from flight terminal via /act: closes B2, starts check once for B1, mails NO plan_hold.
		const personAns = await api<Plan>(ctx.srv, ctx.srv.humanToken, "POST", `/api/v1/plans/${planId}/act`, {
			by: "person", act: { op: "answer", action: "approve", words: "Accept B2", holds: 1 },
		});
		expect(personAns.status).toBe(200);
		expect(personAns.body.steps[0]!.items?.find(i => i.id === "B2")?.state).toBe("accepted");
		const checkDeliv = await waitPendingDelivery(ctx.srv, ctx.pilot, ctx.pilotAgentId, "plan_check");
		expect((checkDeliv.payload as Record<string, unknown>).outcome).toBe("completed");
		expect(ctx.herdr.runs.length).toBe(2);
		const allDelivs = (await api<Deliveries>(ctx.srv, ctx.pilot, "GET", `/api/v1/deliveries?recipient_agent_id=${ctx.pilotAgentId}&state=pending`)).body.deliveries ?? [];
		expect(allDelivs.some(d => d.kind === "plan_hold")).toBe(false);
		expect((await api<Plan>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/by-flight/${ctx.flightId}`)).body.state).toBe("complete");
	});

	test("third look holds for controller (blocking_standing), appears in inbox, and approve completes", async () => {
		const ctx = await setupFlight(({ runIndex, resultFile, finish }) => {
			if (runIndex === 1) {
				fs.writeFileSync(resultFile, JSON.stringify({
					summary: "look 1", items: [{ kind: "blocking", title: "Bug", evidence: "e1" }],
				}));
			} else {
				fs.writeFileSync(resultFile, JSON.stringify({
					summary: `look ${runIndex}`,
					statuses: [{ id: "B1", status: "still_standing", evidence: "still broken" }],
					new_blocking: [],
				}));
			}
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "l1" });
		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, {
			answers: [{ item: "B1", disposition: "fixed", places: ["app.txt:1"] }],
		})).status).toBe(200);
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "l2" });
		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, {
			answers: [{ item: "B1", disposition: "fixed", places: ["app.txt:1"] }],
		})).status).toBe(200);
		const r3 = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "l3" });
		expect(r3.body.outcome).toBe("held_for_controller");
		expect(r3.body.plan.hold?.reason).toBe("blocking_standing");

		const inbox = (await api<Inbox>(ctx.srv, ctx.ctrl, "GET", `/api/v1/towers/${ctx.towerId}/inbox`)).body;
		expect(inbox.conditions.some(c => c.condition === "held" && c.hold_number === 1)).toBe(true);

		const ack = ackPlanHold(ctx.srv, ctx.pilot, ctx.pilotAgentId);
		const approved = await api<AnswerRes>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/plans/${planId}/answer`, {
			action: "approve", hold: 1, words: "Ship with known issue",
		});
		await ack;
		expect(approved.body.plan.state).toBe("complete");
	});

	test("size notice posts under program sender kind and reaches controller inbox without blocking", async () => {
		const ctx = await setupFlight(({ resultFile, finish }) => {
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [] }));
			finish(0);
		});
		const ac = new AbortController();
		const sseRes = await fetch(
			`${ctx.srv.url}/api/v1/events?tower_id=${ctx.towerId}&scope=message_created,inbox_unread_updated`,
			{ headers: { authorization: `Bearer ${ctx.ctrl}` }, signal: ac.signal },
		);
		expect(sseRes.status).toBe(200);
		const reader = sseRes.body!.getReader();
		const dec = new TextDecoder();
		const frames: Array<{ event?: string; data: { type: string; data: Record<string, unknown> } }> = [];
		const waiters: Array<() => void> = [];
		const notify = () => {
			while (waiters.length) waiters.pop()!();
		};
		let buf = "";
		void (async () => {
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					buf += dec.decode(value, { stream: true });
					for (let sep = buf.indexOf("\n\n"); sep !== -1; sep = buf.indexOf("\n\n")) {
						const block = buf.slice(0, sep);
						buf = buf.slice(sep + 2);
						let event: string | undefined;
						const dataLines: string[] = [];
						for (const line of block.split("\n")) {
							if (line.startsWith("event:")) event = line.slice(6).trim();
							else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
						}
						if (dataLines.length) {
							frames.push({ event, data: JSON.parse(dataLines.join("\n")) });
							notify();
						}
					}
				}
			} catch {
				// Aborted on cleanup.
			} finally {
				notify();
			}
		})();

		try {
			const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
				flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
				steps: [{ id: "a", kind: "build", goal: "Big", criteria: ["ok"], estimate_lines: 100 }],
			})).body.id;
			await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
			fs.writeFileSync(path.join(ctx.wt, "big.txt"), Array.from({ length: 220 }, (_, i) => `line ${i}`).join("\n") + "\n");
			const done = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "big" });
			expect(done.body.outcome).toBe("completed");

			const inbox = (await api<Inbox>(ctx.srv, ctx.ctrl, "GET", `/api/v1/towers/${ctx.towerId}/inbox`)).body;
			expect(inbox.counts.messages).toBe(1);
			expect(inbox.messages).toHaveLength(1);
			const msg = inbox.messages[0]!;
			expect(msg).toMatchObject({
				tower_id: ctx.towerId,
				sender_kind: "program",
				recipient_agent_id: ctx.ctrlAgentId,
			});
			expect("sender" in msg).toBe(false);
			expect(msg.text.startsWith("Flight owl-1: ")).toBe(true);
			expect(msg.text).toContain("220 lines");

			while (
				!(
					frames.some(f => f.event === "message_created") &&
					frames.some(f => f.event === "inbox_unread_updated" && f.data.data.messages === 1)
				)
			) {
				const gate = Promise.withResolvers<void>();
				waiters.push(gate.resolve);
				await gate.promise;
			}
			const msgCreated = frames.find(f => f.event === "message_created");
			expect(msgCreated?.data.data).toEqual({
				message_id: msg.id,
				tower_id: ctx.towerId,
				sender_kind: "program",
			});
			const unreadEv = frames.find(f => f.event === "inbox_unread_updated" && f.data.data.messages === 1);
			expect(unreadEv?.data.data).toMatchObject({ tower_id: ctx.towerId, messages: 1 });
		} finally {
			ac.abort();
		}
	});
});
