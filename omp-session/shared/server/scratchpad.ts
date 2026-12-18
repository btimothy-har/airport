/** Server implementation of the `scratchpad` domain (stubbed until Part 2). */
import type { AirportClient } from "../../../client/index.ts";
import { ScratchpadError } from "../../../core/store/scratchpad.ts";
import type { SessionStore } from "../store.ts";
import { notPorted } from "./index.ts";

export type ScratchpadDomain = Pick<
	SessionStore,
	"writeScratchpad" | "findScratchpad" | "getScratchpad" | "strikeScratchpad" | "allScratchpad"
>;

export function serverScratchpad(_client: AirportClient): ScratchpadDomain {
	return {
		async writeScratchpad() {
			notPorted("scratchpad", ScratchpadError);
		},
		async findScratchpad() {
			notPorted("scratchpad", ScratchpadError);
		},
		async getScratchpad() {
			notPorted("scratchpad", ScratchpadError);
		},
		async strikeScratchpad() {
			notPorted("scratchpad", ScratchpadError);
		},
		async allScratchpad() {
			notPorted("scratchpad", ScratchpadError);
		},
	};
}
