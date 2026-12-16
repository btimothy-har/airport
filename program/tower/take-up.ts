import * as fs from "node:fs";
import * as path from "node:path";
import { inboxFile, openInbox } from "../../core/store/inbox/store.ts";
import { openScratchpad, SCRATCHPAD_FILE } from "../../core/store/scratchpad.ts";
import { openTickets } from "../../core/store/tickets/open.ts";
import { TICKET_FILE } from "../../core/store/tickets/schema.ts";
import { type Context, type Live, hcJson, liveTerminals } from "../../core/host/run.ts";
import { AirportError, type Paths, type Tower, stores } from "../../core/store/store.ts";
import type { AppSpace } from "./types.ts";

/**
 * Before a new tower's first launch (a tick with a proof, `choose`, `open tower`): the tower takes up the conversation of an earlier tower
 * of its folder whose workspace Herdr no longer lists, whose controller terminal does not hold an omp (a terminal live with an agent status
 * does: `--continue` would start a fresh session; a shell does not) and that holds a session file or a scratchpad entry. It tries the tower
 * `earlier` names first, then the tower made for a workspace of its own folder (`spaceFolder`), then the newest by its controller's `since`.
 * What the tower holds moves, so it is taken up once and a chain of ids works. The one write under another workspace's id. The sessions
 * move last, and a marker in the new tower's folder names the tower taken until the tower is launched (`openController` removes it), so a
 * run that fails leaves the tower holding something or the new one launched without a store, and the next run that makes this tower (a tick
 * does, for a workspace with the marker) finishes with that tower and takes no other.
 */
export async function takeUpEarlier(ctx: Context, p: Paths, base: Tower, listed: ReadonlySet<string>, earlier?: string): Promise<void> {
	const holds = (dir: string): boolean => fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
	const marker = path.join(p.dir, "taken-from");
	const begun = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim() : undefined;
	if (holds(p.ompSessions)) return;
	const rank = (tower: Tower): number => (tower.spaceFolder === base.spaceFolder ? 1 : 0);
	const named = (id: string): number => (id === earlier ? 1 : 0);
	const candidates = stores(ctx.home)
		.flatMap(({ paths: from, tower }) => {
			const id = path.basename(from.dir);
			return tower && (begun ? id === begun : tower.folder === base.folder) && !listed.has(id) ? [{ id, from, tower }] : [];
		})
		.sort((a, b) => named(b.id) - named(a.id) || rank(b.tower) - rank(a.tower) || (b.tower.controller?.since ?? 0) - (a.tower.controller?.since ?? 0));
	const padFile = path.join(ctx.home, SCRATCHPAD_FILE);
	const ticketFile = path.join(ctx.home, TICKET_FILE);
	const threadsFile = inboxFile(ctx.home);
	const pad = candidates.length > 0 && fs.existsSync(padFile) ? openScratchpad(padFile) : undefined;
	try {
		let live: Live | undefined;
		for (const { id, from, tower } of candidates) {
			const conversation = holds(from.ompSessions);
			if (!conversation && !(pad && pad.all(id).length > 0)) continue;
			if (tower.controller) {
				live ??= await liveTerminals(ctx.run);
				// A shell the core started again in the controller's terminal holds no session; an omp does, and shows a status.
				const held = live.get(tower.controller.terminal);
				if (held?.state === "live" && held.status !== null) continue;
			}
			fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
			fs.writeFileSync(marker, id);
			if (fs.existsSync(ticketFile)) {
				const tickets = openTickets(ticketFile);
				try {
					tickets.moveController(id, base.space);
				} finally {
					tickets.dispose();
				}
			}
			// Before the scratchpad: the next try finds the candidate by its scratchpad entries, so a refused move must leave them.
			if (fs.existsSync(threadsFile)) {
				const inbox = openInbox(threadsFile);
				try {
					inbox.moveSpace(id, base.space);
				} finally {
					inbox.dispose();
				}
			}
			pad?.move(id, base.space);
			// The tower's opt-in and opt-out of reports follow its conversation.
			for (const name of ["reports", "no-reports"]) if (fs.existsSync(path.join(from.dir, name))) fs.copyFileSync(path.join(from.dir, name), path.join(p.dir, name));
			if (conversation) fs.renameSync(from.ompSessions, p.ompSessions);
			return;
		}
	} finally {
		pad?.dispose();
	}
}

/**
 * The earlier tower a workspace with no store proves to have had: the store of an unlisted workspace whose recorded controller terminal is
 * one of this workspace's, created no later than the controller was recorded (a core that lost its state numbers terminals again from 1).
 * Herdr keeps a terminal's address when a workspace's id changes; one Herdr made on its own holds none. Of several, the latest controller's.
 */
export async function earlierTowerOf(ctx: Context, space: AppSpace, known: ReadonlyMap<string, { tower?: Tower }>, listed: ReadonlySet<string>): Promise<string | undefined> {
	const held = new Set(space.tabs.flatMap(tab => tab.terminals.map(entry => entry.terminal)));
	const candidates = [...known]
		.flatMap(([id, entry]) => (entry.tower?.controller && !listed.has(id) && held.has(entry.tower.controller.terminal) ? [{ id, controller: entry.tower.controller }] : []))
		.sort((a, b) => b.controller.since - a.controller.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	for (const { id, controller } of candidates) {
		try {
			const info = await hcJson<{ created_ms?: unknown }>(ctx.run, ["get", controller.terminal, "--json"]);
			if (typeof info.created_ms === "number" && info.created_ms <= controller.since) return id;
		} catch (error) {
			if (!(error instanceof AirportError)) throw error;
		}
	}
	return undefined;
}
