/**
 * The controller's timer and its looks at the flights.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { gitSandbox } from "../../../testing/world.ts";
import { NOW, SPACE, CONTROLLER_NAME, FIVE_MINUTES, ALPHA, BRAVO, CONTROLLER_ENV, FLIGHT_ENV, boot, filed, claimed, status, newsNote, polling, cursorAt, answerNews, answerPagedNews, unread, blocked, roundOver, closeRigs } from "../../../testing/extension-rig.ts";
import { newsCalls, pulled, pulledMessages, pullOver, listed, sentText, afterTurnLook } from "../../../testing/extension-poll.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("the poll", () => {
	test("a controller's session shutdown clears its repeating look timer", async () => {
		const rig = await boot(CONTROLLER_ENV);
		await rig.fire("session_start");
		expect(rig.timers.filter(timer => !timer.cleared)).toHaveLength(1);
		await rig.fire("session_shutdown");
		expect(rig.timers.filter(timer => !timer.cleared)).toEqual([]);
	});

	test("a controller's session start starts one timer at the seconds the store holds for its workspace and none at 0, and a switch starts and stops nothing", async () => {
		const controller = await boot(CONTROLLER_ENV);
		controller.tickets.setWatch("sp2", 7);
		await controller.fire("session_start");
		expect(controller.timers.map(timer => [timer.ms, timer.cleared, typeof timer.run])).toEqual([[30_000, false, "function"]]);
		await controller.fire("session_switch");
		await controller.fire("session_switch");
		expect(controller.timers.map(timer => [timer.ms, timer.cleared])).toEqual([[30_000, false]]);

		const watches: [number, number[]][] = [[45, [45_000]], [0, []], [5, [5_000]]];
		for (const [seconds, intervals] of watches) {
			const rig = await boot(CONTROLLER_ENV);
			rig.tickets.setWatch(SPACE, seconds);
			await rig.fire("session_start");
			await rig.fire("session_switch");
			expect(rig.timers.map(timer => timer.ms)).toEqual(intervals);
			expect(rig.timers.filter(timer => timer.cleared)).toEqual([]);
		}
		const other = await boot({ ...CONTROLLER_ENV, AIRPORT_SPACE: "sp2" });
		other.tickets.setWatch(SPACE, 9);
		await other.fire("session_start");
		expect(other.timers.map(timer => timer.ms)).toEqual([30_000]);
		const flight = await boot(FLIGHT_ENV);
		await flight.fire("session_start");
		expect(flight.timers).toEqual([]);
	});

	test("the timer's callback returns the round's promise, which resolves at once for a round that does nothing and also for a round that failed", async () => {
		// `round` takes the promise the callback returns and waits for it: a callback that returns none, a promise that rejects and one that never settles all fail here.
		const controller = await polling();
		controller.idle = () => false;
		await controller.round();
		controller.idle = () => true;
		controller.tower(null);
		await controller.round();
		controller.tower({});
		// A round that begins while the one before it is still waiting for the controller to take its message.
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		const accepted = Promise.withResolvers<void>();
		const asked = Promise.withResolvers<void>();
		controller.deliver = () => {
			asked.resolve();
			return accepted.promise;
		};
		const first = controller.round();
		await asked.promise;
		// The round that begins now has nothing to wait for: its promise settles while the first round still waits.
		const second = controller.timers[0].run();
		expect(second).toBeInstanceOf(Promise);
		let settled = false;
		const either = (): void => {
			settled = true;
		};
		void Promise.resolve(second).then(either, either);
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		const settledEarly = settled;
		accepted.resolve();
		await first;
		await second;
		expect(settledEarly).toBe(true);
		controller.deliver = async () => {};
		for (const reply of [{ out: status(), exit: 1 }, { out: "not json" }]) {
			controller.program(reply);
			await controller.round();
		}
		controller.program({ out: status() });
		controller.hooks.override.news = () => {
			throw new Error("database is locked");
		};
		await controller.round();
		answerNews(controller, [newsNote("done", "sp1/a@t7", 6)]);
		controller.deliver = () => Promise.reject(new Error("the session closed"));
		await controller.round();
	});

	test("a look's status run that hangs is ended at its time limit with the commands it started and counts as a failed status: the news still count, and the next look runs", async () => {
		const controller = await polling();
		// Room for the fake's steps before it records its child's pid, on a loaded container too.
		controller.lookLimit.ms = 1500;
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		// A run that was not ended would print this status, whose condition would count as a second update.
		controller.program({ out: status([blocked("a", "t7")]), hang: true });
		await controller.round();
		expect(controller.calls()).toHaveLength(1);
		expect(sentText(controller)).toEqual([unread(1)]);
		const child = Number(fs.readFileSync(path.join(controller.dir, "child"), "utf8"));
		// The signal reaches the child after the round returns, and nothing tells of its death, so this polls. With /proc, a zombie no one reaps (the container's first
		// process is the test runner) has ended too; without it, as on macOS, the child is asked for by signal 0.
		const running = (): boolean => {
			try {
				if (!fs.existsSync("/proc/self")) {
					process.kill(child, 0);
					return true;
				}
				return !/\) Z /.test(fs.readFileSync(`/proc/${child}/stat`, "utf8"));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ESRCH") return false;
				throw error;
			}
		};
		for (let tries = 0; running() && tries < 100; tries++) await Bun.sleep(20);
		expect(running()).toBe(false);
		controller.program({ out: status([blocked("a", "t7")]) });
		await controller.round();
		expect(controller.calls()).toHaveLength(2);
		expect(sentText(controller)).toEqual([unread(1), unread(2)]);
	});

	test("a round does nothing while the controller is busy, or the tower, looked for anew at each round, has no store, runs no command and reads no news, and runs again when they allow it", async () => {
		const controller = await polling();
		await controller.round();
		expect(controller.calls()).toHaveLength(1);
		controller.idle = () => false;
		await controller.round();
		controller.idle = () => true;
		controller.tower(null);
		await controller.round();
		expect(controller.calls()).toHaveLength(1);
		expect(newsCalls(controller)).toHaveLength(1);
		controller.tower({});
		await controller.round();
		expect(controller.calls()).toHaveLength(2);
		expect(newsCalls(controller)).toHaveLength(2);
	});

	test("a round that begins while the one before it has not ended does nothing, and rounds go on once it has; no round moves the cursor", async () => {
		const controller = await polling();
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		const accepted = Promise.withResolvers<void>();
		const asked = Promise.withResolvers<void>();
		controller.deliver = () => {
			asked.resolve();
			return accepted.promise;
		};
		const first = controller.round();
		await asked.promise;
		await controller.round();
		expect(controller.calls()).toHaveLength(1);
		expect(controller.sent).toHaveLength(1);
		expect(newsCalls(controller)).toHaveLength(1);
		accepted.resolve();
		await first;

		controller.deliver = async () => {};
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5), newsNote("filed", "sp1/b@t3", 6)], 10);
		await controller.round();
		expect(controller.calls()).toHaveLength(2);
		expect(sentText(controller)).toEqual([unread(1), unread(2)]);
		expect(controller.cursor()).toEqual({ log: 0, messages: 0 });
	});

	test("a round runs airport status --json, reads the status from its output alone, and reads the news for the repositories the status lists and the workspace of AIRPORT_SPACE, not the one the status prints", async () => {
		const controller = await polling();
		controller.program({ out: `\n${status([], [ALPHA.key, BRAVO.key])}\n`, err: "warning: noisy\n" });
		await controller.round();
		expect(controller.calls().map(call => [call.args, call.stdin, call.env.OMPCODE])).toEqual([[["status", "--json"], "", "unset"]]);
		expect(newsCalls(controller)).toEqual([["news", SPACE, [ALPHA.key, BRAVO.key]]]);
		expect(controller.sent).toEqual([]);
		await roundOver(controller, []);
		controller.program({ out: status([], []) });
		await controller.round();
		expect(newsCalls(controller).map(call => call[2])).toEqual([[ALPHA.key, BRAVO.key], [ALPHA.key], []]);
	});

	test("a round whose program fails, prints no JSON or cannot be started counts the news for the tower's own places, with no condition; one whose news fail sends nothing", async () => {
		const controller = await polling();
		controller.program({ out: status([], [ALPHA.key, BRAVO.key]) });
		await controller.round();
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		const good = status([blocked("a", "t1")]);
		for (const reply of [{ out: good, exit: 1 }, { exit: 0 }, { out: "not json" }, { out: "{" }, { err: good }]) {
			controller.program(reply);
			await controller.round();
		}
		// Each counts the news and no condition.
		expect(sentText(controller)).toEqual(Array(5).fill(unread(1)));
		expect(newsCalls(controller).map(call => call[2])).toEqual([[ALPHA.key, BRAVO.key], ...Array(5).fill([ALPHA.key])]);
		controller.program({ out: good });
		controller.hooks.override.news = () => {
			throw new Error("database is locked");
		};
		await controller.round();
		expect(controller.sent).toHaveLength(5);
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		await controller.round();
		expect(sentText(controller)).toEqual([...Array(5).fill(unread(1)), unread(2)]);
		expect(controller.calls()).toHaveLength(8);
		fs.rmSync(path.join(controller.dir, "airport"));
		await controller.round();
		expect(sentText(controller).at(-1)).toBe(unread(1));
		expect(newsCalls(controller).at(-1)).toEqual(["news", SPACE, [ALPHA.key]]);
	});

	test("a round with nothing unread sends nothing and records nothing: the cursor stays where it is", async () => {
		const controller = await polling();
		answerNews(controller, [newsNote("claimed", "sp1/a@t7", 6)]);
		expect(await roundOver(controller, [{ id: "a", terminal: "t1", session: "live" }, { id: "b", terminal: "t2", session: "unknown", condition: "error" }])).toEqual([]);
		expect(await roundOver(controller, [])).toEqual([]);
		expect(controller.cursor()).toEqual({ log: 0, messages: 0 });
	});

	test("the tower's line is one user message with no options: how many updates are unread, under the tower's own label, not the status's, in the singular for one, and nothing of what they are", async () => {
		const controller = await polling();
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		controller.program({ out: status([], [ALPHA.key], "a label only the status uses") });
		await controller.round();
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5), newsNote("filed", "sp1/b@t3", 6)], 10);
		await controller.round();
		expect(controller.sent).toEqual([
			["[tower] alpha: 1 unread update from your flights. Reminder: as controller you think with the user and coordinate your flights. You need not read these updates at once, and you may tell the user to wait.", { attribution: "agent" }],
			["[tower] alpha: 2 unread updates from your flights. Reminder: as controller you think with the user and coordinate your flights. You need not read these updates at once, and you may tell the user to wait.", { attribution: "agent" }],
		]);
	});

	test("a look counts, then reads the controller's idleness again: busy by then, it sends nothing and queues nothing, and idle, it sends the plain agent message", async () => {
		const controller = await polling();
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5)], 41);
		for (const [idleAfter, sent] of [[false, []], [true, [unread(2)]]] as const) {
			let checks = 0;
			controller.idle = () => ++checks === 1 || idleAfter;
			expect(await roundOver(controller, [blocked("a", "t1")])).toEqual([...sent]);
			expect(checks).toBe(2);
		}
		expect(controller.sent.map(args => args[1])).toEqual([{ attribution: "agent" }]);
	});

	test("a message counts in the tower's line with the updates, and the line never carries its text, a flight or a ticket", async () => {
		const controller = await polling();
		const store = controller.tickets;
		store.message("sp1/a@t7", "SECRET question", Date.now());
		expect(await roundOver(controller, listed("a"))).toEqual([unread(1)]);
		const id = claimed(store, "sp1/a@t7");
		store.done([id], "sp1/a@t7", "SECRET report", {}, NOW);
		store.message("sp1/a@t7", "SECRET second question", Date.now());
		expect(await roundOver(controller, listed("a"))).toEqual([unread(3)]);
		expect(controller.sent.map(args => String(args[0])).join("\n")).not.toContain("SECRET");
	});

	test("a controller's session start gives its workspace a log cursor at the newest log entry: an older entry is not news, and what its flights write after it is; a message sent before it is unread", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const store = controller.tickets;
		const [before, after] = [filed(store), filed(store)];
		store.ready(ALPHA.key, [before, after], CONTROLLER_NAME, NOW);
		store.claim(before, "sp1/a@t7", NOW);
		store.done([before], "sp1/a@t7", "SECRET old report", {}, NOW);
		store.message("sp1/a@t7", "Sent before the controller started", Date.now() - FIVE_MINUTES);
		await controller.fire("session_start");
		store.claim(after, "sp1/b@t3", NOW);
		store.done([after], "sp1/b@t3", "SECRET new report", {}, NOW);
		expect(await pullOver(controller, listed("a", "b"))).toEqual(pulledMessages([{ from: "a", ago: "5m ago", text: "Sent before the controller started" }], `Flight b reports done on #${after}.`));
	});

	test("a look while the controller is idle sends the count as the agent's own message at every look until a pull has read everything", async () => {
		const controller = await polling();
		answerPagedNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		expect(await roundOver(controller, listed("a"))).toEqual([unread(1)]);
		expect(await roundOver(controller, listed("a"))).toEqual([unread(1)]);
		expect(controller.sent.map(args => args[1])).toEqual([{ attribution: "agent" }, { attribution: "agent" }]);
		await pullOver(controller, listed("a"));
		expect(await roundOver(controller, listed("a"))).toEqual([]);
	});

	test("a look while the controller is busy sends nothing, queues nothing and runs no command", async () => {
		const controller = await polling();
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		await controller.fire("before_agent_start", { systemPrompt: [] });
		expect(await roundOver(controller, [])).toEqual([]);
		expect(controller.sent).toEqual([]);
		expect(controller.calls()).toHaveLength(0);
		expect(newsCalls(controller)).toHaveLength(0);
	});

	test("a look in a busy turn, then `flight updates` in that turn, then the look a second after the turn ends: it counts, and nothing is sent, as nothing is unread", async () => {
		const controller = await polling();
		answerPagedNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		await controller.fire("before_agent_start", { systemPrompt: [] });
		expect(await roundOver(controller, listed("a"))).toEqual([]);
		expect(await pullOver(controller, listed("a"))).toBe(pulled("Flight a reports done on #5."));
		await controller.fire("agent_end");
		const [calls, news] = [controller.calls().length, newsCalls(controller).length];
		expect(await afterTurnLook(controller)).toEqual([]);
		expect(controller.calls().length).toBe(calls + 1);
		expect(newsCalls(controller).length).toBe(news + 1);
		expect(controller.sent).toEqual([]);
	});

	test("a turn's end arms nothing unless a look was skipped for a turn: a look that sends, then the end of the turn it started, arms no look, so updates left unread are not told in a loop", async () => {
		const controller = await polling();
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		expect(await roundOver(controller, [])).toEqual([unread(1)]);
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await controller.fire("agent_end");
		expect(controller.delayed).toEqual([]);
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await controller.fire("agent_end");
		expect(controller.delayed).toEqual([]);
		expect(controller.sent).toHaveLength(1);
	});

	test("a look skipped for a turn arms exactly one look 1000 ms after that turn ends, a later skipped one replaces it, and the look sends the count when the controller is then idle and nothing when it is busy", async () => {
		const controller = await polling();
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		await controller.fire("before_agent_start", { systemPrompt: [] });
		expect(await roundOver(controller, [])).toEqual([]);
		await controller.fire("agent_end");
		expect(controller.delayed.map(timer => [timer.ms, timer.cleared])).toEqual([[1000, false]]);
		expect(controller.sent).toEqual([]);
		expect(await afterTurnLook(controller)).toEqual([unread(1)]);
		expect(controller.sent.map(args => args[1])).toEqual([{ attribution: "agent" }]);
		// The look made up for it: the end of the turn it started arms nothing.
		await controller.fire("before_agent_start", { systemPrompt: [] });
		await controller.fire("agent_end");
		expect(controller.delayed).toHaveLength(1);
		// A second skipped look in a later turn: its end replaces the timer that fired.
		await controller.fire("before_agent_start", { systemPrompt: [] });
		expect(await roundOver(controller, [])).toEqual([]);
		await controller.fire("agent_end");
		expect(controller.delayed.map(timer => [timer.ms, timer.cleared])).toEqual([[1000, true], [1000, false]]);
		controller.idle = () => false;
		expect(await afterTurnLook(controller)).toEqual([]);
		expect(controller.sent).toHaveLength(1);
	});

	test("the end of a turn that the run goes on from arms nothing, unless only a background job resumes it", async () => {
		const controller = await polling();
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		await controller.fire("before_agent_start", { systemPrompt: [] });
		expect(await roundOver(controller, [])).toEqual([]);
		await controller.fire("agent_end", { willContinue: true });
		expect(controller.delayed).toEqual([]);
		await controller.fire("agent_end", { willContinue: true, awaitingAsyncWork: false });
		expect(controller.delayed).toEqual([]);
		await controller.fire("agent_end", { willContinue: true, awaitingAsyncWork: true });
		expect(controller.delayed.map(timer => [timer.ms, timer.cleared])).toEqual([[1000, false]]);
	});

	test("a look that is idle at its start, with a turn ended before its send, sends nothing, as its count is older than that turn, and the end of the next turn arms the look that makes it up", async () => {
		const controller = await polling();
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		// The controller goes busy and idle again while the look counts: the turn's end is seen by the extension, and `isIdle()` says idle at both checks.
		controller.hooks.override.news = () => {
			for (const handler of controller.handlers.get("agent_end") ?? []) void handler({}, controller.ctx());
			return { entries: [newsNote("done", "sp1/a@t7", 5)], messages: [], cursor: cursorAt(9) };
		};
		expect(await roundOver(controller, [])).toEqual([]);
		expect(controller.sent).toEqual([]);
		expect(controller.delayed).toEqual([]);
		await controller.fire("agent_end");
		expect(controller.delayed.map(timer => [timer.ms, timer.cleared])).toEqual([[1000, false]]);
		delete controller.hooks.override.news;
		answerNews(controller, [newsNote("done", "sp1/a@t7", 5)]);
		expect(await afterTurnLook(controller)).toEqual([unread(1)]);
	});

	test("a turn's end arms no look when the watch is off, for a subagent, and the session's end clears the one armed; `flight watch` clears it too and forgets the skipped look", async () => {
		const off = await boot(CONTROLLER_ENV);
		off.tickets.setWatch(SPACE, 0);
		await off.fire("session_start");
		await off.fire("agent_end");
		expect(off.delayed).toEqual([]);
		const controller = await polling();
		await controller.fire("before_agent_start", { systemPrompt: [] });
		expect(await roundOver(controller, [])).toEqual([]);
		await controller.fire("agent_end", {}, controller.ctx({ agent: { kind: "sub" } }));
		expect(controller.delayed).toEqual([]);
		await controller.fire("agent_end");
		expect(controller.delayed.map(timer => timer.cleared)).toEqual([false]);
		await controller.fire("session_shutdown");
		expect(controller.delayed.map(timer => timer.cleared)).toEqual([true]);

		const watched = await polling();
		await watched.fire("before_agent_start", { systemPrompt: [] });
		expect(await roundOver(watched, [])).toEqual([]);
		await watched.fire("agent_end");
		expect(watched.delayed.map(timer => timer.cleared)).toEqual([false]);
		expect((await watched.run("flight", { op: "watch", seconds: 10 })).isError).toBeUndefined();
		expect(watched.delayed.map(timer => timer.cleared)).toEqual([true]);
		await watched.fire("agent_end");
		expect(watched.delayed).toHaveLength(1);
	});

	test("a controller's session start survives a store it cannot read: the looks run every 30 s, and the first that can read the store counts the news", async () => {
		const controller = await boot(CONTROLLER_ENV);
		controller.tickets.setWatch(SPACE, 7);
		controller.program({ out: status() });
		let asked = 0;
		controller.hooks.override.news = () => {
			if (asked++ === 0) throw new Error("database is locked");
			return { entries: [newsNote("done", "sp1/a@t7", 5)], messages: [], cursor: cursorAt(9) };
		};
		await controller.fire("session_start");
		expect(controller.timers.map(timer => timer.ms)).toEqual([30_000]);
		await controller.round();
		expect(sentText(controller)).toEqual([unread(1)]);
	});
});
