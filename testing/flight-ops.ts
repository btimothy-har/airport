import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { sessionName } from "../core/store/tickets/names.ts";
import { type Tickets } from "../core/store/tickets/types.ts";
import { type Act, type Who } from "../core/store/plans.ts";
import { DELIVERY_FILE, DELIVERY_MS, wakeFolder } from "../core/store/deliveries.ts";
import { type Args } from "../program/flights/ops.ts";
import { DELIVERY_POLL_MS } from "../program/flights/messages.ts";
import { AirportError, type Flight, type WorkingCopy, load, paths, update } from "../core/store/store.ts";
import { type Fixture, type Session, addFlight, asController, deliveriesOf, deliveryRows, fixture, git, register, sessionOf, ticketsOf, wakeFiles } from "./world.ts";
import { giveTowers, runOp, staffed } from "./program-world.ts";

export const LOST = "hc ls failed: scripted internal";
export const ELSEWHERE = "/elsewhere/.git";
export const ENDED = "flight a's session has ended: start it again, on the user's yes";
export const STARTING = "flight a is still starting: try again shortly";
const TRY = "try again shortly, or bring it to the user";
export const NOT_ARMED = `flight a's session has not armed its mailbox: it runs an earlier airport build or has only just started; restart it with /restart or ${TRY}`;
export const NOT_TAKEN = `flight a did not take the message within 5 s: it was withdrawn and will not arrive; ${TRY}`;
export const COULD_NOT = `flight a's session could not take the message: not delivered; ${TRY}`;
export const UNCONFIRMED = "flight a took the message but did not confirm it: it may have arrived; check its status before you send it again";
export const STOPPED = "the send was stopped: nothing was delivered";
export const OMP = "0198a1b2c3d4";

/** What a launch line runs first for an effort that picks a role: the role when omp's settings name it, else the thinking level. */
const effortPick = (role: string, thinking: string): string =>
	`case "$(omp config get modelRoles --json 2> /dev/null)" in *'"${role}":'*) effort_flag=--model=@${role} ;; *) effort_flag=--thinking=${thinking} ;; esac; `;
const EFFORT_PICKS: Record<string, string> = { lo: effortPick("smol", "low"), hi: effortPick("slow", "high") };

export const flightLine = (continued = false, effort?: string): string =>
	`${(effort && EFFORT_PICKS[effort]) ?? ""}AIRPORT_ROLE=flight AIRPORT_PID=$$ AIRPORT_HOME="$4" AIRPORT_SPACE="$5" AIRPORT_FLIGHT="$2" AIRPORT_REPO="$7" AIRPORT_REPO_LABEL="$8" AIRPORT_MAIN="$9" AIRPORT_FLIGHT_TITLE="\${11}" exec omp${continued ? " --continue" : ""}${effort && EFFORT_PICKS[effort] ? ' "$effort_flag"' : ""} --config "$3" --system-prompt-template "\${10}" --extension "$6" --extension "\${6%/*/*}/flight/index.ts" --plugin-dir "\${6%/*/*/*}/prompts" "$1"`;

/** The name the launch gives a flight's terminal: its id, then its title as lower-case words joined by -, cut to 32 characters. */
const terminalName = (a: Flight): string => `${a.id}-${a.title.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "")}`.slice(0, 32).replace(/-+$/u, "");

/** The file a launch writes a flight's filled system prompt to, in its tower's folder. */
export const roleFile = (f: Fixture, a: Flight, space = "sp1"): string => paths(f.state, space).flightRole(a.id);

/** The `hc run` of a launch, word for word. */
export const runCall = (f: Fixture, a: Flight, o: { parent?: string; cwd: string; charter: string; continued?: boolean; name?: string; space?: string; effort?: string }): string[] => [
	"hc", "run", "--bg", "--json", "--outlive-parent", "--no-notify", ...(o.parent ? ["--parent", o.parent] : []),
	"--name", o.name ?? terminalName(a), "--cwd", o.cwd, "--label", `flight=${a.id}`,
	"--", f.ctx.shell, "-lic", flightLine(o.continued, o.effort), "flight", o.charter, a.id,
	path.join(f.install, "omp-session", "flight", "flight.yml"), f.state, o.space ?? "sp1", path.join(f.install, "omp-session", "shared", "extension.ts"), a.repo.key, a.repo.label, a.repo.main,
	roleFile(f, a, o.space), a.title,
];

type Body = (f: Fixture, t: Tickets) => Promise<void>;

