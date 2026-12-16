/**
 * The flight plans: rows of the airport's `airport.db`, open in many processes at once. A plan belongs to an omp session and is
 * stored whole, as JSON, in one row; `state` and `holds` are copies the tower reads and the one-open-plan index uses. Every
 * change is one immediate transaction around the pure rules in `plans.ts`: read the row, apply, write it back.
 */
import type { Database } from "bun:sqlite";
import { type Act, apply, type FileInput, newPlan, type Plan, type Who } from "./plans.ts";

/** The plans' tables, part of `airport.db`'s schema. */
export const PLANS_SCHEMA = `
CREATE TABLE flight_plans (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	session TEXT NOT NULL,
	state TEXT NOT NULL,
	holds INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE UNIQUE INDEX flight_plans_open ON flight_plans (session) WHERE state IN ('active', 'held');
CREATE INDEX flight_plans_session ON flight_plans (session);
`;

export class PlanError extends Error {}

/** The new plan, or the refusal, in the words the rules give. */
export type Result = { plan: Plan } | { why: string };

export interface Plans {
	/** The omp session's open plan, else its newest; undefined when it never had one. */
	current(session: string): Plan | undefined;
	file(session: string, input: FileInput, at: number): Result;
	act(session: string, act: Act, by: Who, at: number): Result;
}

interface Row {
	id: number;
	session: string;
	doc: string;
}

/** The plans in `db`, an open `airport.db`; whoever opened it closes it. */
export function openPlans(db: Database): Plans {
	const read = (row: Row | null): Plan | undefined => {
		if (!row) return undefined;
		try {
			return JSON.parse(row.doc) as Plan;
		} catch {
			throw new PlanError(`flight plan ${row.id} of ${row.session} cannot be read: its document is not JSON`);
		}
	};
	const open = (session: string): Plan | undefined =>
		read(db.query<Row, [string]>("SELECT id, session, doc FROM flight_plans WHERE session = ? AND state IN ('active', 'held')").get(session));
	// The only statement that writes a plan's `state`, `holds` and `doc`, so the copies cannot drift from the document.
	const write = (plan: Plan): void => {
		db.query("UPDATE flight_plans SET state = ?, holds = ?, doc = ? WHERE id = ?").run(plan.state, plan.holds, JSON.stringify(plan), plan.id);
	};

	return {
		current(session) {
			return read(db.query<Row, [string]>("SELECT id, session, doc FROM flight_plans WHERE session = ? ORDER BY state IN ('active', 'held') DESC, id DESC LIMIT 1").get(session));
		},

		file(session, input, at) {
			return db.transaction(() => {
				const existing = open(session);
				if (existing) return apply(existing, { do: "file" }, "pilot", at);
				const made = newPlan(input, session, at);
				if ("why" in made) return made;
				// The plan's id is the row's, which the database gives; the row holds a placeholder until `write` fills it.
				// Hold numbers go on from the session's last plan, so a late answer to a stopped plan's hold names no hold of this one.
				const { id, holds } = db.query<{ id: number; holds: number }, [string, string, string]>("INSERT INTO flight_plans (session, state, holds, doc) VALUES (?, ?, (SELECT COALESCE(MAX(holds), 0) FROM flight_plans WHERE session = ?), '{}') RETURNING id, holds").get(session, made.plan.state, session)!;
				const plan = { ...made.plan, id, holds };
				write(plan);
				return { plan };
			}).immediate();
		},

		act(session, act, by, at) {
			return db.transaction(() => {
				const plan = open(session);
				if (!plan) return { why: "no open flight plan; file one" };
				const next = apply(plan, act, by, at);
				if ("plan" in next) write(next.plan);
				return next;
			}).immediate();
		},
	};
}
