import { type AgentsClient, createAgentsClient } from "./agents.ts";
import { type CheckpointsClient, createCheckpointsClient } from "./checkpoints.ts";
import { createDeliveriesClient, type DeliveriesClient } from "./deliveries.ts";
import { type EventStream, type EventStreamOptions, openEventStream } from "./events.ts";
import { type ClientOptions, HttpClient } from "./http.ts";
import { createMachineClient, type MachineClient } from "./machine.ts";
import { createMessageBoardClient, type MessageBoardClient } from "./message-board.ts";
import { createPlacesClient, type PlacesClient } from "./places.ts";
import { createPlansClient, type PlansClient } from "./plans.ts";
import { createScratchpadClient, type ScratchpadClient } from "./scratchpad.ts";
import { createTicketsClient, type TicketsClient } from "./tickets.ts";

export interface AirportClient {
	readonly http: HttpClient;
	readonly deliveries: DeliveriesClient;
	readonly agents: AgentsClient;
	readonly tickets: TicketsClient;
	readonly messageBoard: MessageBoardClient;
	readonly places: PlacesClient;
	readonly scratchpad: ScratchpadClient;
	readonly checkpoints: CheckpointsClient;
	readonly plans: PlansClient;
	readonly machine: MachineClient;
	events(options: EventStreamOptions): EventStream;
}

export function createClient(options: ClientOptions): AirportClient {
	const http = new HttpClient(options);
	return {
		http,
		deliveries: createDeliveriesClient(http),
		agents: createAgentsClient(http),
		tickets: createTicketsClient(http),
		messageBoard: createMessageBoardClient(http),
		places: createPlacesClient(http),
		scratchpad: createScratchpadClient(http),
		checkpoints: createCheckpointsClient(http),
		plans: createPlansClient(http),
		machine: createMachineClient(http),
		events: eventOptions => openEventStream(http, eventOptions),
	};
}

export * from "./agents.ts";
export * from "./checkpoints.ts";
export * from "./deliveries.ts";
export * from "./errors.ts";
export * from "./events.ts";
export * from "./http.ts";
export * from "./machine.ts";
export * from "./message-board.ts";
export * from "./places.ts";
export * from "./plans.ts";
export * from "./scratchpad.ts";
export * from "./tickets.ts";
