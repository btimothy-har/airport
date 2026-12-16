import * as fs from "node:fs";
import * as path from "node:path";
import { expect } from "bun:test";
import { Database } from "bun:sqlite";
import { sessionName } from "../core/store/tickets/names.ts";
import type { Tickets } from "../core/store/tickets/types.ts";
import { GONE_CONFIRM_MS } from "../program/tower/earlier-flights.ts";
import { tick } from "../program/tower/tick.ts";
import { runOp } from "../program/flights/ops.ts";
import { type Flight, load, paths } from "../core/store/store.ts";
import { addFlight, type Fixture, giveTowers, register, staffed, controllerOf, ticketsOf } from "./world.ts";

export interface Stage {
	f: Fixture;
	a: Flight;
	/** Flight `a`'s terminal and the earlier tower's controller terminal. */
	ta: string;
	ctl: string;
	/** The session name `sp1/a@<ta>`. */
	session: string;
	/** The fixture's time when the tower is stranded. */
	t0: number;
}
export interface Strand {
	/** Whether `sp9`, a new workspace on the repository, is listed (default true). */
	successor?: boolean;
	/** The state of the earlier tower's controller terminal (default finished). */
	controller?: "finished" | "live";
	/** Whether the earlier tower's workspace stays listed (default false). */
	listed?: boolean;
	/** Runs after the tickets are made and before the workspace goes. */
	prepare?: (s: Stage) => void;
}
export const key = (f: Fixture): string => path.join(f.repo, ".git");
export const withTickets = <T>(f: Fixture, body: (t: Tickets) => T): T => {
	const t = ticketsOf(f);
	try {
		return body(t);
	} finally {
		t.dispose();
	}
};
/** A ticket in the queue, then claimed by `session`; returns its number. */
export const claim = (f: Fixture, session: string, title = "extra"): number =>
	withTickets(f, t => {
		const id = t.file({ repo: key(f), repoLabel: "alpha", title, body: "details", by: "controller:sp1" }, f.clock.now).id;
		t.ready(key(f), [id], "controller:sp1", f.clock.now);
		t.claim(id, session, f.clock.now);
		return id;
	});
/** The tickets: #1 claimed by the flight's session with branch `wt/x`, #2 reported done by it, #3 claimed by an earlier session of the flight; the session row has a worktree. */
export const seed = (f: Fixture, added: Flight): string => {
	const session = register(f, added, f.linked);
	claim(f, session, "one");
	const done = claim(f, session, "two");
	claim(f, sessionName("sp1", "a", "TOLD"), "three");
	withTickets(f, t => {
		t.note(1, session, "progress", f.clock.now, "wt/x");
		t.done([done], session, "finished", {}, f.clock.now);
	});
	return session;
};
/** Makes a flight's terminal prove to be that flight of tower `space`: its `flight` label and the launch's argv. */
export const proves = (f: Fixture, added: Flight, space = "sp1"): void => {
	const terminal = f.world.terminal(added.terminal);
	terminal.labels = { flight: added.id };
	terminal.argv = [f.ctx.shell, "-lic", "exec omp", "flight", added.charter, added.id, path.join(f.install, "omp-session", "flight", "flight.yml"), f.state, space, path.join(f.install, "omp-session", "shared", "extension.ts"), added.repo.key, added.repo.label, added.repo.main];
};
/** Herdr starting again: the workspace goes, and its terminals end unless `terminals` is false. */
const end = (f: Fixture, id: string, terminals = true): void => {
	const space = f.world.spaces.find(candidate => candidate.id === id)!;
	if (terminals) for (const tab of space.tabs) for (const terminal of tab.terminals) f.world.setState(terminal, "finished");
	f.world.spaces = f.world.spaces.filter(candidate => candidate !== space);
};
/** The stranded tower: its flight, its tickets and its controller. */
export const strand = async (o: Strand = {}): Promise<Stage> => {
	const f = await staffed();
	const a = addFlight(f, "a");
	proves(f, a);
	const session = seed(f, a);
	const s: Stage = { f, a, ta: a.terminal, ctl: controllerOf(f, "sp1").terminal, session, t0: 0 };
	o.prepare?.(s);
	if (!o.listed) end(f, "sp1", false);
	if ((o.controller ?? "finished") === "finished") f.world.setState(s.ctl, "finished");
	if (o.successor !== false) {
		f.world.space("sp9", f.repo);
		// A tick makes no tower for a plain workspace: the successor is one that was asked for.
		await giveTowers(f.ctx);
	}
	s.t0 = f.clock.now;
	return s;
};
/** A tick `ms` after the stage's `t0`. */
export const run = (s: Stage, ms: number) => {
	s.f.clock.now = s.t0 + ms;
	return tick(s.f.ctx, false);
};
/** `run` after the workspaces just made are given their towers, as a person's request does: a tick makes none of its own. */
export const runAfterGiving = async (s: Stage, ms: number) => {
	s.f.clock.now = s.t0 + ms;
	await giveTowers(s.f.ctx);
	return tick(s.f.ctx, false);
};
export const markerPath = (f: Fixture, id = "sp1"): string => path.join(paths(f.state, id).dir, "gone-since");
export const marker = (f: Fixture): string | undefined => (fs.existsSync(markerPath(f)) ? fs.readFileSync(markerPath(f), "utf8").trim() : undefined);
export const flightIds = (f: Fixture): string[] => load(paths(f.state, "sp1"))!.flights.map(each => each.id);
export const ticket = (f: Fixture, id: number) => withTickets(f, t => t.get(id));
/** Every ticket with its log and notes, and the session rows of tower `sp1`. */
const dump = (f: Fixture) =>
	withTickets(f, t => ({
		tickets: t.list([key(f)], ["new", "ready", "claimed", "done", "closed"]).map(row => t.get(row.id)),
		sessions: t.sessionRows("sp1/"),
	}));