/** A tower run from its controller, with the ticket file open for the test. `plain` puts it in a folder outside any repository, `home` in the home folder. */
export const tower = async (body: Body, { plain = false, home = false } = {}): Promise<void> => {
	let f: Fixture;
	if (plain || home) {
		f = fixture();
		f.world.space("sp1", home ? f.userHome : f.plain);
		await giveTowers(f.ctx, false);
	} else {
		f = await staffed();
	}
	asController(f);
	f.world.calls.length = 0;
	const t = ticketsOf(f);
	try {
		await body(f, t);
	} finally {
		t.dispose();
	}
};

/** A tower in workspace `Sp2` (a capital letter), labelled `mine` though its repository's label is `alpha`, run with a context shell that is neither zsh nor the one `SHELL` names. */
export const inSp2 = async (body: Body): Promise<void> => {
	const f = fixture();
	const space = f.world.space("Sp2", f.repo);
	f.world.shown = { space: "Sp2", tab: space.tabs[0].id };
	await giveTowers(f.ctx, false);
	update(paths(f.state, "Sp2"), c => ({ ...c!, label: "mine" }));
	asController(f, "Sp2");
	f.ctx.shell = "/opt/fish/bin/fish";
	f.ctx.env = { ...f.ctx.env, SHELL: "/bin/bash" };
	f.world.calls.length = 0;
	const t = ticketsOf(f);
	try {
		await body(f, t);
	} finally {
		t.dispose();
	}
};

