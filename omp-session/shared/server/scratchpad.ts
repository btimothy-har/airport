/** Server implementation of the `scratchpad` domain. */
import { type AirportClient, ClientError } from "../../../client/index.ts";
import { ScratchpadError } from "../../../core/store/scratchpad.ts";
import { toScratchpadEntry } from "../../../core/store/server-map.ts";
import type { SessionStore } from "../store.ts";
import { fixedServerErrorMessage } from "./index.ts";

type ScratchpadDomain = Pick<
	SessionStore,
	"writeScratchpad" | "findScratchpad" | "getScratchpad" | "strikeScratchpad" | "allScratchpad"
>;

function scratchpadError(error: unknown): never {
	if (error instanceof ClientError) throw new ScratchpadError(fixedServerErrorMessage(error));
	throw error;
}

export function serverScratchpad(client: AirportClient): ScratchpadDomain {
	return {
		async writeScratchpad(space, text, standingRule, _now, evidence) {
			try {
				const entry = await client.scratchpad.create(space, {
					text,
					standing_rule: standingRule,
					...(evidence !== undefined ? { evidence } : {}),
				});
				return toScratchpadEntry(entry);
			} catch (error) {
				scratchpadError(error);
			}
		},
		async findScratchpad(space, query) {
			try {
				const res = await client.scratchpad.list(space, {
					...(query.text !== undefined ? { text: query.text } : {}),
					...(query.standingRule !== undefined ? { standing_rule: query.standingRule } : {}),
					...(query.struck !== undefined ? { struck: query.struck } : {}),
					...(query.limit !== undefined ? { limit: query.limit } : {}),
				});
				return { entries: res.entries.map(toScratchpadEntry), more: res.more };
			} catch (error) {
				scratchpadError(error);
			}
		},
		async getScratchpad(space, ids) {
			if (ids.length === 0) return [];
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