/** The earlier tower's store file, its tickets and its session rows. */
export const observe = (f: Fixture) => ({ store: fs.readFileSync(paths(f.state, "sp1").store, "utf8"), ...dump(f) });
/** Every file under `dir` by relative path with its bytes, and every folder, leaving out what `skip` names. */
export const tree = (dir: string, skip: (rel: string) => boolean = () => false): Record<string, string> => {
	const found: Record<string, string> = {};
	const walk = (folder: string): void => {
		for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
			const full = path.join(folder, entry.name);
			const rel = path.relative(dir, full);
			if (skip(rel)) continue;
			if (entry.isDirectory()) {
				found[`${rel}/`] = "";
				walk(full);
			} else {
				found[rel] = fs.readFileSync(full).toString("base64");
			}
		}
	};
	walk(dir);
	return found;
};
export const notDb = (rel: string): boolean => rel.startsWith("airport.db");
/** What the controller of `space` hears of the log. */
export const heard = (f: Fixture, space = "sp9") => withTickets(f, t => t.news(space, [key(f)]).entries);
export const released = (f: Fixture, id: number) => ticket(f, id).log.filter(entry => entry.kind === "released");
export const cursors = (f: Fixture): { space: string; watch: number | null; logCursor: number | null; messageCursor: number | null }[] => {
	const db = new Database(path.join(f.state, "airport.db"), { readonly: true });
	try {
		return db.query("SELECT space, watch, logCursor, messageCursor FROM controllers ORDER BY space").all() as never;
	} finally {
		db.close();
	}
};
export const newestLog = (f: Fixture): number => {
	const db = new Database(path.join(f.state, "airport.db"), { readonly: true });
	try {
		const row = db.query<{ id: number }, []>("SELECT max(id) AS id FROM log").get();
		return row!.id;
	} finally {
		db.close();
	}
};
export const KILL = (ta: string): string[] => ["hc", "kill", "--json", ta];
export const WAIT = (ta: string): string[] => ["hc", "wait", ta, "--timeout", "5", "--json"];
export const RM = (ta: string): string[] => ["hc", "rm", "--json", ta];
export const GONE_TEXT = "its tower's workspace is gone: flight a was closed; its working copy stays at /k/wt; branch wt/x";
/** Runs `herdr-app ls` of every other tick scripted to fail: with two per tick, the second (the closing's). */
export const failSecondLs = (f: Fixture): void => {
	let n = 0;
	f.world.before = cmd => {
		if (cmd[0] !== "herdr-app" || cmd[1] !== "ls") return;
		if (++n % 2 === 0) f.world.fail.set("ls", "scripted");
		else f.world.fail.delete("ls");
	};
};
/** The status of `sp9`'s controller, as `runOp` runs it from its terminal. */
export const statusOfSp9 = (f: Fixture): Promise<string> => runOp("status", {}, { ...f.ctx, run: f.world.run, env: { ...f.ctx.env, HC_TERMINAL_ID: controllerOf(f, "sp9").terminal } });
/** A valid marker that is old enough. */
export const confirmed = (s: Stage): void => fs.writeFileSync(markerPath(s.f), String(s.t0 - GONE_CONFIRM_MS));
/** What a tick must leave alone when its closing has nothing to end and the marker was old enough: no kill, the store, the tickets and the sessions as before, no marker. */
export const leftAlone = async (s: Stage): Promise<void> => {
	const before = observe(s.f);
	expect((await run(s, 0)).errors).toEqual([]);
	expect(s.f.world.ran("hc", "kill")).toEqual([]);
	expect(observe(s.f)).toEqual(before);
	expect(marker(s.f)).toBeUndefined();
};
/** Ticks at `t0` and `t0 + GONE_CONFIRM_MS` that end nothing; `errors` says what each one reports. */
export const endsNothing = async (s: Stage, errors: (reported: string[]) => void = reported => expect(reported).toEqual([])): Promise<void> => {
	const before = observe(s.f);
	for (const ms of [0, GONE_CONFIRM_MS]) errors((await run(s, ms)).errors);
	expect(s.f.world.ran("hc", "kill")).toEqual([]);
	expect(observe(s.f)).toEqual(before);
};
