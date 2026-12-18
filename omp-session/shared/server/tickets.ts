/** Server implementation of the `tickets` domain (stubbed until Part 4). */
import type { AirportClient } from "../../../client/index.ts";
import { TicketError } from "../../../core/store/tickets/types.ts";
import type { SessionStore } from "../store.ts";
import { notPorted } from "./index.ts";

export type TicketsDomain = Pick<
	SessionStore,
	| "listTickets"
	| "getTicket"
	| "fileTicket"
	| "claimTicket"
	| "noteTicket"
	| "doneTickets"
	| "releaseTicket"
	| "blockTicket"
	| "readyTickets"
	| "underTickets"
	| "afterTicket"
	| "labelTicket"
	| "colourLabel"
	| "closeTicket"
	| "labelsInUse"
	| "placesFiledBy"
>;

export function serverTickets(_client: AirportClient): TicketsDomain {
	return {
		async listTickets() {
			notPorted("tickets", TicketError);
		},
		async getTicket() {
			notPorted("tickets", TicketError);
		},
		async fileTicket() {
			notPorted("tickets", TicketError);
		},
		async claimTicket() {
			notPorted("tickets", TicketError);
		},
		async noteTicket() {
			notPorted("tickets", TicketError);
		},
		async doneTickets() {
			notPorted("tickets", TicketError);
		},
		async releaseTicket() {
			notPorted("tickets", TicketError);
		},
		async blockTicket() {
			notPorted("tickets", TicketError);
		},
		async readyTickets() {
			notPorted("tickets", TicketError);
		},
		async underTickets() {
			notPorted("tickets", TicketError);
		},
		async afterTicket() {
			notPorted("tickets", TicketError);
		},
		async labelTicket() {
			notPorted("tickets", TicketError);
		},
		async colourLabel() {
			notPorted("tickets", TicketError);
		},
		async closeTicket() {
			notPorted("tickets", TicketError);
		},
		async labelsInUse() {
			notPorted("tickets", TicketError);
		},
		async placesFiledBy() {
			notPorted("tickets", TicketError);
		},
	};
}