export const key = (f: Fixture): string => path.join(f.repo, ".git");
export const storeText = (f: Fixture): string => fs.readFileSync(paths(f.state, "sp1").store, "utf8");
export const flightsOf = (f: Fixture, space = "sp1"): Flight[] => load(paths(f.state, space))!.flights;
/** Where flight `index` of the tower works: the working copy the airport made for it. */
export const copyPath = (f: Fixture, index = 0, space = "sp1"): string => flightsOf(f, space)[index].copy.path;
/** The copy `new` records: under the place's folder, with the same timestamped name as its branch, cut from main. */
export const expectCopy = (f: Fixture, copy: WorkingCopy, folder = "alpha"): void => {
	const stamp = path.basename(copy.path);
	expect(stamp).toMatch(/^\d{8}-\d{6}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	expect(copy).toEqual({ path: path.join(f.userHome, ".airport", "wt", folder, stamp), branch: `wt/${stamp}`, base: "refs/heads/main" });
};
/** The working copies the airport holds for the fixture's repository. */
const copiesIn = (f: Fixture): string[] => {
	const folder = path.join(f.userHome, ".airport", "wt", "alpha");
	return fs.existsSync(folder) ? fs.readdirSync(folder).filter(name => name !== ".place") : [];
};
/** Where the launch lock and the last launch's time live: one folder for the user, shared by every state folder. */
export const launchFolder = (f: Fixture): string => path.join(f.userHome, ".local", "state");
/** Replaces the stored flights, as another command would. */
export const storeFlights = (f: Fixture, edit: (flights: Flight[]) => Flight[]): void => {
	update(paths(f.state, "sp1"), c => ({ ...c!, flights: edit(c!.flights) }));
};
export const repoAt = (dir: string, commit = true): string => {
	fs.mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	if (commit) git(dir, "commit", "-q", "--allow-empty", "-m", "init");
	return dir;
};

/** A linked worktree of the fixture's repository at the main checkout's path in capital letters: another folder, as file names are case-sensitive in the image. */
export const capitalTwin = (f: Fixture): string => {
	const twin = path.join(path.dirname(f.repo), path.basename(f.repo).toUpperCase());
	git(f.repo, "worktree", "add", "-q", "-b", "twin", twin);
	return twin;
};

export const file = (f: Fixture, t: Tickets, title = "A ticket", repo = key(f)): number =>
	t.file({ repo, repoLabel: "alpha", title, body: "details", by: "controller:sp1" }, f.clock.now).id;
export const queued = (f: Fixture, t: Tickets): number => {
	const id = file(f, t);
	t.ready(key(f), [id], "controller:sp1", f.clock.now);
	return id;
};
/** A ticket the tower's controller filed under the place `place`, which may be a folder place. */
export const filedIn = (f: Fixture, t: Tickets, place: { key: string; label: string }, title = "A ticket"): number =>
	t.file({ repo: place.key, repoLabel: place.label, title, body: "details", by: "controller:sp1" }, f.clock.now).id;
export const folderOf = (f: Fixture): { key: string; label: string } => ({ key: `folder:${f.plain}`, label: "plain" });
/** A folder place, as `repoFor` makes one: the folder's real path, labelled by its name. */
/** A ticket claimed by `session`. */
export const held = (f: Fixture, t: Tickets, session: string): number => {
	const id = queued(f, t);
	t.claim(id, session, f.clock.now);
	return id;
};
export const sessionNameOf = (added: Flight, space = "sp1"): string => sessionName(space, added.id, added.terminal);
/** A flight whose terminal has finished. */
export const endedFlight = (f: Fixture, id = "a"): Flight => {
	const added = addFlight(f, id);
	f.world.setState(added.terminal, "finished");
	return added;
};

/** A live terminal that shows an agent, at an address of the test's choosing. */
export const terminalAt = (f: Fixture, address: string, status: string | null = "working"): string => {
	const made = f.world.shell(f.repo);
	f.world.terminals.set(address, f.world.terminal(made));
	f.world.terminals.delete(made);
	f.world.setState(address, "live", status);
	return address;
};
/** Registers the flight's session with a session row whose worktree is an empty string, which names none. */
export const registerEmpty = (f: Fixture, added: Flight): void => {
	const session = register(f, added);
	const t = ticketsOf(f);
	try {
		t.place(session, added.terminal, "");
	} finally {
		t.dispose();
	}
};
/** Files a plan for the omp session `omp` in the store; with `hold`, its one step fails two checks, so the plan is held. */
export const seedPlan = (t: Tickets, omp: string, at: number, { objective = "Nightly export", hold = false } = {}): void => {
	const fail = (n: number): Act => ({ do: "verdict", id: "design", n, verdict: "fail", explanation: "no", findings: [], corrections: [], checker: "c" });
	const end: Act = { do: "end", id: "design", result: "done", commits: [] };
	const acts: [Act, Who][] = hold ? [[{ do: "start", id: "design" }, "pilot"], [end, "pilot"], [fail(1), "checker"], [end, "pilot"], [fail(2), "checker"]] : [];
	const filed = t.plans.file(omp, { objectives: [objective], tickets: [210], steps: [{ id: "design", kind: "design", goal: "Design it", criteria: ["it is designed"] }, { id: "build", kind: "build", goal: "Build it", criteria: ["it builds"] }, { id: "review", kind: "review", goal: "Review it", criteria: [] }], base: "main" }, at);
	for (const result of [filed, ...acts.map(([act, by]) => t.plans.act(omp, act, by, at))]) if ("why" in result) throw new Error(result.why);
};

/** Runs the program as flight `self`'s session does: `AIRPORT_FLIGHT` and `AIRPORT_SPACE` set, in the flight's own terminal, which has no workspace label. */
export const asFlight = (f: Fixture, self: Flight): void => {
	f.ctx.env = { ...f.ctx.env, AIRPORT_ROLE: "flight", AIRPORT_FLIGHT: self.id, AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: self.terminal };
	f.world.calls.length = 0;
};

/** What a refused operation must not have done: started a terminal, typed into one, removed a worktree. */
const effects = (f: Fixture): string[][] =>
	f.world.calls.filter(call => (call[0] === "hc" && (call[1] === "run" || call[1] === "send")) || (call[0] === "git" && call.includes("remove")));
/** Also what it must not have written for a message: a row for a flight's session, or a touch of its wake file. */
export const dump = (f: Fixture, t: Tickets) => ({
	store: storeText(f),
	tickets: [key(f), ELSEWHERE].flatMap(repo => t.list([repo]).map(({ id }) => t.get(id))),
	effects: effects(f),
	deliveries: deliveryRows(f),
	wake: wakeFiles(f),
});

/** The message `op` is refused with. */
export const fails = async (f: Fixture, op: string, args: Args): Promise<string> => {
	const error = await runOp(op, args, f.ctx).then(
		out => new Error(`expected a refusal, got: ${out}`),
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(AirportError);
	return (error as AirportError).message;
};
/** Runs `op`, expects `message`, and shows the store, the tickets and the effects are as they were. */
export const refuses = async (f: Fixture, t: Tickets, op: string, args: Args, message: string): Promise<void> => {
	const before = dump(f, t);
	expect(await fails(f, op, args)).toBe(message);
	expect(dump(f, t)).toEqual(before);
};
/** `refuses` for a refusal that comes after `new` made its working copy: the copy is removed again, so the git commands that made and removed it are not an effect, and no copy is left. */
export const refusesAfterCopy = async (f: Fixture, t: Tickets, op: string, args: Args, message: string): Promise<void> => {
	const state = () => ({ ...dump(f, t), effects: effects(f).filter(call => call[0] === "hc") });
	const before = state();
	expect(await fails(f, op, args)).toBe(message);
	expect(state()).toEqual(before);
	expect(copiesIn(f)).toEqual([]);
};

/** The session settles the newest row as `state` just before the command reads a time at or past `limit`: after the command's last read of the row, as a session that is slower than the sender's clock would. */
export const settleAt = (f: Fixture, limit: number, state: "delivered" | "failed"): void => {
	const mailbox = deliveriesOf(f);
	const now = f.ctx.now;
	let done = false;
	f.ctx.now = () => {
		const time = now();
		if (!done && time >= limit) {
			done = true;
			mailbox.settle(deliveryRows(f).at(-1)!.id, state);
		}
		return time;
	};
};

export interface Step { step: string; state: string; flights: string[] }
/** What ticket `n` and the stored flights were as each of the commands `steps` began. */
export const trace = (f: Fixture, t: Tickets, n: number, steps: string[]): Step[] => {
	const seen: Step[] = [];
	f.world.before = cmd => {
		const step = `${cmd[0]} ${cmd[1]}`;
		if (steps.includes(step)) seen.push({ step, state: t.get(n).state, flights: flightsOf(f).map(stored => stored.id) });
	};
	return seen;
};

/** The terminal a launch made: the address of the first `hc wait` that is not on `old`. */
export const launched = (f: Fixture, old = ""): string => f.world.ran("hc", "wait").map(call => call[2]).find(address => address !== old)!;
export const statusJson = async (f: Fixture) => JSON.parse(await runOp("status", { json: true }, f.ctx)) as {
	space: string; label: string; repos: { key: string; label: string }[]; flights: Record<string, unknown>[];
};

export const CONTROL = "send needs a text with no control character or line separator but newline and tab";
export const TAGS = "send needs a text with no <hc> or <system-…> tag";
/** A live flight whose session armed its mailbox, in `worktree` when given; it takes every message at once unless a test says otherwise. */
export const armed = (f: Fixture, id = "a", worktree?: string): { added: Flight; name: string; session: Session } => {
	const added = addFlight(f, id);
	const name = register(f, added, worktree);
	return { added, name, session: sessionOf(f, added) };
};
/** What omp was handed, in order. */
export const handed = (session: Session): string[] => session.calls.map(call => call.message);
/** The message `op` ends with, whether it is the answer or the refusal. */
export const answerOf = (f: Fixture, op: string, args: Args): Promise<string> => runOp(op, args, f.ctx).catch((error: Error) => error.message);
export const givens = (t: Tickets, n: number): number => t.get(n).log.filter(entry => entry.kind === "given").length;

/** A session that claims the row at the sender's first wait and then stops, as one that died, and a stop at the end of that wait; with `settles`, the row is settled just as the sender looks next, before its withdrawal, which then loses to a row that is no longer claimed. */
export const stopWhileClaimed = (f: Fixture, session: Session, settles?: "delivered" | "failed"): void => {
	session.dies = true;
	const stop = new AbortController();
	f.ctx.signal = stop.signal;
	const mailbox = deliveriesOf(f);
	let settle = false;
	f.at(f.clock.now + DELIVERY_POLL_MS, () => {
		stop.abort();
		settle = settles !== undefined;
	});
	const now = f.ctx.now;
	f.ctx.now = () => {
		if (settle) {
			settle = false;
			mailbox.settle(deliveryRows(f).at(-1)!.id, settles!);
		}
		return now();
	};
};
/** A session that claims the row and then stops; with `settles`, the row is settled just as the sender reaches the deadline, before its withdrawal, which then loses to a row that is no longer claimed. */
export const atDeadline = (f: Fixture, session: Session, settles?: "delivered" | "failed"): void => {
	session.dies = true;
	if (settles) settleAt(f, f.clock.now + DELIVERY_MS, settles);
};
/** The wake file cannot be touched, so the send fails right after the post; the row is taken in that instant as `state` by a trigger of the store (a session that claimed it, or settled it, before the sender's withdrawal). */
export const afterPost = (f: Fixture, state?: "claimed" | "delivered" | "failed"): void => {
	if (state) {
		const db = new Database(path.join(f.state, DELIVERY_FILE));
		try {
			db.run(`CREATE TRIGGER taken AFTER INSERT ON deliveries BEGIN UPDATE deliveries SET state = '${state}' WHERE id = NEW.id; END`);
		} finally {
			db.close();
		}
	}
	fs.writeFileSync(wakeFolder(f.ctx.home), "");
};
