/** Server implementation of the `deliveries` domain: listing pending deliveries, claiming, acknowledging, and subscribing to live delivery events. */
import { type AirportClient, ClientError } from "../../../client/index.ts";
import { AirportError } from "../../../core/store/store.ts";
import type { SessionStore } from "../store.ts";
import { fixedServerErrorMessage, ruleRefusalMessage, sessionAirportError } from "./index.ts";

type DeliveriesDomain = Pick<
	SessionStore,
	"listPendingDeliveries" | "claimDelivery" | "ackDelivery" | "subscribeDeliveries" | "subscribeTowerEvents"
>;

export function serverDeliveries(client: AirportClient): DeliveriesDomain {
	const subscribeTowerEvents: DeliveriesDomain["subscribeTowerEvents"] = async (towerId, scope, options) =>
		client.events({
			towerId,
			scope,
			lastEventId: options.lastEventId,
			sessionKey: options.sessionKey,
			runId: options.runId,
			onEvent: options.onEvent,
			onResync: options.onResync,
			onError: options.onError
				? err =>
						options.onError!(
							err instanceof ClientError
								? new AirportError(err.status === 409 ? ruleRefusalMessage(err) : fixedServerErrorMessage(err), err.code)
								: err,
						)
				: undefined,
		});

	return {
		async listPendingDeliveries(recipientAgentId) {
			try {
				return await client.deliveries.list(recipientAgentId, "pending");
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
		subscribeTowerEvents,
		subscribeDeliveries: (towerId, options) => subscribeTowerEvents(towerId, ["delivery_created"], options),
	};
}
