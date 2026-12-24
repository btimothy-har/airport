/** The `flight` tool's operations and what each needs, which a controller's tool and a flight's both check. */
import type { Effort } from "../../core/store/store.ts";

export type FlightOp = "new" | "start" | "assign" | "send" | "close" | "status" | "sessions" | "updates" | "watch" | "checkpoints" | "reset";
export type FlightParams = { op: FlightOp; flight?: string; title?: string; charter?: string; repo?: string; effort?: Effort; ticket?: number; text?: string; seconds?: number; limit?: number; status?: boolean; checkpoint?: number };

export const FLIGHT_NEEDS: Record<FlightOp, (keyof FlightParams)[]> = {
	new: ["title", "charter"],
	start: ["flight"],
	assign: ["flight", "ticket"],
	send: ["flight", "text"],
	close: ["flight"],
	status: [],
	sessions: [],
	updates: [],
	watch: ["seconds"],
	checkpoints: [],
	reset: [],
};
