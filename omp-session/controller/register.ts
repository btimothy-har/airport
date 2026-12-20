/**
 * What only a controller's session has: its tools, the prompt it is given and the agents it may send, wired in the order omp is told of them.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { EventStream, InboxUnreadEventData } from "../../client/index.ts";
import { CONTROLLER_TEMPLATE } from "../../core/host/templates.ts";
import { MAX_STANDING } from "../../core/store/scratchpad.ts";
import { AirportError } from "../../core/store/store.ts";
import { standingRulesBlock } from "./scratchpad-show.ts";
import { newRunId, type AirportSession } from "../shared/session.ts";
import { endsTurn, trackDialogActivity, turnEndActivity } from "../shared/turns.ts";
import { registerLook } from "./look.ts";
import { registerFlightTool } from "./flight-tool.ts";
import { registerFlightplanTool } from "./flightplan-tool.ts";
import { registerScratchpadTool } from "./scratchpad-tool.ts";
import { registerScratchpadCommand } from "./scratchpad-command.ts";

/** omp's closing block tells an agent to go on until the task is complete and to verify by running it; a controller ends its turn once its flights are started. */
const OMP_CRITICAL = /\n*<critical>\n- Each response MUST advance the task[\s\S]*?<\/critical>/;
/** How the description of omp's `task` tool marks an agent whose tools only read. */
const READ_ONLY_AGENT = /`([\w-]+)`(?: \(configured models: [^)\n]*\))? \(read-only, no edits\)/g;
/** An agent the description of omp's `task` tool lists, read-only or not. */
const LISTED_AGENT = /^- `([\w-]+)`/gm;
/** Agents a controller may send though omp does not mark them read-only: they have a shell but no edit tool, and read and check a change without making one. */
const CHECKING_AGENTS = ["flight-reviewer", "flight-validator"];

/** The lines of this file that name the `report` tool, trimmed: what a prompt loses while reporting is off. */
function reportLines(file: string): Set<string> {
	const lines = fs.readFileSync(file, "utf8").split("\n");
	return new Set(lines.filter(line => line.includes("`report`")).map(line => line.trim()));
}

function withoutLines(text: string, lines: Set<string>): string {
	return text
		.split("\n")
		.filter(line => !lines.has(line.trim()))
		.join("\n");
}

