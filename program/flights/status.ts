import { flightOfSession, controllerName, terminalOfSession, sessionName, sessionPrefix } from "../../core/store/tickets/names.ts";
import { OPEN_STATES, type Tickets } from "../../core/store/tickets/types.ts";
import { type Plan, planLine } from "../../core/store/plans.ts";
import { buildText, readBuild } from "../../core/host/build.ts";
import { PlanError } from "../../core/store/plan-store.ts";
import { type Context, hcJson, liveTerminals } from "../../core/host/run.ts";
import { sessionFiles } from "./sessions.ts";
import { type Tower, AirportError, type Condition, type Flight, type StatusJson, reposOf } from "../../core/store/store.ts";
import { type FlightView, type QueueView, statusText } from "../../core/format/text.ts";
import { SESSION_ENDED, STARTING_MS, flightOmp, isMain, othersInWorktree, sessionStateOf } from "./flight-state.ts";
import { shownPlaces } from "./ticket-views.ts";

// How long a flight's agent may sit at rest (any status but working, blocked or error: `idle`, or `done` after a turn), holding a claimed or assigned ticket, before it counts as `idle`.
export const IDLE_MS = 10 * 60_000;

const PROBE_MS = 3_000; // one idle probe: a stalled `hc get` must not push `status` past a look's 20 s

/**
 * Whether a live flight whose agent is at rest has been so for IDLE_MS while it holds a claimed ticket or has an assigned one: the time is hc's own, of the agent status's last change.
 * The cheap facts come first, so a flight that holds nothing costs no `hc get`; an hc that does not answer within PROBE_MS, or answers no time, means no condition.
 */
async function idleLong(ctx: Context, flight: Flight, name: string, claimedHolders: () => Set<string>, tickets: Tickets, now: number): Promise<boolean> {
	if (!claimedHolders().has(name) && tickets.assigned(name).length === 0) return false;
	try {
		const { status_ms } = await hcJson<{ status_ms?: number }>((cmd, options) => ctx.run(cmd, { ...options, timeoutMs: PROBE_MS }), ["get", flight.terminal, "--json"]);
		return typeof status_ms === "number" && Number.isFinite(status_ms) && now - status_ms >= IDLE_MS;
	} catch (error) {
		if (!(error instanceof AirportError)) throw error;
		return false;
	}
}

/** A flight's plan, as the tower shows it: none for a flight with no omp session yet or whose document cannot be read, which must not fail the status of the others. */
function planOf(tickets: Tickets, omp: string | undefined): Plan | undefined {
	if (!omp) return undefined;
	try {
		return tickets.plans.current(omp);
	} catch (error) {
		if (!(error instanceof PlanError)) throw error;
		return undefined;
	}
}

