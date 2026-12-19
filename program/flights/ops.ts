import { TicketError } from "../../core/store/tickets/types.ts";
import { DeliveryError } from "../../core/store/deliveries.ts";
import { PlanError } from "../../core/store/plan-store.ts";
import { type Context, appJson, folderPlaceKey, spaceOf } from "../../core/host/run.ts";
import { listSessions } from "./sessions.ts";
import { AirportError, DEFAULT_SESSIONS, MAX_SESSIONS, type NewFlight, paths } from "../../core/store/store.ts";
import { type FolderClaim, openProgramStore } from "../store.ts";
import { folderHeldMessage } from "../tower/folder-claim.ts";
import type { AppSpace } from "../tower/types.ts";
import { close } from "./close-flight.ts";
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
	const space = await spaceOf(ctx);
	const p = paths(ctx.home, space);
	const store = openProgramStore(ctx);
	try {
		const tower = await store.loadTower(space);
		if (!tower) {
			if (op === "status" && store.mode === "server") {
				let claim: FolderClaim | undefined;
				try {
					const { spaces } = await appJson<{ spaces: AppSpace[] }>(ctx.run, ["ls"]);
					const found = spaces.find(candidate => candidate.id === space);
					if (found) claim = (await store.listFolderClaims(folderPlaceKey(found.folder)))[0];
				} catch (error) {
					if (!(error instanceof AirportError) || error.kind === "server_older") throw error;
				}
				if (claim) throw new AirportError(folderHeldMessage(claim), "folder_claimed");
			}
			throw new AirportError("this workspace has no tower yet");
		}
		// The arguments each operation needs were checked above. Each `await` keeps the store open until the operation ends.
		switch (op) {
			case "new":
				return await create(ctx, p, tower, store, args.input!);
			case "start":
				return await start(ctx, p, tower, store, args.flight!);
			case "assign":
				return await assign(ctx, tower, store, args.flight!, args.ticket!, args.text ?? "");
			case "send":
				return await send(ctx, tower, store, args.flight!, args.text!);
			case "status":
				return await status(ctx, tower, store, args.json === true, args.withText === true);
			case "sessions":
				return await listSessions(ctx, tower, store, { flight: args.flight, limit });
			case "flightplan":
				return await flightplan(ctx, tower, store, args.flight!, args.plan!);
			default:
				return await close(ctx, tower, store, args.flight!);
		}
	} catch (error) {
		throw error instanceof TicketError || error instanceof DeliveryError || error instanceof PlanError ? new AirportError(error.message) : error;
	} finally {
		store.dispose();
	}
}
