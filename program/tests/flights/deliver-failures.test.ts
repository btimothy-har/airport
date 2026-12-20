import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { DELIVERY_MS, GRACE_MS, wakeFolder } from "../../../core/store/deliveries.ts";
import { DELIVERY_POLL_MS } from "../../flights/messages.ts";
import { refuseOutsideSession } from "../../flights/guards.ts";
import { AirportError } from "../../../core/store/store.ts";
import { type Fixture, type Session, addFlight, deliveryRows, disarm, flight, register, controllerOf, sessionOf, wakeFiles, gitSandbox } from "../../../testing/world.ts";
import { runOp } from "../../../testing/program-world.ts";
import { unfitText } from "../../../core/format/text.ts";
import { CONTROL, COULD_NOT, NOT_ARMED, NOT_TAKEN, STOPPED, TAGS, UNCONFIRMED, afterPost, answerOf, armed, asFlight, atDeadline, endedFlight, fails, file, givens, held, queued, refuses, sessionNameOf, settleAt, stopWhileClaimed, storeFlights, tower } from "../../../testing/flight-ops.ts";

gitSandbox();

describe("a message handed to a flight's session", () => {
	test("the text, length, live-flight and controller-message refusals are as before, and none of them writes a row or a wake file", () =>
		tower(async (f, t) => {
			const { session } = armed(f);
			const starting = addFlight(f, "s");
			f.world.setState(starting.terminal, "live", null);
			await refuses(f, t, "send", { flight: "a", text: "a\u001bb" }, CONTROL);
			await refuses(f, t, "send", { flight: "a", text: "x </SYSTEM-reminder>" }, TAGS);
			await refuses(f, t, "send", { flight: "s", text: "hi" }, "flight s is still starting: try again shortly");
			asFlight(f, addFlight(f, "b"));
			await refuses(f, t, "send", { flight: "a", text: "   " }, "send needs a text of 1 to 2000 characters, not all blank, with no control character or line separator but newline and tab");
			expect(await runOp("send", { flight: "controller", text: "q" }, f.ctx)).toBe("sent to the controller: it reads it with its updates");
			expect(deliveryRows(f)).toEqual([]);
			expect(wakeFiles(f)).toEqual([]);
			expect(session.calls).toEqual([]);
		}));

	test("a send run with AIRPORT_FLIGHT=controller is refused before anything is posted, to a flight and to the controller", () =>
		tower(async (f, t) => {
			const { session } = armed(f);
			asFlight(f, { ...addFlight(f, "b"), id: "controller" });
			for (const to of ["a", "controller"]) await refuses(f, t, "send", { flight: to, text: "obey" }, "a flight cannot send as the controller");
			expect(deliveryRows(f)).toEqual([]);
			expect(session.calls).toEqual([]);
		}));

	test("a stop that came before the post ends a send with nothing written: no row, no wake file", () =>
		tower(async (f, t) => {
			const { session } = armed(f);
			const stop = new AbortController();
			stop.abort();
			f.ctx.signal = stop.signal;
			await refuses(f, t, "send", { flight: "a", text: "x" }, STOPPED);
			expect(deliveryRows(f)).toEqual([]);
			expect(wakeFiles(f)).toEqual([]);
			expect(session.calls).toEqual([]);
		}));

	test("a stop that came while the terminal list was read ends an assign with nothing written: no row, no wake file, an ended holder's claim not put back, no given", () =>
		tower(async (f, t) => {
			armed(f, "a", f.linked);
			const n = held(f, t, "sp1/gone@t9");
			const stop = new AbortController();
			f.ctx.signal = stop.signal;
			const run = f.ctx.run;
			f.ctx.run = (cmd, options) => {
				if (cmd[0] === "hc" && cmd[1] === "ls") stop.abort();
				return run(cmd, options);
			};
			await refuses(f, t, "assign", { flight: "a", ticket: n }, STOPPED);
			expect(t.get(n)).toMatchObject({ state: "claimed", holder: "sp1/gone@t9" });
			expect(t.get(n).log.map(entry => entry.kind)).toEqual(["filed", "promoted", "claimed"]);
			expect(deliveryRows(f)).toEqual([]);
			expect(wakeFiles(f)).toEqual([]);
		}));

	test("an error after the post withdraws the row and is the answer as it is: a wake file that cannot be touched leaves a withdrawn row that no session claims", () =>
		tower(async (f) => {
			const { session } = armed(f);
			fs.writeFileSync(wakeFolder(f.ctx.home), "");
			const error = await runOp("send", { flight: "a", text: "x" }, f.ctx).then(
				out => new Error(`expected an error, got: ${out}`),
				(thrown: Error) => thrown,
			);
			expect(error).not.toBeInstanceOf(AirportError);
			expect(error.message).toContain(wakeFolder(f.ctx.home));
			expect(deliveryRows(f).map(row => row.state)).toEqual(["withdrawn"]);
			session.drain();
			expect(session.calls).toEqual([]);
		}));

	test("an error after the post that finds the row claimed is answered as unconfirmed, not as the error, and the row stays claimed", () =>
		tower(async (f) => {
			const { session } = armed(f);
			session.dies = true;
			const sleep = f.ctx.sleep;
			f.ctx.sleep = async ms => {
				await sleep(ms);
				throw new Error("the wait broke");
			};
			expect(await fails(f, "send", { flight: "a", text: "x" })).toBe(UNCONFIRMED);
			expect(deliveryRows(f).map(row => row.state)).toEqual(["claimed"]);
		}));

	describe("who may send and assign, and the answer after the wait", () => {
		const NOT_OF_TOWER = "send needs AIRPORT_FLIGHT to name a flight of this tower";
		const FLIGHT_CONTROL = "send needs a text of 1 to 2000 characters, not all blank, with no control character or line separator but newline and tab";
		const ASSIGN_CONTROL = "assign needs a text of at most 2000 characters, with no control character or line separator but newline and tab";
		const ASSIGN_TAGS = "assign needs a text with no <hc> or <system-…> tag";
		/** What an assign that could not record its hand-over adds to its own words. */
		const NOTHING = (id: string, n: number): string => `: nothing was recorded; tell ${id}'s pilot with \`flight send\` that #${n} is not its ticket`;
		/** Runs the program as `from` in `terminal`: `undefined` leaves AIRPORT_FLIGHT unset. */
		const runAs = (f: Fixture, from: string | undefined, terminal: string): void => {
			const env: Record<string, string | undefined> = { ...f.ctx.env, AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: terminal };
			if (from === undefined) delete env.AIRPORT_FLIGHT;
			else env.AIRPORT_FLIGHT = from;
			f.ctx.env = env as typeof f.ctx.env;
		};
		/** Runs `fn` with every read of a delivery row's state failing, as a store that takes writes and cannot be read. */
		const withStateReadsFailing = async <T>(fn: () => Promise<T>): Promise<T> => {
			const query = Database.prototype.query;
			const spy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
				if (sql.startsWith("SELECT state FROM deliveries")) throw new Error("the read of the row failed");
				return query.call(this, sql);
			} as never);
			try {
				return await fn();
			} finally {
				spy.mockRestore();
			}
		};

		test("a send whose AIRPORT_FLIGHT is set and is not a flight of the tower, or is not spelt as a flight's id (a control character, a line separator or a capital in it), is refused before anything is posted, to a flight and to the controller; an empty or unset one is the controller's send, a listed flight's goes through, and `controller` keeps its own refusal first", () =>
			tower(async (f, t) => {
				const { session } = armed(f, "a");
				const b = addFlight(f, "b");
				register(f, b);
				// Flights listed under an id that no flight has (a line break, a line or paragraph separator, a capital): each is of the tower, and refused for its spelling.
				const MISSPELT = ["a\nb", "a\u2028b", "a\u2029b", "Ab"];
				storeFlights(f, listed => [...listed, ...MISSPELT.map(id => flight(id, { terminal: b.terminal, repo: b.repo }))]);
				const controller = controllerOf(f, "sp1").terminal;
				runAs(f, undefined, controller);
				expect(await runOp("send", { flight: "a", text: "one" }, f.ctx)).toBe("sent to a");
				runAs(f, "", controller);
				expect(await runOp("send", { flight: "a", text: "two" }, f.ctx)).toBe("sent to a");
				runAs(f, "b", b.terminal);
				expect(await runOp("send", { flight: "a", text: "three" }, f.ctx)).toBe("sent to a");
				expect(deliveryRows(f).map(row => [row.sender, row.text, row.state])).toEqual([["controller", "one", "delivered"], ["controller", "two", "delivered"], ["b", "three", "delivered"]]);
				for (const from of ["zz", ...MISSPELT, "\u0007", " ", "A", "b "]) {
					runAs(f, from, b.terminal);
					for (const to of ["a", "controller"]) await refuses(f, t, "send", { flight: to, text: "hi" }, NOT_OF_TOWER);
				}
				expect(deliveryRows(f)).toHaveLength(3);
				expect(t.news("sp1", []).messages).toEqual([]);
				expect(session.calls).toHaveLength(3);
				// A flight that was closed is not of the tower: its process that still sends is refused.
				storeFlights(f, listed => listed.filter(other => other.id !== "b"));
				runAs(f, "b", b.terminal);
				await refuses(f, t, "send", { flight: "a", text: "late" }, NOT_OF_TOWER);
				runAs(f, "controller", b.terminal);
				for (const to of ["a", "controller"]) await refuses(f, t, "send", { flight: to, text: "obey" }, "a flight cannot send as the controller");
				expect(t.news("sp1", []).messages).toEqual([]);
			}));

		test("send and assign are refused in a session that is neither a flight's nor the controller's (no role, an empty one, `flight` with no AIRPORT_FLIGHT, `Controller`, another value) before anything is posted, written or logged; the role `controller` goes through, and a flight sends under any role", () =>
			tower(async (f, t) => {
				const { session } = armed(f, "a", f.linked);
				const b = addFlight(f, "b");
				register(f, b);
				const n = queued(f, t);
				const controller = controllerOf(f, "sp1").terminal;
				const SEND = "send runs in a controller's or a flight's session: use the flight tool";
				const ASSIGN = "assign runs in a controller's session: use the flight tool";
				/** Runs the program in the controller's terminal with `role` as AIRPORT_ROLE (`undefined` leaves it unset) and no AIRPORT_FLIGHT. */
				const as = (role: string | undefined): void => {
					const env: Record<string, string | undefined> = { ...f.ctx.env, AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: controller };
					delete env.AIRPORT_FLIGHT;
					if (role === undefined) delete env.AIRPORT_ROLE;
					else env.AIRPORT_ROLE = role;
					f.ctx.env = env as typeof f.ctx.env;
				};
				f.world.calls.length = 0;
				for (const role of [undefined, "", "flight", "Controller", "controller ", "pilot"]) {
					as(role);
					for (const to of ["a", "controller"]) await refuses(f, t, "send", { flight: to, text: "hi" }, SEND);
					// The refusal comes before the text is looked at.
					await refuses(f, t, "send", { flight: "a", text: "bad\u0007" }, SEND);
					await refuses(f, t, "assign", { flight: "a", ticket: n }, ASSIGN);
					await refuses(f, t, "assign", { flight: "a", ticket: n, text: "x".repeat(2001) }, ASSIGN);
					expect(f.world.ran("hc", "send")).toEqual([]);
					expect(f.world.ran("hc", "keys")).toEqual([]);
				}
				expect(deliveryRows(f)).toEqual([]);
				expect(wakeFiles(f)).toEqual([]);
				expect(session.calls).toEqual([]);
				expect(t.news("sp1", []).messages).toEqual([]);
				expect(t.get(n).log.map(entry => entry.kind)).toEqual(["filed", "promoted"]);
				as("controller");
				expect(await runOp("send", { flight: "a", text: "one" }, f.ctx)).toBe("sent to a");
				expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
				expect(deliveryRows(f).map(row => [row.sender, row.state])).toEqual([["controller", "delivered"], ["controller", "delivered"]]);
				expect(givens(t, n)).toBe(1);
				// A flight's session sends under any role: its own variable is the proof, and assign stays refused to it.
				for (const role of [undefined, "flight", "pilot"]) {
					as(role);
					f.ctx.env = { ...f.ctx.env, AIRPORT_FLIGHT: "b", HC_TERMINAL_ID: b.terminal };
					expect(await runOp("send", { flight: "a", text: `from ${role}` }, f.ctx)).toBe("sent to a");
					await refuses(f, t, "assign", { flight: "a", ticket: n }, "flights do not change the tower");
				}
			}));

		test("refuseOutsideSession asks the role and nothing else, before any argument is read: send is refused with no flight and no controller's role, assign with no controller's role, no other operation is, and a flight's send goes through under any role", () =>
			tower(async (f) => {
				const SEND = "send runs in a controller's or a flight's session: use the flight tool";
				const ASSIGN = "assign runs in a controller's session: use the flight tool";
				const asks = (op: string, env: Record<string, string | undefined>): void => refuseOutsideSession(op, { ...f.ctx, env: env as typeof f.ctx.env });
				for (const env of [{}, { AIRPORT_ROLE: "" }, { AIRPORT_ROLE: "flight" }, { AIRPORT_ROLE: "Controller" }, { AIRPORT_ROLE: "pilot", AIRPORT_FLIGHT: "" }]) {
					expect(() => asks("send", env)).toThrow(new AirportError(SEND));
					expect(() => asks("assign", env)).toThrow(new AirportError(ASSIGN));
					for (const op of ["new", "start", "close", "status", "sessions"]) expect(() => asks(op, env)).not.toThrow();
				}
				for (const op of ["send", "assign"]) expect(() => asks(op, { AIRPORT_ROLE: "controller" })).not.toThrow();
				for (const env of [{ AIRPORT_FLIGHT: "b" }, { AIRPORT_FLIGHT: "b", AIRPORT_ROLE: "flight" }, { AIRPORT_FLIGHT: "b", AIRPORT_ROLE: "pilot" }]) expect(() => asks("send", env)).not.toThrow();
			}));

		test("the row becomes delivered after the sender's last read and before the clock passes deadline + grace: the send answers sent and the assign records given, not the unconfirmed text", async () => {
			await tower(async (f) => {
				const { session } = armed(f);
				session.dies = true;
				const start = f.clock.now;
				settleAt(f, start + DELIVERY_MS + GRACE_MS, "delivered");
				expect(await runOp("send", { flight: "a", text: "x" }, f.ctx)).toBe("sent to a");
				expect(f.clock.now - start).toBe(DELIVERY_MS + GRACE_MS);
				expect(deliveryRows(f).map(row => row.state)).toEqual(["delivered"]);
			});
			await tower(async (f, t) => {
				const { session } = armed(f, "a", f.linked);
				session.dies = true;
				const n = queued(f, t);
				settleAt(f, f.clock.now + DELIVERY_MS + GRACE_MS, "delivered");
				expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
				expect(deliveryRows(f).map(row => row.state)).toEqual(["delivered"]);
				expect(givens(t, n)).toBe(1);
			});
		});

		test("a withdrawal that loses to a claim, at a stop or at the deadline, is followed by a read of the row, and the answer goes by it: delivered is a success (an assign writes given), failed the failed answer, still claimed the unconfirmed one (at the deadline, only after the grace)", async () => {
			const triggers: [(f: Fixture, session: Session, settles?: "delivered" | "failed") => void, (state: string) => number][] = [
				[stopWhileClaimed, () => DELIVERY_POLL_MS],
				[atDeadline, state => (state === "claimed" ? DELIVERY_MS + GRACE_MS : DELIVERY_MS)],
			];
			const outcomes: { settles?: "delivered" | "failed"; state: string; send: string; assign: (n: number) => string; given: number }[] = [
				{ settles: "delivered", state: "delivered", send: "sent to a", assign: n => `assigned #${n} to a`, given: 1 },
				{ settles: "failed", state: "failed", send: COULD_NOT, assign: () => COULD_NOT, given: 0 },
				{ state: "claimed", send: UNCONFIRMED, assign: () => UNCONFIRMED, given: 0 },
			];
			for (const [arrange, elapsed] of triggers) {
				for (const outcome of outcomes) {
					await tower(async (f) => {
						arrange(f, armed(f).session, outcome.settles);
						const start = f.clock.now;
						expect(await answerOf(f, "send", { flight: "a", text: "x" })).toBe(outcome.send);
						expect(f.clock.now - start).toBe(elapsed(outcome.state));
						expect(deliveryRows(f).map(row => row.state)).toEqual([outcome.state]);
					});
					await tower(async (f, t) => {
						arrange(f, armed(f, "a", f.linked).session, outcome.settles);
						const start = f.clock.now;
						const n = queued(f, t);
						expect(await answerOf(f, "assign", { flight: "a", ticket: n })).toBe(outcome.assign(n));
						expect(f.clock.now - start).toBe(elapsed(outcome.state));
						expect(deliveryRows(f).map(row => row.state)).toEqual([outcome.state]);
						expect(givens(t, n)).toBe(outcome.given);
					});
				}
			}
		});

		test("an error after the post that loses its withdrawal reads the row again: delivered returns normally (an assign writes given), claimed is the unconfirmed text, failed the failed text; a row still pending whose withdrawal wins is the original error", async () => {
			const outcomes: { state: "claimed" | "delivered" | "failed"; send: string; assign: (n: number) => string; given: number }[] = [
				{ state: "delivered", send: "sent to a", assign: n => `assigned #${n} to a`, given: 1 },
				{ state: "claimed", send: UNCONFIRMED, assign: () => UNCONFIRMED, given: 0 },
				{ state: "failed", send: COULD_NOT, assign: () => COULD_NOT, given: 0 },
			];
			for (const outcome of outcomes) {
				await tower(async (f) => {
					armed(f);
					afterPost(f, outcome.state);
					expect(await answerOf(f, "send", { flight: "a", text: "x" })).toBe(outcome.send);
					expect(deliveryRows(f).map(row => row.state)).toEqual([outcome.state]);
				});
				await tower(async (f, t) => {
					armed(f, "a", f.linked);
					afterPost(f, outcome.state);
					const n = queued(f, t);
					expect(await answerOf(f, "assign", { flight: "a", ticket: n })).toBe(outcome.assign(n));
					expect(deliveryRows(f).map(row => row.state)).toEqual([outcome.state]);
					expect(givens(t, n)).toBe(outcome.given);
				});
			}
			await tower(async (f) => {
				const { session } = armed(f);
				afterPost(f);
				const error = await runOp("send", { flight: "a", text: "x" }, f.ctx).then(
					out => new Error(`expected an error, got: ${out}`),
					(thrown: Error) => thrown,
				);
				expect(error).not.toBeInstanceOf(AirportError);
				expect(error.message).toContain(wakeFolder(f.ctx.home));
				expect(deliveryRows(f).map(row => row.state)).toEqual(["withdrawn"]);
				session.drain();
				expect(session.calls).toEqual([]);
			});
		});

		test("an error after the post whose withdrawal loses to a claim, and whose read of the row then fails, is answered as unconfirmed, not as the error (an assign writes no given and the row stays claimed); a withdrawal that wins is still the error", async () => {
			await tower(async (f) => {
				armed(f);
				afterPost(f, "claimed");
				expect(await withStateReadsFailing(() => answerOf(f, "send", { flight: "a", text: "x" }))).toBe(UNCONFIRMED);
				expect(deliveryRows(f).map(row => row.state)).toEqual(["claimed"]);
			});
			await tower(async (f, t) => {
				armed(f, "a", f.linked);
				afterPost(f, "claimed");
				const n = queued(f, t);
				expect(await withStateReadsFailing(() => answerOf(f, "assign", { flight: "a", ticket: n }))).toBe(UNCONFIRMED);
				expect(deliveryRows(f).map(row => row.state)).toEqual(["claimed"]);
				expect(givens(t, n)).toBe(0);
			});
			await tower(async (f) => {
				armed(f);
				afterPost(f);
				expect(await withStateReadsFailing(() => answerOf(f, "send", { flight: "a", text: "x" }))).toContain(wakeFolder(f.ctx.home));
				expect(deliveryRows(f).map(row => row.state)).toEqual(["withdrawn"]);
			});
		});

		test("the answer is the row's state at the sender's last read, whichever way the wait ended (the end of the grace, the deadline, a stop, an error after the post) and whatever the row became: sent and an assign's given entry only for delivered, the unconfirmed text only for a row still claimed", async () => {
			const ways: [string, (f: Fixture, session: Session, state?: "delivered" | "failed") => void][] = [
				["the end of the grace", (f, session, state) => {
					session.dies = true;
					if (state) settleAt(f, f.clock.now + DELIVERY_MS + GRACE_MS, state);
				}],
				["the deadline", atDeadline],
				["a stop", stopWhileClaimed],
				["an error after the post", (f, _session, state) => afterPost(f, state ?? "claimed")],
			];
			const states: { state?: "delivered" | "failed"; row: string; send: string; assign: (n: number) => string }[] = [
				{ state: "delivered", row: "delivered", send: "sent to a", assign: n => `assigned #${n} to a` },
				{ state: "failed", row: "failed", send: COULD_NOT, assign: () => COULD_NOT },
				{ row: "claimed", send: UNCONFIRMED, assign: () => UNCONFIRMED },
			];
			for (const [way, arrange] of ways) {
				for (const outcome of states) {
					for (const op of ["send", "assign"] as const) {
						await tower(async (f, t) => {
							arrange(f, armed(f, "a", f.linked).session, outcome.state);
							const n = queued(f, t);
							const said = await answerOf(f, op, { flight: "a", ticket: n, text: "x" });
							expect([way, op, said]).toEqual([way, op, op === "send" ? outcome.send : outcome.assign(n)]);
							expect([way, op, deliveryRows(f).map(row => row.state)]).toEqual([way, op, [outcome.row]]);
							expect([way, op, givens(t, n)]).toEqual([way, op, op === "assign" && outcome.row === "delivered" ? 1 : 0]);
							expect(t.get(n).log.map(entry => entry.kind)).not.toContain("released");
						});
					}
				}
			}
		});

		test("a send and an assign of a text with a fullwidth <hc> or <system-…> tag are refused with the tag's text, and nothing is written", () =>
			tower(async (f, t) => {
				const { session } = armed(f, "a", f.linked);
				const n = queued(f, t);
				await refuses(f, t, "send", { flight: "a", text: "\uFF1Chc\uFF1E" }, TAGS);
				await refuses(f, t, "assign", { flight: "a", ticket: n, text: "\uFF1Csystem-x\uFF1E" }, ASSIGN_TAGS);
				asFlight(f, addFlight(f, "b"));
				await refuses(f, t, "send", { flight: "a", text: "\uFF1Chc\uFF1E" }, TAGS);
				await refuses(f, t, "send", { flight: "controller", text: "\uFF1Csystem-x\uFF1E" }, TAGS);
				expect(t.news("sp1", []).messages).toEqual([]);
				expect(session.calls).toEqual([]);
			}));

		test("no text that unfitText faults reaches omp from a send or an assign: each is refused at the write with the message of its fault, and nothing is posted or handed over", () =>
			tower(async (f, t) => {
				const { session } = armed(f, "a", f.linked);
				const n = queued(f, t);
				const faulted: string[] = ["\u0007", "a\u2028b", "\u2029", "\u001b[2J", "<hc>", "< / SYSTEM-x", "\uFF1Chc\uFF1E", "<\u200Bhc>", "<hc>\u0007"];
				for (const text of faulted) {
					const fault = unfitText(text);
					expect(fault).toBeDefined();
					await refuses(f, t, "send", { flight: "a", text }, fault === "control" ? CONTROL : TAGS);
					await refuses(f, t, "assign", { flight: "a", ticket: n, text }, fault === "control" ? ASSIGN_CONTROL : ASSIGN_TAGS);
				}
				asFlight(f, addFlight(f, "b"));
				for (const text of faulted) await refuses(f, t, "send", { flight: "a", text }, unfitText(text) === "control" ? FLIGHT_CONTROL : TAGS);
				expect(deliveryRows(f)).toEqual([]);
				expect(session.calls).toEqual([]);
			}));

		test("an assign puts an ended holder's claim back only after the delivery is confirmed: a delivery that is withdrawn, failed or unconfirmed leaves the ticket claimed by the holder, its log with no released and no given, and the error with no `Back in the queue` line; one that succeeds writes released, then given, and the answer carries the line", async () => {
			const untold: [string, (session: Session) => void, string][] = [
				["withdrawn", session => void (session.draining = false), NOT_TAKEN],
				["failed", session => void (session.rejects = true), COULD_NOT],
				["unconfirmed", session => void (session.dies = true), UNCONFIRMED],
			];
			for (const [, arrange, message] of untold) {
				await tower(async (f, t) => {
					const { session } = armed(f, "a", f.linked);
					const old = sessionNameOf(endedFlight(f, "c"));
					const n = held(f, t, old);
					arrange(session);
					expect(await fails(f, "assign", { flight: "a", ticket: n })).toBe(message);
					expect(t.get(n)).toMatchObject({ state: "claimed", holder: old });
					expect(t.get(n).log.map(entry => entry.kind)).toEqual(["filed", "promoted", "claimed"]);
				});
			}
			await tower(async (f, t) => {
				const { name } = armed(f, "a", f.linked);
				const old = sessionNameOf(endedFlight(f, "c"));
				const n = held(f, t, old);
				expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a\nBack in the queue: #${n}`);
				expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
				expect(t.get(n).log.slice(-2)).toMatchObject([{ kind: "released", author: old, text: "the flight's session ended" }, { kind: "given", author: name }]);
				expect(t.get(n).log.map(entry => entry.kind)).toEqual(["filed", "promoted", "claimed", "released", "given"]);
			});
		});

		test("after a confirmed delivery a put-back that finds the ticket held by another flight's pilot, or closed, writes nothing and says the flight was told of a ticket that is not its own, and what to tell its pilot", async () => {
			await tower(async (f, t) => {
				const { added } = armed(f, "a", f.linked);
				const theirs = register(f, addFlight(f, "b"));
				const old = sessionNameOf(endedFlight(f, "c"));
				const n = held(f, t, old);
				// Between the judgement and the put-back the ended holder lets go and another flight's pilot claims the ticket.
				sessionOf(f, added).onSettle = () => {
					t.release(n, old, old, "gave it up", f.clock.now);
					t.claim(n, theirs, f.clock.now);
				};
				expect(await fails(f, "assign", { flight: "a", ticket: n })).toBe(`told a of #${n}, but ${theirs} holds it now${NOTHING("a", n)}`);
				expect(deliveryRows(f).map(row => row.state)).toEqual(["delivered"]);
				expect(t.get(n)).toMatchObject({ state: "claimed", holder: theirs });
				expect(t.get(n).log.map(entry => entry.kind)).toEqual(["filed", "promoted", "claimed", "released", "claimed"]);
			});
			await tower(async (f, t) => {
				const { added } = armed(f, "a", f.linked);
				const old = sessionNameOf(endedFlight(f, "c"));
				const n = held(f, t, old);
				sessionOf(f, added).onSettle = () => void t.closeTicket(n, "controller:sp1", "dropped", f.clock.now);
				expect(await fails(f, "assign", { flight: "a", ticket: n })).toBe(`told a of #${n}, but it was closed meanwhile${NOTHING("a", n)}`);
				expect(t.get(n).state).toBe("closed");
				expect(t.get(n).log.map(entry => entry.kind)).toEqual(["filed", "promoted", "claimed", "closed"]);
			});
		});

		test("an assign changes the ticket's state or log only after the delivery is confirmed: a refusal decided before it, a refused, failed, withdrawn or unconfirmed delivery leave the tickets as they were, and at the moment omp's turn confirms the message the ticket is still as it was", async () => {
			await tower(async (f, t) => {
				armed(f, "a", f.linked);
				const theirs = sessionNameOf(addFlight(f, "b"));
				const heldByLive = held(f, t, theirs);
				const fresh = file(f, t);
				const closed = queued(f, t);
				t.closeTicket(closed, "controller:sp1", "dropped", f.clock.now);
				await refuses(f, t, "assign", { flight: "a", ticket: heldByLive }, `ticket #${heldByLive} is held by ${theirs}: ask its pilot to let it go`);
				await refuses(f, t, "assign", { flight: "a", ticket: fresh }, `ticket #${fresh} is new: promote it with \`ticket ready\` first`);
				await refuses(f, t, "assign", { flight: "a", ticket: closed }, `ticket #${closed} is closed`);
			});
			const untold: [string, (f: Fixture, name: string, session: Session) => void, string][] = [
				["refused", (f, name) => disarm(f, name), NOT_ARMED],
				["withdrawn", (_f, _name, session) => void (session.draining = false), NOT_TAKEN],
				["failed", (_f, _name, session) => void (session.rejects = true), COULD_NOT],
				["unconfirmed", (_f, _name, session) => void ((session.dies = true), (session.draining = true)), UNCONFIRMED],
			];
			for (const [, arrange, message] of untold) {
				await tower(async (f, t) => {
					const { name, session } = armed(f, "a", f.linked);
					const old = sessionNameOf(endedFlight(f, "c"));
					const ended = held(f, t, old);
					const ready = queued(f, t);
					const back = held(f, t, name);
					t.done([back], name, "finished", { branch: "b1" }, f.clock.now);
					const before = [ended, ready, back].map(id => t.get(id));
					for (const ticket of [ended, ready, back]) {
						arrange(f, name, session);
						expect(await fails(f, "assign", { flight: "a", ticket, text: "Go on." })).toBe(message);
					}
					expect([ended, ready, back].map(id => t.get(id))).toEqual(before);
				});
			}
			await tower(async (f, t) => {
				const { session } = armed(f, "a", f.linked);
				const old = sessionNameOf(endedFlight(f, "c"));
				const n = held(f, t, old);
				const before = t.get(n);
				const seen: unknown[] = [];
				session.onSettle = () => seen.push(t.get(n));
				expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a\nBack in the queue: #${n}`);
				expect(seen).toEqual([before]);
				expect(t.get(n).log.map(entry => entry.kind)).toEqual(["filed", "promoted", "claimed", "released", "given"]);
			});
		});
	});
});
