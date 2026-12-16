/**
 * What every tool of the extension answers with, and the refusal of a call that lacks a field its operation needs.
 */
import { AirportError } from "../../core/store/store.ts";

export interface ToolResult {
	content: [{ type: "text"; text: string }];
	isError?: boolean;
}

export const reply = (text: string, isError = false): ToolResult => ({ content: [{ type: "text", text }], ...(isError && { isError }) });

/** Refuses a call that lacks a field its operation needs; an empty string or list counts as lacking. The refusal shows `tickets` as `ticket or tickets`: a lone `ticket` is a list of one. */
export function needs(op: string, params: Record<string, unknown>, fields: string[]): void {
	const lacking = (field: string): boolean => params[field] === undefined || params[field] === "" || (Array.isArray(params[field]) && params[field].length === 0);
	if (fields.some(lacking)) throw new AirportError(`${op} needs ${fields.map(field => (field === "tickets" ? "ticket or tickets" : field)).join(", ")}`);
}
