import { type AgentsClient, createAgentsClient } from "./agents.ts";
import { createDeliveriesClient, type DeliveriesClient } from "./deliveries.ts";
import { type EventStream, type EventStreamOptions, openEventStream } from "./events.ts";
import { type ClientOptions, HttpClient } from "./http.ts";

export interface AirportClient {
	readonly http: HttpClient;
	readonly deliveries: DeliveriesClient;
	readonly agents: AgentsClient;
	events(options: EventStreamOptions): EventStream;
}

export function createClient(options: ClientOptions): AirportClient {
	const http = new HttpClient(options);
	return {
		http,
		deliveries: createDeliveriesClient(http),
		agents: createAgentsClient(http),
		events: eventOptions => openEventStream(http, eventOptions),
	};
}

export * from "./agents.ts";
export * from "./deliveries.ts";
export * from "./errors.ts";
export * from "./events.ts";
export * from "./http.ts";
