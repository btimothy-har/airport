import * as path from "node:path";
import { openTickets } from "../../core/store/tickets/open.ts";
import { TICKET_FILE } from "../../core/store/tickets/schema.ts";
import { TicketError } from "../../core/store/tickets/types.ts";
import { DeliveryError } from "../../core/store/deliveries.ts";
import { PlanError } from "../../core/store/plan-store.ts";
import { type Context, spaceOf } from "../../core/host/run.ts";
import { listSessions } from "./sessions.ts";
import { AirportError, DEFAULT_SESSIONS, MAX_SESSIONS, type NewFlight, paths } from "../../core/store/store.ts";
import { close } from "./close-flight.ts";
import { loaded } from "./flight-state.ts";
import { type PlanAsk, flightplan } from "./flightplan.ts";
import { refuseFromFlight, refuseOutsideSession } from "./guards.ts";
import { assign, send } from "./messages.ts";
import { create } from "./new-flight.ts";
import { start } from "./start-flight.ts";
import { status } from "./status.ts";

export interface Args { flight?: string; text?: string; ticket?: number; input?: NewFlight; json?: boolean; withText?: boolean; limit?: number; plan?: PlanAsk }

// What each operation needs from its arguments, in the order the error names them. A Map: an `op` is any string, and a plain object would know `constructor`.
const NEEDS = new Map<string, ("flight" | "text" | "ticket" | "input" | "plan")[]>([["new", ["input"]], ["start", ["flight"]], ["assign", ["flight", "ticket"]], ["send", ["flight", "text"]], ["close", ["flight"]], ["status", []], ["sessions", []], ["flightplan", ["plan", "flight"]]]);

/** `limit` as `sessions` takes it: the default when none is given, else a whole number from 1 to MAX_SESSIONS. */
function sessionsLimit(limit: number | undefined): number {
	if (limit === undefined) return DEFAULT_SESSIONS;
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SESSIONS) throw new AirportError(`sessions needs a limit of 1 to ${MAX_SESSIONS}`);
	return limit;
}

export async function runOp(op: string, args: Args, ctx: Context): Promise<string> {
	const needs = NEEDS.get(op);
	if (!needs) throw new AirportError(`unknown operation: ${op}`);
	refuseFromFlight(op, ctx);
	refuseOutsideSession(op, ctx);
	if (needs.some(field => !args[field])) throw new AirportError(`${op} needs ${needs.join(", ")}`);
	// Judged before the workspace is looked up, so a bad limit reads nothing.
	const limit = op === "sessions" ? sessionsLimit(args.limit) : undefined;
	const p = paths(ctx.home, await spaceOf(ctx));
	const tower = loaded(p);
	try {
		const tickets = openTickets(path.join(ctx.home, TICKET_FILE));
		try {
			// The arguments each operation needs were checked above. Each `await` keeps the ticket file open until the operation ends.
			switch (op) {
				case "new":
					return await create(ctx, p, tower, tickets, args.input!);
				case "start":
					return await start(ctx, p, tower, tickets, args.flight!);
				case "assign":
					return await assign(ctx, tower, tickets, args.flight!, args.ticket!, args.text ?? "");
				case "send":
					return await send(ctx, tower, tickets, args.flight!, args.text!);
				case "status":
					return await status(ctx, tower, tickets, args.json === true, args.withText === true);
				case "sessions":
					return listSessions(ctx, tower, tickets, { flight: args.flight, limit });
				case "flightplan":
					return await flightplan(ctx, tower, tickets, args.flight!, args.plan!);
				default:
					return await close(ctx, p, tower, tickets, args.flight!);
			}
		} finally {
			tickets.dispose();
		}
	} catch (error) {
		throw error instanceof TicketError || error instanceof DeliveryError || error instanceof PlanError ? new AirportError(error.message) : error;
	}
}
