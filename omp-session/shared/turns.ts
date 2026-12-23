/**
 * How a message reaches a session around its turns: the controller's look delivers custom unread-count notices
 * with `ASIDE_CUSTOM_DELIVERY` and times its post-turn check with `AFTER_TURN_MS` and `endsTurn`;
 * a flight's mailbox sends mid-turn user messages with `BUSY_DELIVERY`.
 */

/** How a custom message reaches a session: starts a turn when idle, and arrives as a non-interrupting aside at the next step boundary when mid-turn. */
export const ASIDE_CUSTOM_DELIVERY = { deliverAs: "aside" } as const;
/** How a user message reaches a flight session that is mid-turn: omp reads an aside after the current batch of tool calls, cuts no running tool, and puts no interjection notice above the text. */
export const BUSY_DELIVERY = { deliverAs: "aside", attribution: "agent" } as const;
export const AFTER_TURN_MS = 1000;
/** Whether an `agent_end` is a turn's end: a stop the run goes on from is not, unless only outside work (a background job) resumes it. */
export const endsTurn = (event: { willContinue?: boolean; awaitingAsyncWork?: boolean }): boolean => event.willContinue !== true || event.awaitingAsyncWork === true;
