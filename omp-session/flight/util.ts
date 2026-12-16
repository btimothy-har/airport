/** The package's one record guard: a parsed boundary value is a plain map; its fields stay unknown. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Collapses whitespace to single spaces and caps at `max` code points, so untrusted text (validator findings, agent results and records in status) stays on one line. */
export const oneLine = (text: string, max: number): string => [...text.replace(/\s+/g, " ").trim()].slice(0, max).join("");

export type ToolOut = { content: { type: "text"; text: string }[]; isError?: boolean };

export function textOut(text: string, isError = false): ToolOut {
	return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

export function fail(message: string): ToolOut {
	return textOut(message, true);
}
