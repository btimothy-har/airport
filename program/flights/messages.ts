import * as path from "node:path";
import { MAX_MESSAGE_LENGTH } from "../../core/store/tickets/limits.ts";
import { flightOfSession, mayTake, terminalOfSession, sessionName, sessionPrefix } from "../../core/store/tickets/names.ts";
import { type TicketState, type Tickets } from "../../core/store/tickets/types.ts";
import { DELIVERY_FILE, DELIVERY_MS, GRACE_MS, type DeliveryState, openDeliveries, touchWake } from "../../core/store/deliveries.ts";
import { type Context, type Live, liveTerminals } from "../../core/host/run.ts";
import { type Tower, AirportError, type Flight } from "../../core/store/store.ts";
import { CONTROLLER_SENDER, assignText, unfitSender, unfitText } from "../../core/format/text.ts";
import { SESSION_ENDED, STARTING_MS, flightOf, isMain, othersInWorktree, sessionStateOf } from "./flight-state.ts";

/** How often `deliver` reads its delivery's row. */
export const DELIVERY_POLL_MS = 25;
// What a stopped `assign` and `send` say; nothing was delivered.
const STOPPED = "the send was stopped: nothing was delivered";

/**
 * The flight for `assign` and `send`, with the terminal list it was judged by: its session must be live, and a repository flight's
 * worktree no other live flight's. One that has ended is settled first for the controller: what it holds goes back to the queue.
 * A flight only reads.
 */
async function liveFlight(ctx: Context, tower: Tower, tickets: Tickets, id: string): Promise<{ flight: Flight; live: Live }> {
	const flight = flightOf(tower, id);
	const live = await liveTerminals(ctx.run);
	const now = ctx.now();
	const state = sessionStateOf(flight, live, now);
	if (state === "ended") {
		if (ctx.env.AIRPORT_FLIGHT) throw new AirportError(`flight ${id}'s session has ended: send it to the controller instead`);
		const name = sessionName(tower.space, flight.id, flight.terminal);
		tickets.releaseAll(name, name, SESSION_ENDED, now);
		throw new AirportError(`flight ${id}'s session has ended: start it again, on the user's yes`);
	}
	if (state === "starting") throw new AirportError(`flight ${id} is still starting: ${ctx.env.AIRPORT_FLIGHT ? "send it to the controller instead" : "try again shortly"}`);
	// No work is handed into a shared worktree; `close` would remove it from under the other flight and `start` continue in it, so the user decides.
	const worktree = tickets.sessionRow(sessionName(tower.space, flight.id, flight.terminal))?.worktree;
	const others = worktree && !isMain(flight, worktree) ? await othersInWorktree(ctx, tickets, tower, flight, worktree, live) : [];
	if (others.length > 0) throw new AirportError(`flight ${id} shares its worktree ${worktree} with ${others.join(", ")}: ${ctx.env.AIRPORT_FLIGHT ? "send it to the controller instead" : "bring it to the user"}`);
	return { flight, live };
}

/**
 * Refuses a text for `op` that is not fit to hand to a session or to leave for the controller: what `unfitText` faults (a control character but newline and tab,
 * a line or paragraph separator, or an `<hc>` or `<system-…>` tag); with `limited`, more than MAX_MESSAGE_LENGTH code points; with `blank`, an empty or blank one too.
 */
export function checkText(op: string, text: string, { blank, limited }: { blank: boolean; limited: boolean }): void {
	const unfit = unfitText(text);
	if ((blank && text.trim() === "") || (limited && [...text].length > MAX_MESSAGE_LENGTH) || unfit === "control") {
		const size = limited ? (blank ? `of 1 to ${MAX_MESSAGE_LENGTH} characters, not all blank` : `of at most ${MAX_MESSAGE_LENGTH} characters`) : "";
		throw new AirportError(`${op} needs a text ${[size, "with no control character or line separator but newline and tab"].filter(Boolean).join(", ")}`);
	}
	if (unfit === "tag") throw new AirportError(`${op} needs a text with no <hc> or <system-…> tag`);
}

