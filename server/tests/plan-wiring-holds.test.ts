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
	type TopicList,
	type TopicView,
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
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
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

		const ackRefuse = ackPlanHold(ctx.srv, ctx.pilot, "t1");
		const refused = await api<AnswerRes>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/flights/owl-1/plan-answer`, {
			action: "refuse", holds: 1, words: "Please fix it here",
		});
		expect(refused.status).toBe(200);
		expect(String((await ackRefuse).payload)).toContain("Please fix it here");

		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/answers`, {
			answers: [{ item: "B1", disposition: "declined", reason: "really upstream" }],
		})).status).toBe(200);
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "declining again" });
		const ackApprove = ackPlanHold(ctx.srv, ctx.pilot, "t1");
		const approved = await api<AnswerRes>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/flights/owl-1/plan-answer`, {
			action: "approve", holds: 2, words: "Accepted upstream",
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
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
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
		const checkDeliv = await waitPendingDelivery(ctx.srv, ctx.pilot, "t1", "plan_check");
		expect((checkDeliv.payload as Record<string, unknown>).outcome).toBe("completed");
		expect(ctx.herdr.runs.length).toBe(2);
		const allDelivs = (await api<Deliveries>(ctx.srv, ctx.pilot, "GET", "/api/v1/deliveries?terminal_key=t1&state=pending")).body.deliveries ?? [];
		expect(allDelivs.some(d => d.kind === "plan_hold")).toBe(false);
		expect((await api<Plan>(ctx.srv, ctx.pilot, "GET", "/api/v1/plans/by-flight/owl-1")).body.state).toBe("complete");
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
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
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

		const ack = ackPlanHold(ctx.srv, ctx.pilot, "t1");
		const approved = await api<AnswerRes>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/flights/owl-1/plan-answer`, {
			action: "approve", holds: 1, words: "Ship with known issue",
		});
		await ack;
		expect(approved.body.plan.state).toBe("complete");
	});

	test("size notice posts under program author kind and reaches controller inbox without blocking", async () => {
		const ctx = await setupFlight(({ resultFile, finish }) => {
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [] }));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "a", kind: "build", goal: "Big", criteria: ["ok"], estimate_lines: 100 }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		fs.writeFileSync(path.join(ctx.wt, "big.txt"), Array.from({ length: 220 }, (_, i) => `line ${i}`).join("\n") + "\n");
		const done = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "big" });
		expect(done.body.outcome).toBe("completed");

		const topics = (await api<TopicList>(ctx.srv, ctx.ctrl, "GET", `/api/v1/towers/${ctx.towerId}/message-board/topics`)).body.topics;
		expect(topics.length).toBe(1);
		const view = (await api<TopicView>(ctx.srv, ctx.ctrl, "GET", `/api/v1/message-board/topics/${topics[0]!.id}`)).body;
		expect(view.posts[0]!.author).toBe("airport");
		expect(view.posts[0]!.author_kind).toBe("program");
		expect(view.posts[0]!.text).toContain("220 lines");
		const inbox = (await api<Inbox>(ctx.srv, ctx.ctrl, "GET", `/api/v1/towers/${ctx.towerId}/inbox`)).body;
		expect(inbox.messages.some(m => m.author_kind === "program")).toBe(true);
	});
});
