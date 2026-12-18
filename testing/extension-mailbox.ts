/**
 * What the tests of a flight's mailbox share: the rows a program posts, what omp does with them and the watchers the session makes.
 */
import { expect, spyOn } from "bun:test";
import * as fs from "node:fs";
import nodeFs from "node:fs";
import { touchWake } from "../core/store/deliveries.ts";
import { createClient, type AirportClient } from "../client/index.ts";
import { mintTokenFile } from "./server.ts";
import { NOW, SESSION_NAME, SPACE, FLIGHT_ENV, type BootServerOptions, type Timer, type Rig, boot } from "./extension-rig.ts";

/** The message omp is handed for a row of the controller. */
export const MESSAGE = (nonce: string, text: string): string => `[from the controller (message ${nonce})]\n${text}\n[end of message ${nonce}]`;
/** The event omp emits when it starts a message of the user role. */
export const userStart = (content: string | object[]): object => ({ type: "message_start", message: { role: "user", content, timestamp: NOW } });
export const parts = (text: string): object[] => [{ type: "text", text }];
export const until = async (what: string, holds: () => boolean, ms = 1000): Promise<void> => {
	for (const end = Date.now() + ms; !holds(); await Bun.sleep(5)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};
export const untilAsync = async (what: string, holds: () => Promise<boolean>, ms = 2000): Promise<void> => {
	for (const end = Date.now() + ms; !(await holds()); await Bun.sleep(10)) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
	}
};
/** A flight whose interactive main session started: it armed its mailbox and watches the wake folder. */
export const started = async (): Promise<Rig> => {
	const rig = await boot(FLIGHT_ENV);
	await rig.fire("session_start");
	return rig;
};
/** A flight whose interactive main session started in server mode against a real Rust server. */
export const startedServer = async (
	env: Record<string, string | undefined> = FLIGHT_ENV,
	server: boolean | BootServerOptions = true,
): Promise<Rig> => {
	const rig = await boot(env, { server });
	await rig.fire("session_start");
	return rig;
};
const mintClient = async (
	rig: Rig,
	req: { role: "controller" | "pilot"; tower_id: string; flight_id: string | null; terminal_key: string },
): Promise<AirportClient> => {
	const minted = await mintTokenFile(rig.server!.running, req);
	return createClient({ baseUrl: rig.server!.running.url, tokenFile: minted.tokenFile });
};
/** Mints a controller client on `rig`'s running test server for `space`. */
export const mintController = (rig: Rig, space = SPACE): Promise<AirportClient> =>
	mintClient(rig, { role: "controller", tower_id: space, flight_id: null, terminal_key: `controller:${space}` });
/** Mints a peer pilot client on `rig`'s running test server. */
export const mintPeer = (rig: Rig, flightId: string, terminal: string, space = SPACE): Promise<AirportClient> =>
	mintClient(rig, { role: "pilot", tower_id: space, flight_id: flightId, terminal_key: terminal });
/** What the program does for a send: posts the row, then touches the session's wake file. */
export const posted = (rig: Rig, text: string, sender = "controller", session = SESSION_NAME): { id: number; nonce: string } => {
	const row = rig.deliveries.post(session, sender, text, Date.now());
	touchWake(rig.home, session, Date.now());
	return row;
};
/** What omp does when it starts a turn with the message of a row: `before_agent_start`, then the user message's `message_start`. */
export const taken = async (rig: Rig, row: { nonce: string }, text: string): Promise<void> => {
	await rig.fire("before_agent_start", { systemPrompt: ["omp's prompt"] });
	await rig.fire("message_start", userStart(parts(MESSAGE(row.nonce, text))));
};
/** A row left for the session with no wake event: nothing drains it until a test drains. */
export const left = (rig: Rig, text: string, sender = "controller"): { id: number; nonce: string } => rig.deliveries.post(SESSION_NAME, sender, text, Date.now());
/** A drain, as a session switch makes one. */
export const drained = (rig: Rig): Promise<unknown> => rig.fire("session_switch");
/** The lengths of the timers in `timers` that are not cleared. */
export const waits = (timers: Timer[]): number[] => timers.filter(timer => !timer.cleared).map(timer => timer.ms);
/** The calls omp got as a plain send: an aside carries `deliverAs`. */
export const plain = (rig: Rig): unknown[][] => rig.sent.filter(([, options]) => !(options && typeof options === "object" && "deliverAs" in options));
/** The repair tick of the footer, which runs every 60 s. */
export const tick = (rig: Rig): Timer => {
	const live = rig.footer.filter(timer => !timer.cleared);
	expect(live).toHaveLength(1);
	expect(live[0].ms).toBe(60_000);
	return live[0];
};
/**
 * Records the watchers `fs.watch` makes, the listener each was given (a test calls one itself for an event the real watcher does not give) and the file name of each
 * event they deliver, and fails the next call as `failNext` says; the spy sits on both spellings of the module (Bun patches them separately). A test that expects no
 * reaction to an event waits for `heard` of it, then looks: the session's own listener was registered first, so it has run by then.
 */
export const watching = () => {
	const real = fs.watch;
	const watchers: fs.FSWatcher[] = [];
	const listeners: ((event: string, name: string | null) => void)[] = [];
	const seen: string[] = [];
	let failing: Error | undefined;
	const recording = ((...args: Parameters<typeof fs.watch>) => {
		if (failing) {
			const error = failing;
			failing = undefined;
			throw error;
		}
		const watcher = real(...args);
		watcher.on("change", (_event, name) => seen.push(String(name)));
		watchers.push(watcher);
		listeners.push(args[1] as never);
		return watcher;
	}) as never;
	const spies = [spyOn(fs, "watch"), spyOn(nodeFs, "watch")].map(spy => spy.mockImplementation(recording));
	return {
		watchers,
		listeners,
		failNext: (error: Error) => {
			failing = error;
		},
		heard: (session: string): Promise<void> => until(`the watcher to deliver an event of ${session}`, () => seen.includes(encodeURIComponent(session))),
		restore: () => {
			for (const spy of spies.reverse()) spy.mockRestore();
		},
	};
};

/** A promise a test settles itself: what omp's call is while the turn it starts runs. */
export type Gate = PromiseWithResolvers<void>;