/**
 * Hands the message to the flight's session through its mailbox, and answers only for what the row says. The session builds the message's first and last lines from the row's sender and nonce, so no text can change them.
 * A row still `pending` after DELIVERY_MS is withdrawn (a claim and a withdrawal compete for it, so a withdrawn message never arrives); one the session claimed meanwhile is waited for GRACE_MS more.
 * A stop (`ctx.signal`) before the post writes nothing; after it, it withdraws the row as the deadline does. An error after the post withdraws the row too, so a command that reports a failure leaves nothing that can arrive.
 * A withdrawal that loses to a claim, the end of the wait and an error are each followed by a read of the row, and the answer is the state at that last read: a row the session settled `delivered` meanwhile is a success, and a read that fails after a lost withdrawal leaves the answer unconfirmed.
 */
export async function deliver(ctx: Context, tower: Tower, flight: Flight, sender: string, text: string): Promise<void> {
	const session = sessionName(tower.space, flight.id, flight.terminal);
	const fromFlight = Boolean(ctx.env.AIRPORT_FLIGHT);
	const tail = fromFlight ? "send it to the controller instead" : "try again shortly, or bring it to the user";
	const mailbox = openDeliveries(path.join(ctx.home, DELIVERY_FILE));
	try {
		if (!mailbox.isArmed(session)) {
			throw new AirportError(`flight ${flight.id}'s session has not armed its mailbox: it runs an earlier airport build or has only just started; ${fromFlight ? "" : "restart it with /restart or "}${tail}`);
		}
		if (ctx.signal?.aborted) throw new AirportError(STOPPED);
		const posted = ctx.now();
		const { id } = mailbox.post(session, sender, text, posted);
		let state: DeliveryState | undefined;
		let stopped = false;
		try {
			touchWake(ctx.home, session, posted);
			const deadline = posted + DELIVERY_MS;
			state = mailbox.state(id);
			let withdrawing = false;
			// `pending` and `claimed` are the rows still open: the session settles a claimed row within moments, or it died.
			while (state === "pending" || state === "claimed") {
				const now = ctx.now();
				if (ctx.signal?.aborted) {
					// A withdrawal that loses to a claim leaves the row to its session: what it settles to is the answer.
					stopped = mailbox.withdraw(id);
					state = stopped ? "withdrawn" : mailbox.state(id);
					break;
				}
				if (now >= deadline && !withdrawing) {
					withdrawing = true;
					state = mailbox.withdraw(id) ? "withdrawn" : mailbox.state(id);
					continue;
				}
				if (now >= deadline + GRACE_MS) break;
				await ctx.sleep(DELIVERY_POLL_MS);
				state = mailbox.state(id);
			}
			// The session may have settled the row since the read that ended the loop: the answer goes by the last read.
			state = mailbox.state(id);
		} catch (error) {
			// An error after the post must not leave a row the session may still claim under a failure's answer: withdraw it. A withdrawal that loses to a claim is followed by a read, whose state is the answer;
			// when that read fails too, no state is known and the answer is the unconfirmed one, as the row may have been taken.
			let lost = false;
			let last: DeliveryState | undefined;
			try {
				lost = !mailbox.withdraw(id);
				if (lost) last = mailbox.state(id);
			} catch {
				// The store cannot be written or read: a withdrawal that did not lose leaves the error that got us here as the answer.
			}
			if (!lost) throw error;
			state = last;
		}
		if (state === "delivered") return;
		if (stopped) throw new AirportError(STOPPED);
		if (state === "withdrawn") throw new AirportError(`flight ${flight.id} did not take the message within ${DELIVERY_MS / 1000} s: it was withdrawn and will not arrive; ${tail}`);
		if (state === "failed") throw new AirportError(`flight ${flight.id}'s session could not take the message: not delivered; ${tail}`);
		throw new AirportError(`flight ${flight.id} took the message but did not confirm it: it may have arrived; check its status before you send it again`);
	} finally {
		mailbox.dispose();
	}
}