export function registerController(s: AirportSession): void {
	const { pi, space, self, terminal, store } = s;
	const ctrlTerminal = terminal || self;
	let registered = false;
	let ended = false;
	let runEnded = false;
	let stoppedByConflict = false;
	let identified: string | undefined;
	let tuiOpen = false;
	let lastCtx: ExtensionContext | undefined;
	let stream: EventStream | undefined;
	let streamHealthy = false;
	let generation = 0;
	const tryRecord = async (ctx: { sessionManager: { getSessionId(): string } }): Promise<void> => {
		try {
			if (!registered) {
				await store.registerSession(space, { key: self, terminal: ctrlTerminal, runId: s.runId });
				registered = true;
			}
			const id = ctx.sessionManager.getSessionId();
			if (identified !== id) {
				await store.identifySession(space, self, ctrlTerminal, id);
				identified = id;
			}
		} catch {
			// Ignore transient/not-found errors during initial launch so the session still starts.
		}
	};
	const connectStream = (lastEventId?: string): void => {
		const gen = ++generation;
		streamHealthy = false;
		stream?.close();
		stream = undefined;
		void store
			.subscribeTowerEvents(space, ["inbox_unread_updated"], {
				lastEventId,
				runId: s.runId,
				onEvent: event => {
					if (gen !== generation) return;
					if (event.type === "inbox_unread_updated") {
						const data = event.data as InboxUnreadEventData;
						if (data.tower_id === space) {
							look.onUnreadCounts(lastCtx, {
								total: data.total,
								updates: data.updates,
								messages: data.messages,
								conditions: data.conditions,
							});
						}
					}
				},
				onResync: () => {
					if (gen !== generation) return;
					look.refresh(lastCtx);
				},
				onError: error => {
					if (gen !== generation) return;
					streamHealthy = false;
					if (error instanceof AirportError && error.kind === "conflict") {
						stoppedByConflict = true;
						if (error.message === "session run has ended") runEnded = true;
					}
				},
			})
			.then(
				opened => {
					if (gen !== generation) {
						opened.close();
						return;
					}
					stream = opened;
					streamHealthy = true;
					void opened.closed.then(() => {
						if (gen === generation) streamHealthy = false;
					});
				},
				() => {
					if (gen === generation) streamHealthy = false;
				},
			);
	};
	s.repairMailbox = () => {
		if (!tuiOpen || stoppedByConflict || streamHealthy) return;
		connectStream(stream?.lastEventId);
	};
	const look = registerLook(s);
	registerFlightTool(s, look);
	registerFlightplanTool(s);
	registerScratchpadTool(s);
	const report = async (activity: "working" | "idle" | "blocked" | "error"): Promise<void> => {
		if (!registered || ended) return;
		await store.reportActivity(space, self, activity, s.runId).catch(() => {
			// Best-effort activity reporting must never block or fail a turn.
		});
	};
	const dialogs = trackDialogActivity(pi, report);
	pi.on("before_agent_start", async (event, ctx) => {
		if (ctx.agent.kind !== "main") return undefined;
		if (runEnded) {
			s.runId = newRunId();
			registered = false;
			identified = undefined;
			runEnded = false;
			stoppedByConflict = false;
			await tryRecord(ctx);
			if (tuiOpen) connectStream();
		} else if (!registered) {
			await tryRecord(ctx);
		}
		await report("working");
		const silent = (await store.reportsOff(space)) ? reportLines(path.join(import.meta.dir, "..", "..", CONTROLLER_TEMPLATE)) : undefined;
		const mapped = event.systemPrompt.map(part => (silent ? withoutLines(part.replace(OMP_CRITICAL, ""), silent) : part.replace(OMP_CRITICAL, "")));
		const read = await store.findScratchpad(space, { limit: MAX_STANDING }).then(
			found => () => found.entries.toReversed(),
			(error: unknown) => () => {
				throw error;
			},
		);
		return { systemPrompt: [...mapped, standingRulesBlock(read)] };
	});
	pi.on("agent_end", async (event, ctx) => {
		if (ctx.agent.kind !== "main" || !endsTurn(event)) return;
		dialogs.clear();
		await report(turnEndActivity(event));
	});
	registerScratchpadCommand(s);
	// An agent that can edit would change the checkout the controller sits in, with no worktree, branch or place among the flights;
	// the rule holds at every depth, so a controller's subagents send only these agents too.
	pi.on("before_subagent_spawn", event => {
		const described = pi.getAllTools().find(tool => tool.name === "task")?.description ?? "";
		const readOnly = Array.from(described.matchAll(READ_ONLY_AGENT), match => match[1]);
		const listed = Array.from(described.matchAll(LISTED_AGENT), match => match[1]);
		const sendable = [...readOnly, ...CHECKING_AGENTS.filter(agent => listed.includes(agent) && !readOnly.includes(agent))];
		if (sendable.includes(event.agent)) return undefined;
		return { block: true, reason: `A controller sends only agents that change nothing (${sendable.join(", ") || "none are installed"}). Work that changes anything goes to a flight.` };
	});
	pi.on("session_switch", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		lastCtx = ctx;
		dialogs.clear();
		await tryRecord(ctx);
		look.refresh(ctx, true);
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		dialogs.clear();
		look.stop(ctx);
		tuiOpen = false;
		lastCtx = undefined;
		generation++;
		stream?.close();
		stream = undefined;
		ended = true;
		if (registered) {
			await store.goodbyeSession(space, self, s.runId).catch(() => {
				// Best-effort goodbye during shutdown; server disconnect grace covers unreachable servers.
			});
		}
	});
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		lastCtx = ctx;
		if (ended) {
			s.runId = newRunId();
			registered = false;
			identified = undefined;
			ended = false;
		}
		try {
			await store.claimFolder(space);
		} catch (error) {
			if (error instanceof AirportError && error.kind === "folder_claimed") {
				ctx.ui.setStatus("airport-folder-claim", error.message);
			}
			// Ignore transient/not-found errors during initial launch so the session still starts.
		}
		await tryRecord(ctx);
		if (ctx.mode !== "tui") return;
		tuiOpen = true;
		connectStream();
	});
}
