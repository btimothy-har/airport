/**
 * The airport's ticket store: tickets, their notes and their log, the pilots' messages to their controllers, one row per flight session and one per controller, in one SQLite file
 * that every controller's omp, every flight's omp and every run of the airport open at once.
 */
import { openPlans } from "../plan-store.ts";
import { openStore } from "../sqlite.ts";
import { groupingOps } from "./grouping.ts";
import { lifecycleOps } from "./lifecycle.ts";
import { newsOps } from "./news.ts";
import { readingOps } from "./reading.ts";
import { sessionRowOps } from "./session-rows.ts";
import { createShared } from "./shared.ts";
import { SCHEMA, SCHEMA_VERSION, TICKET_FILE } from "./schema.ts";
import { TicketError, type Tickets } from "./types.ts";

/** `random` picks a new label's colour: a number in [0, 1), as `Math.random` gives; tests pass their own. */
export function openTickets(file: string, random: () => number = Math.random): Tickets {
	const db = openStore(file, {
		name: TICKET_FILE,
		version: SCHEMA_VERSION,
		schema: SCHEMA,
		fail: message => new TicketError(message),
	});

	const shared = createShared(db, random);

	const tickets: Tickets = {
		plans: openPlans(db),
		...lifecycleOps(shared),
		...groupingOps(shared),
		...readingOps(shared),
		...sessionRowOps(shared),
		...newsOps(shared),
		dispose() {
			db.close();
		},
	};
	return tickets;
}
