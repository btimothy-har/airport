/**
 * A session's name, the notice that the airport was installed again, and the `/park` command: what every session does from its start, whatever its role.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { buildText, readBuild } from "../../core/host/build.ts";
import { type Tower, AirportError, type Flight, load } from "../../core/store/store.ts";
import { type AirportSession, towerPaths } from "./session.ts";
import { runAirport } from "./airport-process.ts";

/**
 * What a tower's omp sessions are called, in the shape of omp's own titles (an icon, a tag in capitals, a colon, words): the
 * one place the two forms are spelled. The icons are Nerd Fonts glyphs, as omp's own titles use: `nf-md-airport` (a control
 * tower) and `nf-md-airplane`.
 */
const SESSION_TITLES = {
	controller: (tower: Tower): string => `\u{f084b} TOWER: ${tower.label === "~" ? "HOME" : tower.label.toUpperCase()}`,
	flight: (flight: Pick<Flight, "id" | "title">): string => `\u{f001d} ${flight.id.toUpperCase()}: ${flight.title}`,
};
/** The session entry that records a name the airport gave: omp records an extension's name and the person's `/rename` alike, as the user's. */
const NAME_ENTRY = "airport-name";

export function registerLifecycle(s: AirportSession): void {
	const { pi, controller, home, space, value, activate, install, started } = s;
	/**
	 * Names the session as the airport calls it, unless the person named it: any name omp did not generate (`auto`) and the airport did not record.
	 * A new flight's omp starts before the tower store lists the flight, so its title comes in the launch (`AIRPORT_FLIGHT_TITLE`) when the store has no row yet.
	 */
	const nameSession = async (ctx: ExtensionContext): Promise<void> => {
		const where = towerPaths(home, space);
		let tower: Tower | undefined;
		try {
			tower = where && load(where);
		} catch (error) {
			// An unreadable store leaves the name as it is; the tools say what is wrong with it.
			if (!(error instanceof AirportError)) throw error;
		}
		const id = value("AIRPORT_FLIGHT");
		const title = tower?.flights.find(found => found.id === id)?.title ?? (value("AIRPORT_FLIGHT_TITLE") || undefined);
		const name = controller ? tower && SESSION_TITLES.controller(tower) : title !== undefined && SESSION_TITLES.flight({ id, title });
		const current = pi.getSessionName();
		if (!name || name === current) return;
		if (current && ctx.sessionManager.getHeader()?.titleSource !== "auto") {
			const given = ctx.sessionManager.getEntries().findLast(entry => entry.type === "custom" && entry.customType === NAME_ENTRY);
			const data = given?.type === "custom" ? given.data : undefined;
			if (!(data && typeof data === "object" && "name" in data && data.name === current)) return;
		}
		await pi.setSessionName(name);
		pi.appendEntry(NAME_ENTRY, { name });
	};
	let footer: Timer | undefined;
	/** Tells the person when the airport was installed again since this session loaded it; an install in the middle of its rewrite has no version file and changes nothing. */
	const checkInstall = (ctx: ExtensionContext): void => {
		const installed = readBuild(install);
		if (!installed) return;
		const same = installed.version === started?.version && installed.commit === started.commit;
		ctx.ui.setStatus("airport", same ? undefined : `airport ${buildText(installed)} is installed; this session runs ${buildText(started)}: /restart when the input box is empty`);
	};
	// A session is named when it starts, and again after `/new`, which starts one with no name.
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		await nameSession(ctx);
		if (footer) ctx.clearTimer(footer);
		footer = ctx.setInterval(() => {
			checkInstall(ctx);
			s.repairMailbox?.();
		}, 60_000);
	});

	pi.on("session_switch", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		s.reports = 0;
		await activate();
		await nameSession(ctx);
	});

	// A person keeps a flight as a tab with Herdr's own command; this is the way back. The airport program says what it did or why it could not, a controller's refusal included.
	pi.registerCommand("park", {
		description: "Take this flight's tab away: it shows under its tower in the sidebar again",
		handler: async (_args, ctx) => {
			if (ctx.agent.kind !== "main") return;
			const ran = await runAirport(["park"], undefined, undefined, 30_000);
			ctx.ui.notify(ran.text, ran.code === 0 ? "info" : "warning");
		},
	});
}
