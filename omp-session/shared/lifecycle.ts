/**
 * A session's name, the footer notice for a newer airport install or server build, and the `/park` command: what every session does from its start, whatever its role.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type Build, readBuild, readServerBuild } from "../../core/host/build.ts";
import { type Tower, AirportError, type Flight } from "../../core/store/store.ts";
import { type AirportSession } from "./session.ts";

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

/** Formats the footer notice when the installed airport build differs from this session or the running server. */
export function footerNotice(
	installed: Build,
	started: Build | undefined,
	serverCommit: string | undefined,
	installedServer: Build | undefined,
): string | undefined {
	const sessionDiffers = installed.version !== started?.version || installed.commit !== started?.commit;
	const serverDiffers =
		serverCommit !== undefined &&
		serverCommit !== "" &&
		serverCommit !== "unknown" &&
		installed.commit !== "unknown" &&
		serverCommit !== installed.commit;
	if (serverDiffers) {
		const needsRebuild =
			installedServer !== undefined &&
			installedServer.commit !== "unknown" &&
			installedServer.commit !== installed.commit;
		if (sessionDiffers) {
			return needsRebuild
				? "airport updated: /restart (no draft); shell: make airport SERVER=1 then airport server-agent restart"
				: "airport was updated: /restart (empty input); terminal: `airport server-agent restart`";
		}
		return needsRebuild
			? "airport was updated: in a terminal, run `make airport SERVER=1` then `airport server-agent restart`"
			: "airport was updated: run `airport server-agent restart` in a plain terminal";
	}
	return sessionDiffers ? "airport was updated: /restart this session when the input box is empty" : undefined;
}

export function registerLifecycle(s: AirportSession): void {
	const { pi, controller, space, value, store, activate, install, started } = s;
	/**
	 * Names the session as the airport calls it, unless the person named it: any name omp did not generate (`auto`) and the airport did not record.
	 * A new flight's omp starts before the tower store lists the flight, so its title comes in the launch (`AIRPORT_FLIGHT_TITLE`) when the store has no row yet.
	 */
	const nameSession = async (ctx: ExtensionContext): Promise<void> => {
		let tower: Tower | undefined;
		try {
			tower = await store.loadTower(space);
		} catch (error) {
			// An unreadable store leaves the name as it is; the tools say what is wrong with it.
			if (!(error instanceof AirportError)) throw error;
		}
		const id = value("AIRPORT_FLIGHT");
		const flightId = value("AIRPORT_FLIGHT_ID");
		const title =
			tower?.flights.find(found => (flightId && found.flightId ? found.flightId === flightId : found.id === id))?.title ??
			(value("AIRPORT_FLIGHT_TITLE") || undefined);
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
	/** Tells the person when the airport was installed again since this session loaded it or when the running server's build differs from the installed one; an install in the middle of its rewrite has no version file and changes nothing. */
	const checkInstall = async (ctx: ExtensionContext): Promise<void> => {
		const installed = readBuild(install);
		if (!installed) return;
		const serverCommit = await store.serverCommit();
		const installedServer = serverCommit ? readServerBuild(install) : undefined;
		ctx.ui.setStatus("airport", footerNotice(installed, started, serverCommit, installedServer));
	};
	// A session is named when it starts, and again after `/new`, which starts one with no name.
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		await nameSession(ctx);
		if (footer) ctx.clearTimer(footer);
		footer = ctx.setInterval(async () => {
			await checkInstall(ctx);
			s.repairMailbox?.();
		}, 60_000);
	});

	pi.on("session_switch", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		s.reports = 0;
		await activate();
		await nameSession(ctx);
	});

	// A person keeps a flight as a tab with Herdr's own command; this is the way back.
	pi.registerCommand("park", {
		description: "Take this flight's tab away: it shows under its tower in the sidebar again",
		handler: async (_args, ctx) => {
			if (ctx.agent.kind !== "main") return;
			if (controller) {
				ctx.ui.notify("park is a flight's command: a tower's terminal is a tab", "warning");
				return;
			}
			const flightId = value("AIRPORT_FLIGHT_ID");
			if (!flightId) {
				ctx.ui.notify("this session has no flight id (AIRPORT_FLIGHT_ID is not set): start the flight again", "warning");
				return;
			}
			try {
				const text = await store.parkFlight(space, flightId);
				ctx.ui.notify(text, "info");
			} catch (error) {
				if (error instanceof AirportError) {
					ctx.ui.notify(error.message, "warning");
					return;
				}
				throw error;
			}
		},
	});
}
