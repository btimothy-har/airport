/**
 * What the flight mailbox tests share: started sessions, minted clients and delivery event helpers.
 */
import { createClient, type AirportClient, type MintTokenRequest } from "../client/index.ts";
import { mintTokenFile } from "./server.ts";
import { ALPHA, NOW, SERVER_FLIGHT_ENV, type Rig, boot } from "./extension-rig.ts";

/** The message omp is handed for a row of the controller. */
export const MESSAGE = (nonce: string, text: string): string => `[from the controller (message ${nonce})]\n${text}\n[end of message ${nonce}]`;
/** The event omp emits when it starts a message of the user role. */
export const userStart = (content: string | object[]): object => ({ type: "message_start", message: { role: "user", content, timestamp: NOW } });
export const parts = (text: string): object[] => [{ type: "text", text }];
export const until = async (what: string, holds: () => boolean | Promise<boolean>, ms = 2000): Promise<void> => {
	for (const end = Date.now() + ms; !(await holds()); await Bun.sleep(5)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};
/** A flight whose interactive main session started against a real scratch server. */
export const startedServer = async (): Promise<Rig> => {
	const rig = await boot(SERVER_FLIGHT_ENV);
	await rig.fire("session_start");
	return rig;
};
const mintClient = async (rig: Rig, req: MintTokenRequest): Promise<AirportClient> => {
	const minted = await mintTokenFile(rig.server!.running, req);
	return createClient({ baseUrl: rig.server!.running.url, tokenFile: minted.tokenFile });
};
/** Mints a controller client on `rig`'s running test server for `rig.space`. */
export const mintController = (rig: Rig): Promise<AirportClient> =>
	mintClient(rig, { role: "controller", tower_id: rig.space, flight_id: null });
/** Mints a peer pilot client on `rig`'s running test server. */
export const mintPeer = async (rig: Rig, flightId: string, terminal: string): Promise<AirportClient> => {
	const existing = (await rig.server!.admin.agents.listFlights(rig.space)).find(
		f => f.callsign === flightId && f.status === "open",
	);
	const flight =
		existing ??
		(await rig.server!.admin.agents.upsertFlight(rig.space, flightId, {
			callsign: flightId,
			title: `Flight ${flightId}`,
			charter: "Work",
			repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main },
			effort: "med",
			terminal,
			launched: NOW,
			copy: { kind: "full", path: `/work/wt/${flightId}`, branch: `wt/${flightId}`, base: "main" },
		}));
	return mintClient(rig, { role: "pilot", tower_id: rig.space, flight_id: flight.id });
};
