/** Server implementation of the `plans` domain (stubbed until Part 2). */
import type { AirportClient } from "../../../client/index.ts";
import { PlanError, type Plans } from "../../../core/store/plan-store.ts";
import type { SessionStore } from "../store.ts";
import { notPorted } from "./index.ts";

type PlansDomain = Pick<SessionStore, "planCurrent" | "planFile" | "planAct" | "syncPlans">;

const unportedPlans: Plans = {
	current() {
		notPorted("plans", PlanError);
	},
	file() {
		notPorted("plans", PlanError);
	},
	act() {
		notPorted("plans", PlanError);
	},
};

export function serverPlans(_client: AirportClient): PlansDomain {
	return {
		async planCurrent() {
			notPorted("plans", PlanError);
		},
		async planFile() {
			notPorted("plans", PlanError);
		},
		async planAct() {
			notPorted("plans", PlanError);
		},
		syncPlans() {
			return unportedPlans;
		},
	};
}
