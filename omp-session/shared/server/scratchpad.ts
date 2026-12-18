/** Server implementation of the `scratchpad` domain. */
import { type AirportClient, ClientError } from "../../../client/index.ts";
import { scrub } from "../../../core/format/text.ts";
import { ScratchpadError } from "../../../core/store/scratchpad.ts";
import { toScratchpadEntry } from "../../../core/store/server-map.ts";
import type { SessionStore } from "../store.ts";
import { fixedServerErrorMessage } from "./index.ts";

type ScratchpadDomain = Pick<
	SessionStore,
	"writeScratchpad" | "findScratchpad" | "getScratchpad" | "strikeScratchpad" | "allScratchpad"
>;
function scratchpadError(error: unknown): never {
	if (error instanceof ClientError) {
		if (error.status === 400 || error.status === 404 || error.status === 409) {
			throw new ScratchpadError(scrub(error.message));
		}
		throw new ScratchpadError(fixedServerErrorMessage(error));
	}
	throw error;
}

export function serverScratchpad(client: AirportClient): ScratchpadDomain {
	return {
		async writeScratchpad(space, text, standingRule, _now, evidence) {
			try {
				const entry = await client.scratchpad.create(space, { text, standing_rule: standingRule, evidence });
				return toScratchpadEntry(entry);
			} catch (error) {
				scratchpadError(error);
			}
		},
		async findScratchpad(space, query) {
			try {
				const res = await client.scratchpad.list(space, {
					text: query.text,
					standing_rule: query.standingRule,
					struck: query.struck,
					limit: query.limit,
				});
				return { entries: res.entries.map(toScratchpadEntry), more: res.more };
			} catch (error) {
				scratchpadError(error);
			}
		},
		async getScratchpad(space, ids) {
			try {
				const res = await client.scratchpad.list(space, { ids: ids.join(",") });
				return res.entries.map(toScratchpadEntry);
			} catch (error) {
				scratchpadError(error);
			}
		},
		async strikeScratchpad(space, id, reason, _now) {
			try {
				const entry = await client.scratchpad.strike(space, id, reason);
				return toScratchpadEntry(entry);
			} catch (error) {
				scratchpadError(error);
			}
		},
		async allScratchpad(space) {
			try {
				const res = await client.scratchpad.list(space, { all: true });
				return res.entries.map(toScratchpadEntry);
			} catch (error) {
				scratchpadError(error);
			}
		},
	};
}