export async function send(ctx: Context, tower: Tower, tickets: Tickets, id: string, text: string): Promise<string> {
	const from = ctx.env.AIRPORT_FLIGHT;
	// A flight's id is never the controller's word: a process that says it is has forged its environment, and a delivery under that sender would carry the controller's first line.
	if (from === CONTROLLER_SENDER) throw new AirportError("a flight cannot send as the controller");
	// The row's sender names the flight to its reader: an id the tower does not list (closed since, or made up) is not posted.
	if (from && (unfitSender(from) || !tower.flights.some(listed => listed.id === from))) throw new AirportError("send needs AIRPORT_FLIGHT to name a flight of this tower");
	if (!from) {
		// The controller's text has no length in characters (a task's may be long), but it is as clean as a flight's.
		checkText("send", text, { blank: false, limited: false });
	} else {
		if (id === from) throw new AirportError("a flight does not send to itself");
		text = text.trim();
		checkText("send", text, { blank: true, limited: true });
		// `controller` is a word of the airport, so no flight has that id: the message is stored for the controller to read with its updates, never delivered to a session.
		if (id === "controller") {
			const terminal = ctx.env.HC_TERMINAL_ID;
			if (!terminal) throw new AirportError("a message to the controller needs HC_TERMINAL_ID");
			tickets.message(sessionName(tower.space, from, terminal), text, ctx.now());
			return "sent to the controller: it reads it with its updates";
		}
	}
	await deliver(ctx, tower, (await liveFlight(ctx, tower, tickets, id)).flight, from || CONTROLLER_SENDER, text);
	return `sent to ${id}`;
}

