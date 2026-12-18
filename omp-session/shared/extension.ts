/**
 * The omp extension every tower controller and every flight is started with, told apart by `AIRPORT_ROLE`. Both get the
 * `ticket` tool, which tracks the work (a flight's `file`, `done` and `release` also tell the controller), the `flight` tool (the controller's starts and steers
 * flights; a flight's has only `status` and `send`, which messages another pilot or the controller), in server mode the `board` tool (message board topics and posts), an omp session name the airport sets (`SESSION_TITLES`, never over a
 * name the person gave) and, when a `reports` file turns reporting on (and no `no-reports` file turns it off), the `report` tool,
 * which has a confined omp session of its own, the reporter (`reporter.ts`), write up a problem with the airport itself, then
 * scrubs that summary and posts it in the airport's repository (`publish.ts`). Both also get a footer notice, checked every minute, when the
 * airport has been installed again since the session loaded it. The controller is also told, at each look of its timer, how many updates
 * from its flights (a pilot's message to it is one) are unread, when any are, and reads them with `flight updates`; it keeps each tool omp and the user's plugins give it except
 * the ones that change things in its own session, lets it send only agents that cannot edit and, by name, `flight-reviewer` and `flight-validator`, and loses the block omp
 * closes every prompt with. A flight's session registers itself, records where its worktree is, and is stopped when it is not in the working copy the airport made for it (in the main checkout, for a repository flight; outside its folder, for a folder flight); its prompt gets nothing from this extension (the airport writes it a template of its own at launch). `omp --tools` cannot switch single tools off: it
 * takes the tools to keep and stops omp at start when one of them is not installed.
 * A flight's interactive session also takes the messages the program posts for it in `deliveries.db` (`deliveries.ts`): it watches its wake file, hands each message to omp as a user message and settles the row.
 * The controller alone also has the `scratchpad` tool, its own append-only log of what it must remember (`scratchpad.ts`): a flight never lists it and a subagent is refused. The controller's prompt also ends with its standing rules, read from that log at each turn (`scratchpad-show.ts`). The controller alone also has a `/scratchpad` command: the user's own view of that log in the interactive session, opened over the screen and closed by a key; it is for the user alone and sends nothing to the model.
 */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createSession } from "./session.ts";
import { registerBoardTool } from "./board-tool.ts";
import { registerTicketTool } from "./ticket-tool.ts";
import { registerReportTool } from "./report-tool.ts";
import { registerLifecycle } from "./lifecycle.ts";
import { registerController } from "../controller/register.ts";
import { registerFlight } from "../flight/register.ts";

export default function airportExtension(pi: ExtensionAPI): void {
	const s = createSession(pi);
	if (!s) return;
	registerLifecycle(s);
	registerTicketTool(s);
	if (s.store.mode === "server") registerBoardTool(s);
	registerReportTool(s);
	if (s.controller) registerController(s);
	else registerFlight(s);
}
