/** What the airport does with a link that an agent wrote and the ticket board's mod may open. */

/** `value` as a URL, when it is an `https:` one. Links are agent-written and the mod opens them, so nothing else is offered as one. */
export const httpsUrl = (value: string | null): string | undefined => {
	const url = value === null ? null : URL.parse(value);
	return url?.protocol === "https:" ? url.href : undefined;
};
