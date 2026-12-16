import { type Context, hcJson, liveTerminals } from "../../core/host/run.ts";
import { AirportError, stores } from "../../core/store/store.ts";
import { END_ITS_OMP, inboxFlag, writeRole } from "./controller-command.ts";

/**
 * After an install: writes each controller's role file again and names the live controllers and flights of `ctx.home` still running the
 * files they started with. A session counts only when its terminal runs an agent and is its own (the controller's role file in its command,
 * the flight's label); a terminal `hc` cannot read is left out. A controller whose command has no inbox extension is named with a note that it has to be ended:
 * `/restart` keeps its command line. Types nothing: a `/restart` would go out with any draft in the input box.
 */
export async function sessionsOnOldFiles(ctx: Context): Promise<string[]> {
	const live = await liveTerminals(ctx.run);
	const named: string[] = [];
	type Info = { argv?: string[]; foreground?: { argv?: string[] }; labels?: Record<string, string> };
	const name = async (label: string, terminal: string, owns: (info: Info) => boolean, note: (info: Info) => string = () => ""): Promise<void> => {
		const session = live.get(terminal);
		if (session?.state !== "live" || session.status === null) return;
		try {
			const info = await hcJson<Info>(ctx.run, ["get", terminal, "--json"]);
			if (owns(info)) named.push(`${label} (terminal ${terminal})${note(info)}`);
		} catch (error) {
			if (!(error instanceof AirportError)) throw error;
		}
	};
	const inbox = inboxFlag(ctx.install);
	for (const { paths: p, tower } of stores(ctx.home)) {
		if (!tower) continue;
		writeRole(ctx, p, tower);
		const role = `--system-prompt-template=${p.role}`;
		const holds = (info: Info, word: string): boolean => Boolean(info.argv?.includes(word) || info.foreground?.argv?.includes(word));
		if (tower.controller) await name(`${tower.label}'s controller`, tower.controller.terminal, info => holds(info, role), info => (holds(info, inbox) ? "" : `: it lacks the inbox extension, which /restart would not add: ${END_ITS_OMP}`));
		for (const flight of tower.flights) await name(`${tower.label}'s flight ${flight.id}`, flight.terminal, info => info.labels?.flight === flight.id);
	}
	return named;
}