export async function status(ctx: Context, tower: Tower, tickets: Tickets, json: boolean, withText: boolean): Promise<string> {
	// An hc that does not answer keeps no flight from being shown: the sessions are then unknown, and none counts as ended.
	const live = await liveTerminals(ctx.run).catch((error: unknown) => {
		if (!(error instanceof AirportError)) throw error;
		return undefined;
	});
	const now = ctx.now();
	const reading = Boolean(ctx.env.AIRPORT_FLIGHT); // a flight's status only reads: the controller's settles
	const views: Omit<FlightView, "holds" | "given">[] = [];
	const repos = reposOf(tower, tickets.placesFiledBy(controllerName(tower.space)));
	// The holders of claimed tickets, read once and only when a flight sits idle.
	let claimed: Set<string> | undefined;
	const claimedHolders = (): Set<string> => (claimed ??= new Set(tickets.list(repos.map(repo => repo.key), ["claimed"]).flatMap(({ holder }) => (holder ? [holder] : []))));
	for (const flight of tower.flights) {
		const name = sessionName(tower.space, flight.id, flight.terminal);
		const row = tickets.sessionRow(name);
		const base = { flight, activity: live?.get(flight.terminal)?.status ?? null, worktree: row?.worktree || undefined, omp: row?.omp };
		if (!live) {
			views.push({ ...base, session: "unknown" });
			continue;
		}
		const state = sessionStateOf(flight, live, now);
		let condition: Condition | undefined;
		let plan: string | undefined;
		let planHolds: number | undefined;
		if (state === "ended") {
			if (!reading) tickets.releaseAll(name, name, SESSION_ENDED, now);
			condition = "ended";
		} else if (state === "live") {
			// The pilot's session files its plan; the tower only reads it.
			const current = planOf(tickets, row?.omp);
			if (current) plan = planLine(current, now);
			if (row?.worktree && isMain(flight, row.worktree)) condition = "unplaced";
			else if (row?.worktree && (await othersInWorktree(ctx, tickets, tower, flight, row.worktree, live)).length > 0) condition = "shared";
			else if (!row && now - flight.launched >= STARTING_MS) condition = "unregistered";
			else if (base.activity === "blocked" || base.activity === "error") condition = base.activity;
			else if (current?.state === "held") condition = "held";
			else if (base.activity !== null && base.activity !== "working" && (await idleLong(ctx, flight, name, claimedHolders, tickets, now))) condition = "idle";
			// Each hold of a plan is a condition of its own to the controller's marks: a hold that comes back after a continue has a higher count.
			if (condition === "held" && current) planHolds = current.holds;
		}
		views.push({ ...base, session: state, condition, plan, planHolds });
	}
	// A session no flight of this store names (its workspace was closed) is settled by its holder's terminal, whichever tower's status runs.
	if (live && !reading) {
		for (const { id, holder } of tickets.list(repos.map(repo => repo.key), ["claimed"])) {
			const terminal = holder ? terminalOfSession(holder) : undefined;
			if (holder && terminal !== undefined && live.get(terminal)?.state !== "live") tickets.release(id, holder, holder, SESSION_ENDED, now);
		}
	}
	const listed: StatusJson = {
		space: tower.space,
		label: tower.label,
		repos,
		flights: views.map(({ flight, session, activity, worktree, omp, condition, planHolds }) => ({ id: flight.id, title: flight.title, repo: flight.repo.key, terminal: flight.terminal, session, activity, worktree, omp, condition, planHolds })),
	};
	if (json && !withText) return JSON.stringify(listed);
	const held = tickets.list(repos.map(repo => repo.key), OPEN_STATES);
	const omps = views.map(view => flightOmp(tickets, tower.space, view.flight.id, view.omp));
	const files = sessionFiles(ctx, omps.filter((omp): omp is string => !!omp));
	const flights = views.map((view, at): FlightView => {
		const prefix = sessionPrefix(tower.space, view.flight.id);
		const omp = omps[at];
		return {
			...view,
			sessionFile: omp ? files.get(omp) : undefined,
			holds: held.flatMap(({ id, state, holder }) => (holder?.startsWith(prefix) && (state === "claimed" || state === "done") ? [{ id, state }] : [])),
			given: tickets.assigned(sessionName(tower.space, view.flight.id, view.flight.terminal)),
		};
	});
	const queues = shownPlaces(tower, repos, held).map(({ key, label }): QueueView => {
		const mine = held.filter(ticket => ticket.repo === key);
		return {
			label,
			ready: mine.filter(ticket => ticket.state === "ready").map(ticket => ticket.id),
			fresh: mine.filter(ticket => ticket.state === "new").map(ticket => ticket.id),
			done: mine.filter(ticket => ticket.state === "done").map(({ id, holder }) => ({ id, flight: flightOfSession(holder!) })),
		};
	});
	const text = statusText({ label: tower.label, version: buildText(readBuild(ctx.install)), flights, queues, unreadable: !live });
	return json ? JSON.stringify({ ...listed, text } satisfies StatusJson) : text;
}
