/** Server implementation of the `deliveries` domain (stubbed until Part 3). */
import type { AirportClient } from "../../../client/index.ts";
import { DeliveryError } from "../../../core/store/deliveries.ts";
import type { SessionStore } from "../store.ts";
import { notPorted } from "./index.ts";

export type DeliveriesDomain = Pick<
	SessionStore,
	"listPendingDeliveries" | "claimDelivery" | "ackDelivery" | "subscribeDeliveries"
>;

export function serverDeliveries(_client: AirportClient): DeliveriesDomain {
	return {
		async listPendingDeliveries() {
			notPorted("deliveries", DeliveryError);
		},
		async claimDelivery() {
			notPorted("deliveries", DeliveryError);
		},
		async ackDelivery() {
			notPorted("deliveries", DeliveryError);
		},
		async subscribeDeliveries() {
			notPorted("deliveries", DeliveryError);
		},
	};
}