/** Tells a flight's pilot a ticket is its to claim, with the controller's custom instructions. Once the session took the message it puts an ended holder's claim back, then records the hand-over in the ticket's log; a message that was not delivered changes no ticket. */
export async function assign(ctx: Context, tower: Tower, tickets: Tickets, id: string, ticket: number, text: string): Promise<string> {
	checkText("assign", text, { blank: false, limited: true });
	const { flight, live } = await liveFlight(ctx, tower, tickets, id);
	// The terminal list took time: a stop that came meanwhile ends the command before it puts anything back or posts.
	if (ctx.signal?.aborted) throw new AirportError(STOPPED);
	const name = sessionName(tower.space, flight.id, flight.terminal);
	const row = tickets.sessionRow(name);
	if (!row) throw new AirportError(ctx.now() - flight.launched < STARTING_MS ? `flight ${id} is still starting: try again shortly` : `flight ${id}'s session did not report in: close the flight and make it again`);
	if (!row.worktree) throw new AirportError(`flight ${id} is still starting: try again shortly`);
	if (isMain(flight, row.worktree)) throw new AirportError(`flight ${id} got no worktree: start it again`);
	const { repo, state, holder: heldBy } = tickets.get(ticket);
	let holder = heldBy;
	if (repo !== flight.repo.key) throw new AirportError(`ticket #${ticket} is in another place`);
	if (state === "new") throw new AirportError(`ticket #${ticket} is new: promote it with \`ticket ready\` first`);
	if (state === "closed") throw new AirportError(`ticket #${ticket} is closed`);
	const ownSpace = sessionPrefix(tower.space);
	const ownFlight = sessionPrefix(tower.space, flight.id);
	const ownerOf = (session: string): Flight | undefined => (session.startsWith(ownSpace) ? tower.flights.find(other => other.id === flightOfSession(session)) : undefined);
	const runs = (session: string): boolean => live.get(terminalOfSession(session) ?? "")?.state === "live";
	// The pilot's claim rule (another flight's ticket is free once that flight is closed), a session of another workspace whose
	// terminal is gone, and a claim of a listed flight's ended session, all of which `status` puts back too: the hand-over this
	// records lets the pilot claim it. A closed flight's terminal that still runs may be a failed launch that could not be ended,
	// and nothing is released on a guess. A ticket reported done stays with its flight, ended or not.
	const endedHolder = (other: string): boolean => {
		const owner = ownerOf(other);
		return owner !== undefined && sessionName(tower.space, owner.id, owner.terminal) === other && sessionStateOf(owner, live, ctx.now()) === "ended";
	};
	const free = (other: string): boolean =>
		other.startsWith(ownFlight) || (state === "claimed" && endedHolder(other)) || (!runs(other) && (mayTake(name, other, tower.flights.map(listed => listed.id)) || !other.startsWith(ownSpace)));
	const heldRefusal = (by: string, as: TicketState): AirportError => {
		const did = `ticket #${ticket} ${as === "done" ? "was reported done by" : "is held by"} ${by}`;
		const owner = ownerOf(by);
		if (!owner && by.startsWith(ownSpace)) return new AirportError(`${did}, whose terminal ${terminalOfSession(by)} may still run: end it in Herdr`);
		if (!owner) return new AirportError(`${did}, a flight of another tower: bring it to the user`);
		// A listed flight whose session has ended has no pilot to ask; starting it again is the user's to say.
		return new AirportError(`${did}: ${sessionStateOf(owner, live, ctx.now()) === "ended" ? `the session of flight ${owner.id} has ended: close that flight, or start it again on the user's yes` : "ask its pilot to let it go"}`);
	};
	if (holder && !free(holder)) throw heldRefusal(holder, state);
	// Back only to the flight that reported it done, in any of its sessions: another flight takes a done ticket as a first assignment.
	const back = state === "done" && !!holder?.startsWith(ownFlight);
	// Assigned to another live flight's current session and not claimed since (the newest entry by write order): its pilot still takes the ticket for its own.
	const handedTo = tickets.handedTo(ticket);
	const rival = handedTo === null || handedTo.startsWith(ownFlight) ? undefined : ownerOf(handedTo);
	const also = rival && sessionName(tower.space, rival.id, rival.terminal) === handedTo && sessionStateOf(rival, live, ctx.now()) !== "ended" ? `; it was assigned to ${rival.id} too, which has not claimed it: tell its pilot with \`flight send\`` : "";
	// Nothing changes before the delivery is confirmed.
	await deliver(ctx, tower, flight, CONTROLLER_SENDER, assignText(ticket, back, text));
	const unrecorded = `: nothing was recorded; tell ${id}'s pilot with \`flight send\` that #${ticket} is not its ticket`;
	// A claim by an ended holder of another flight is put back, as `status` does, so the hand-over comes after its `released`.
	let queued = "";
	if (holder && state === "claimed" && !holder.startsWith(ownFlight)) {
		if (tickets.release(ticket, holder, holder, SESSION_ENDED, ctx.now()).length > 0) {
			queued = `\nBack in the queue: #${ticket}`;
			holder = null;
		} else {
			// Another pilot claimed it, or it was closed, between the judgement and the release: the flight was told of a ticket that is not its own.
			const now = tickets.get(ticket);
			if (now.state === "closed") throw new AirportError(`told ${id} of #${ticket}, but it was closed meanwhile${unrecorded}`);
			if (now.holder && !now.holder.startsWith(ownFlight)) throw new AirportError(`told ${id} of #${ticket}, but ${now.holder} holds it now${unrecorded}`);
			holder = now.holder;
		}
	}
	const given = tickets.give(ticket, name, back, text, ctx.now(), holder);
	if (!given.recorded) {
		const why = given.ticket.state === "closed" ? "it was closed meanwhile" : `${given.ticket.holder} holds it now`;
		throw new AirportError(`told ${id} of #${ticket}, but ${why}${unrecorded}${queued}`);
	}
	return `${back ? `sent #${ticket} back to ${id}` : `assigned #${ticket} to ${id}`}${also}${queued}`;
}
