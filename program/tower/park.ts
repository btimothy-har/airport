import { type Context, appJson, hcJson } from "../../core/host/run.ts";
import { AirportError } from "../../core/store/store.ts";

/**
 * `/park`: takes the flight's own terminal out of its tab, the one a person gave it with Herdr's keep-as-tab, so that Herdr shows it under its
 * tower's terminal in the sidebar again. The session keeps running. Herdr answers a park of a terminal that is in no tab as it answers one that is,
 * so the terminal's `herdr.tab` label is read first.
 */
export async function park(ctx: Pick<Context, "run" | "env">): Promise<string> {
	const terminal = ctx.env.HC_TERMINAL_ID;
	if (ctx.env.AIRPORT_ROLE === "controller") throw new AirportError("park is a flight's command: a tower's terminal is a tab");
	if (ctx.env.AIRPORT_ROLE !== "flight" || !terminal) throw new AirportError("park runs in a flight's session");
	const { labels } = await hcJson<{ labels?: Record<string, string> }>(ctx.run, ["get", terminal, "--json"]);
	if (!labels?.["herdr.tab"]) throw new AirportError(`${terminal} is in no tab: nothing to park`);
	await appJson(ctx.run, ["do", "terminal.park", JSON.stringify({ terminal })]);
	return `parked ${terminal}: its tab is gone, the session keeps running, and it shows under its tower in the sidebar again`;
}
