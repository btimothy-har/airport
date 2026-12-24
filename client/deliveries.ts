import { DeliveryError } from "./errors.ts";
import { encodeSegment, type HttpClient } from "./http.ts";
import type { components } from "./schema.d.ts";

export type Delivery = components["schemas"]["Delivery"];
export type DeliveryKind = components["schemas"]["DeliveryKind"];
export type DeliveryState = components["schemas"]["DeliveryState"];
export type AckMode = components["schemas"]["AckMode"];
export type WaitOutcome = components["schemas"]["WaitOutcome"];
export type CreateDeliveryRequest = components["schemas"]["CreateDeliveryRequest"];
export type CreateDeliveryResponse = components["schemas"]["CreateDeliveryResponse"];
export type DeliveryListResponse = components["schemas"]["DeliveryListResponse"];
export type AckDeliveryRequest = components["schemas"]["AckDeliveryRequest"];

export interface DeliveriesClient {
	list(recipientAgentId: string, state?: DeliveryState): Promise<Delivery[]>;
	create(req: CreateDeliveryRequest, opts?: { wait?: boolean; signal?: AbortSignal }): Promise<CreateDeliveryResponse>;
	get(deliveryId: number): Promise<Delivery>;
	claim(deliveryId: number): Promise<Delivery>;
	ack(deliveryId: number, mode: AckMode): Promise<Delivery>;
	withdraw(deliveryId: number): Promise<Delivery>;
}

export function createDeliveriesClient(http: HttpClient): DeliveriesClient {
	return {
		async list(recipientAgentId, state) {
			const res = await http.request<DeliveryListResponse>({
				method: "GET",
				path: "/api/v1/deliveries",
				query: { recipient_agent_id: recipientAgentId, state },
				errorClass: DeliveryError,
			});
			return res.deliveries;
		},

		create(req, opts) {
			return http.request<CreateDeliveryResponse>({
				method: "POST",
				path: "/api/v1/deliveries",
				query: { wait: opts?.wait },
				body: req,
				signal: opts?.signal,
				errorClass: DeliveryError,
			});
		},

		get(deliveryId) {
			return http.request<Delivery>({
				method: "GET",
				path: `/api/v1/deliveries/${encodeSegment(deliveryId)}`,
				errorClass: DeliveryError,
			});
		},

		claim(deliveryId) {
			return http.request<Delivery>({
				method: "POST",
				path: `/api/v1/deliveries/${encodeSegment(deliveryId)}/claim`,
				errorClass: DeliveryError,
			});
		},

		ack(deliveryId, mode) {
			const body: AckDeliveryRequest = { mode };
			return http.request<Delivery>({
				method: "POST",
				path: `/api/v1/deliveries/${encodeSegment(deliveryId)}/ack`,
				body,
				errorClass: DeliveryError,
			});
		},

		withdraw(deliveryId) {
			return http.request<Delivery>({
				method: "POST",
				path: `/api/v1/deliveries/${encodeSegment(deliveryId)}/withdraw`,
				errorClass: DeliveryError,
			});
		},
	};
}
