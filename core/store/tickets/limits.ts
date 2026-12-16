import { TicketError } from "./types.ts";

export const MAX_BODY_LENGTH = 8000;
export const MAX_TITLE_LENGTH = 120;
export const DEFAULT_WATCH_SECONDS = 30;
export const NOTE_BODY_ERROR = `a note needs a text of 1 to ${MAX_BODY_LENGTH} characters`;
/** The most characters (code points) a message to the controller, or a text a session sends to a flight, holds. */
export const MAX_MESSAGE_LENGTH = 2000;
export const MESSAGE_ERROR = `a message needs a text of 1 to ${MAX_MESSAGE_LENGTH} characters`;

export function trimmed(text: string, message: string): string {
	const value = text.trim();
	if (value.length < 1 || value.length > MAX_BODY_LENGTH) throw new TicketError(message);
	return value;
}
