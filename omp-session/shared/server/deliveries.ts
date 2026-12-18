/** Server implementation of the `deliveries` domain: listing pending deliveries, claiming, acknowledging, and subscribing to live delivery events. */
import { type AirportClient, ClientError } from "../../../client/index.ts";
import { AirportError } from "../../../core/store/store.ts";
import type { SessionStore } from "../store.ts";
import { fixedServerErrorMessage, sessionAirportError } from "./index.ts";

type DeliveriesDomain = Pick<
	SessionStore,
	"listPendingDeliveries" | "claimDelivery" | "ackDelivery" | "subscribeDeliveries"
>;

export function serverDeliveries(client: AirportClient): DeliveriesDomain {
	return {
		async listPendingDeliveries(terminalKey) {
			try {
				return await client.deliveries.list(terminalKey, "pending");
			} catch (error) {
				sessionAirportError(error);
			}
		},
		async claimDelivery(deliveryId) {
			try {
				return await client.deliveries.claim(deliveryId);
			} catch (error) {
				sessionAirportError(error);
			}
		},
		async ackDelivery(deliveryId, mode) {
			try {
				return await client.deliveries.ack(deliveryId, mode);
			} catch (error) {
				sessionAirportError(error);
			}
		},
		async subscribeDeliveries(towerId, options) {
			return client.events({
				towerId,
				scope: ["delivery_created"],
				lastEventId: options.lastEventId,
				onEvent: options.onEvent,
				onResync: options.onResync,
				onError: options.onError
					? err => options.onError!(err instanceof ClientError ? new AirportError(fixedServerErrorMessage(err), err.code) : err)
					: undefined,
			});
		},
	};
}
