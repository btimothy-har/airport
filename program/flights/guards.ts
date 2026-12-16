import { type Context } from "../../core/host/run.ts";
import { AirportError } from "../../core/store/store.ts";
import { CONTROLLER_ROLE } from "../../core/format/text.ts";

/** A flight runs `status` and `send` and nothing else; `sessions` is the controller's alone, as it lists what sessions wrote. The command line asks first, before it reads arguments or stdin. */
export function refuseFromFlight(op: string, ctx: Context): void {
	if (!ctx.env.AIRPORT_FLIGHT || op === "status" || op === "send") return;
	throw new AirportError(op === "sessions" ? "only the controller lists earlier sessions" : "flights do not change the tower");
}

/**
 * `send` runs in a controller's session (`AIRPORT_ROLE` is `controller`) or a flight's (`AIRPORT_FLIGHT` is set), and `assign` and `flightplan` in a controller's: a person at a terminal reads with `status` and sends nothing by hand.
 * A guard against mistakes, not a barrier: a session can set AIRPORT_ROLE. The command line asks right after `refuseFromFlight` (so a flight's `assign` keeps that refusal), before it reads arguments or stdin.
 */
export function refuseOutsideSession(op: string, ctx: Context): void {
	if (ctx.env.AIRPORT_ROLE === CONTROLLER_ROLE) return;
	if (op === "send" && !ctx.env.AIRPORT_FLIGHT) throw new AirportError("send runs in a controller's or a flight's session: use the flight tool");
	if (op === "assign") throw new AirportError("assign runs in a controller's session: use the flight tool");
	if (op === "flightplan") throw new AirportError("flightplan runs in a controller's session: use the flightplan tool");
}

/** `new`, `start`, `assign`, `send`, `close` and `sessions` are the `flight` tool's in an agent's shell, `flightplan` the `flightplan` tool's. The extension runs the program without `OMPCODE`, so its own calls pass. */
export function refuseChangeInAgentShell(op: string, ctx: Context): void {
	if (ctx.env.OMPCODE && op !== "status") throw new AirportError(`${op} is refused in an agent's shell: use the ${op === "flightplan" ? "flightplan" : "flight"} tool`);
}

export function refuseInSession(ctx: Context): void {
	// A session must get agents' text only through the `ticket` tool, which marks it as theirs.
	if (ctx.env.AIRPORT_ROLE) throw new AirportError("airport sessions read tickets with the ticket tool");
}

/** The board's JSON commands print agents' text with no marking line, so they are not run in a shell an omp agent started: `airport tickets` and `airport ticket <n>` mark theirs. */
export function refuseInAgentShell(ctx: Context): void {
	if (ctx.env.OMPCODE) throw new AirportError("the ticket board's data is for the board: in an agent's shell use airport tickets and airport ticket <n>, which mark agents' text");
}

/**
 * The person's commands, refused where an agent runs them: an airport session, or a shell an omp agent started. A guard against a mistake,
 * not a barrier: it rests on `AIRPORT_ROLE` and `OMPCODE`, which a session can unset. `refusal` is the words of the command's own refusal.
 */
export function refuseAsAgent(ctx: Context, refusal: string): void {
	if (ctx.env.AIRPORT_ROLE || ctx.env.OMPCODE) throw new AirportError(refusal);
}
