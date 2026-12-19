import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { statusText } from "../../../core/format/text.ts";
import { sessionName } from "../../../core/store/tickets/names.ts";
import { type Tickets } from "../../../core/store/tickets/types.ts";
import { type Flight } from "../../../core/store/store.ts";
import { type Fixture, addFlight, register, runOp, gitSandbox, COPY_LINE, COPY_GONE } from "../../../testing/world.ts";
import { ELSEWHERE, OMP, capitalTwin, endedFlight, file, filedIn, folderOf, held, key, queued, sessionNameOf, statusJson, tower } from "../../../testing/flight-ops.ts";

gitSandbox();

describe("status: the text", () => {
	test("the whole text of a tower with two flights and tickets of every state, built from real tickets", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a", { title: "Checkout flow" });
			const finished = f.world.shell(f.repo);
			f.world.setState(finished, "finished");
			addFlight(f, "b", { title: "Search", terminal: finished });
			const session = register(f, a, f.linked);
			const ids = Array.from({ length: 7 }, (_, index) => file(f, t, `ticket ${index + 1}`));
			t.ready(key(f), [ids[2], ids[4]], "controller:sp1", f.clock.now);
			t.claim(ids[2], session, f.clock.now);
			t.claim(ids[4], "sp1/a@t3", f.clock.now);
			t.done([ids[4]], "sp1/a@t3", "finished", {}, f.clock.now);
			t.ready(key(f), [ids[1], ids[6]], "controller:sp1", f.clock.now);
			t.closeTicket(ids[0], "controller:sp1", "merged", f.clock.now);
			t.closeTicket(ids[5], "controller:sp1", "dropped", f.clock.now);
			expect(await runOp("status", {}, f.ctx)).toBe(
				[
					"Tower alpha: 2 flights, airport none (no version file)",
					"- a [live] Checkout flow",
					`  repo alpha, terminal ${a.terminal} (working), worktree ${f.linked}`,
					COPY_LINE,
					"  holds: #3 claimed",
					"- b [ended] Search",
					`  repo alpha, terminal ${finished}`,
					COPY_LINE,
					"  condition: ended",
					"",
					"Queue of alpha",
					"ready: #2, #7",
					"new: #4",
					"done: #5 (a)",
				].join("\n"),
			);
		}));

	test("a flight's effort is shown after its repository with the role it starts on, and a flight with none shows none", () =>
		tower(async (f) => {
			const a = addFlight(f, "a", { title: "Parser", effort: "hi" });
			const b = addFlight(f, "b", { title: "Docs" });
			const c = addFlight(f, "c", { title: "Lint", effort: "lo" });
			const d = addFlight(f, "d", { title: "Cache", effort: "med" });
			const text = (await runOp("status", {}, f.ctx)).split("\n");
			expect(text.slice(1, 13)).toEqual([
				"- a [live] Parser",
				`  repo alpha, effort hi (slow role, else thinking high), terminal ${a.terminal} (working)`,
				COPY_LINE,
				"- b [live] Docs",
				`  repo alpha, terminal ${b.terminal} (working)`,
				COPY_LINE,
				"- c [live] Lint",
				`  repo alpha, effort lo (smol role, else thinking low), terminal ${c.terminal} (working)`,
				COPY_LINE,
				"- d [live] Cache",
				`  repo alpha, effort med (default role), terminal ${d.terminal} (working)`,
				COPY_LINE,
			]);
		}));

	test("a tower with no flights and no tickets says none for every list", () =>
		tower(async (f) => {
			expect(await runOp("status", {}, f.ctx)).toBe(
				["Tower alpha: no flights, airport none (no version file)", "", "Queue of alpha", "ready: none", "new: none", "done: none"].join("\n"),
			);
		}));

	test("a tower with one flight says 1 flight", () =>
		tower(async (f) => {
			const a = addFlight(f, "a", { title: "Only one" });
			expect(await runOp("status", {}, f.ctx)).toBe(
				[
					"Tower alpha: 1 flight, airport none (no version file)",
					"- a [live] Only one",
					`  repo alpha, terminal ${a.terminal} (working)`,
					COPY_LINE,
					"",
					"Queue of alpha",
					"ready: none",
					"new: none",
					"done: none",
				].join("\n"),
			);
		}));

	test("the first line of status names the airport version and commit of the install folder's version file", () =>
		tower(async (f) => {
			fs.writeFileSync(path.join(f.install, "version"), "0.2.0 0123456789abcdef\n");
			addFlight(f, "a");
			addFlight(f, "b");
			expect((await runOp("status", {}, f.ctx)).split("\n")[0]).toBe("Tower alpha: 2 flights, airport 0.2.0 (0123456)");
			expect(Object.keys(await statusJson(f))).not.toContain("version");
		}));

	test("the first line of status says there is no version file when the install folder has none", () =>
		tower(async (f) => {
			expect(fs.existsSync(path.join(f.install, "version"))).toBe(false);
			expect((await runOp("status", {}, f.ctx)).split("\n")[0]).toBe("Tower alpha: no flights, airport none (no version file)");
		}));

	test("a tower outside any repository with no flights shows the queue of its folder place, labelled as the tower", () =>
		tower(
			async (f) => {
				expect(await runOp("status", {}, f.ctx)).toBe(
					["Tower plain: no flights, airport none (no version file)", "", "Queue of plain", "ready: none", "new: none", "done: none"].join("\n"),
				);
			},
			{ plain: true },
		));

	test("a tower outside any repository queues the tickets filed under its folder place: ready in the order given, the new ones by id", () =>
		tower(
			async (f, t) => {
				const ids = [1, 2, 3].map(index => filedIn(f, t, folderOf(f), `ticket ${index}`));
				t.ready(folderOf(f).key, [ids[2], ids[0]], "controller:sp1", f.clock.now);
				expect((await runOp("status", {}, f.ctx)).split("\n")).toEqual([
					"Tower plain: no flights, airport none (no version file)",
					"",
					"Queue of plain",
					`ready: #${ids[2]}, #${ids[0]}`,
					`new: #${ids[1]}`,
					"done: none",
				]);
			},
			{ plain: true },
		));

	test("a place the controller filed into where no flight works has its queue, after the tower's place and the flights' repositories, in the order of its lowest ticket; another controller's place has none", () =>
		tower(
			async (f, t) => {
				const a = addFlight(f, "a", { repo: { key: "/b/.git", label: "beta", main: "/b" } });
				const y = filedIn(f, t, { key: "folder:/y", label: "y" });
				const x = filedIn(f, t, { key: "folder:/x", label: "x" });
				t.ready("folder:/x", [x], "controller:sp1", f.clock.now);
				t.file({ repo: "folder:/z", repoLabel: "z", title: "Theirs", body: "details", by: "controller:sp2" }, f.clock.now);
				expect((await runOp("status", {}, f.ctx)).split("\n")).toEqual([
					"Tower plain: 1 flight, airport none (no version file)",
					"- a [live] a",
					`  repo beta, terminal ${a.terminal} (working)`,
					COPY_LINE,
					"",
					"Queue of plain",
					"ready: none",
					"new: none",
					"done: none",
					"",
					"Queue of beta",
					"ready: none",
					"new: none",
					"done: none",
					"",
					"Queue of y",
					"ready: none",
					`new: #${y}`,
					"done: none",
					"",
					"Queue of x",
					`ready: #${x}`,
					"new: none",
					"done: none",
				]);
			},
			{ plain: true },
		));

	test("a place the controller filed into shows no queue once it has no open ticket, while one ticket there is open, claimed included, it does; the tower's place and a flight's repository keep theirs empty", () =>
		tower(
			async (f, t) => {
				const a = addFlight(f, "a", { repo: { key: "/b/.git", label: "beta", main: "/b" } });
				t.closeTicket(filedIn(f, t, { key: "folder:/gone", label: "gone" }), "controller:sp1", "dropped", f.clock.now);
				const kept = filedIn(f, t, { key: "folder:/kept", label: "kept" });
				t.ready("folder:/kept", [kept], "controller:sp1", f.clock.now);
				t.claim(kept, sessionNameOf(a), f.clock.now);
				expect((await runOp("status", {}, f.ctx)).split("\n")).toEqual([
					"Tower plain: 1 flight, airport none (no version file)",
					"- a [live] a",
					`  repo beta, terminal ${a.terminal} (working)`,
					COPY_LINE,
					`  holds: #${kept} claimed`,
					"",
					"Queue of plain",
					"ready: none",
					"new: none",
					"done: none",
					"",
					"Queue of beta",
					"ready: none",
					"new: none",
					"done: none",
					"",
					"Queue of kept",
					"ready: none",
					"new: none",
					"done: none",
				]);
				expect(JSON.parse(await runOp("status", { json: true }, f.ctx)).repos.map((repo: { label: string }) => repo.label)).toEqual(["plain", "beta", "gone", "kept"]);
			},
			{ plain: true },
		));

	test("the queue lists ready tickets in queue order, new ones by id, and each done one with the flight of its holder", () =>
		tower(async (f, t) => {
			addFlight(f, "a");
			const ids = Array.from({ length: 6 }, (_, index) => file(f, t, `ticket ${index + 1}`));
			t.ready(key(f), [ids[4], ids[0], ids[2]], "controller:sp1", f.clock.now);
			t.ready(key(f), [ids[5]], "controller:sp1", f.clock.now);
			t.claim(ids[5], "sp1/b@t4", f.clock.now);
			t.done([ids[5]], "sp1/b@t4", "finished", {}, f.clock.now);
			t.ready(key(f), [ids[3]], "controller:sp1", f.clock.now);
			t.claim(ids[3], "sp2/long-flight@t8", f.clock.now);
			t.done([ids[3]], "sp2/long-flight@t8", "finished", {}, f.clock.now);
			const out = await runOp("status", {}, f.ctx);
			expect(out.split("\n").slice(-3)).toEqual(["ready: #5, #1, #3", "new: #2", "done: #4 (long-flight), #6 (b)"]);
		}));

	test("a flight holds the claimed tickets of any of its sessions, by id, and not done tickets or those of another flight", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			addFlight(f, "ab");
			const session = register(f, a, f.linked);
			const mine = held(f, t, session);
			const earlier = held(f, t, "sp1/a@t3");
			t.done([earlier], "sp1/a@t3", "finished", {}, f.clock.now);
			held(f, t, "sp1/ab@t3");
			const closed = held(f, t, session);
			t.closeTicket(closed, "controller:sp1", "merged", f.clock.now);
			const out = await runOp("status", {}, f.ctx);
			expect(out).toContain(`  holds: #${mine} claimed\n- ab [live] ab\n`);
			expect(out).toContain(`done: #${earlier} (a)`);
		}));

	test("a flight given a ticket it has not claimed shows it as assigned, not claimed yet, and holds it once its pilot claims it", () =>
		tower(async (f, t) => {
			const session = register(f, addFlight(f, "a"), f.linked);
			addFlight(f, "b");
			const [n, m] = [queued(f, t), queued(f, t)];
			await runOp("assign", { flight: "a", ticket: n }, f.ctx);
			await runOp("assign", { flight: "a", ticket: m }, f.ctx);
			const before = await runOp("status", {}, f.ctx);
			expect(before).toContain(`\n  assigned, not claimed yet: #${n}, #${m}\n- b [`);
			expect(before).not.toContain("holds:");
			t.claim(n, session, f.clock.now);
			const after = await runOp("status", {}, f.ctx);
			expect(after).toContain(`\n  holds: #${n} claimed\n  assigned, not claimed yet: #${m}\n- b [`);
			expect(after.match(/assigned, not claimed yet/g)).toHaveLength(1);
		}));

	test("a ticket given to an earlier session of the flight is not shown as assigned: its pilot was never told", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			register(f, a, f.linked);
			const n = queued(f, t);
			t.give(n, sessionName("sp1", "a", "t-earlier"), false, "", f.clock.now, null);
			expect(await runOp("status", {}, f.ctx)).not.toContain("assigned, not claimed yet");
		}));

	test("a flight that holds a ticket claimed and is assigned it again shows it under holds only", () =>
		tower(async (f, t) => {
			const session = register(f, addFlight(f, "a"), f.linked);
			const n = queued(f, t);
			t.claim(n, session, f.clock.now);
			await runOp("assign", { flight: "a", ticket: n }, f.ctx);
			const out = await runOp("status", {}, f.ctx);
			expect(out).toContain(`  holds: #${n} claimed\n`);
			expect(out).not.toContain("assigned, not claimed yet");
		}));

	test("a ticket assigned to one flight and claimed by another shows as assigned to none, and as held by the one that claimed it", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const sessionB = register(f, addFlight(f, "b"), capitalTwin(f));
			const n = queued(f, t);
			await runOp("assign", { flight: "a", ticket: n }, f.ctx);
			t.claim(n, sessionB, f.clock.now);
			const out = await runOp("status", {}, f.ctx);
			expect(out).toContain(`  holds: #${n} claimed\n`);
			expect(out).not.toContain("assigned, not claimed yet");
			expect(out.indexOf("- b [")).toBeLessThan(out.indexOf(`holds: #${n}`));
		}));

	test("holds, new tickets and done ones come in the order of their numbers, #9 before #10, whatever their state", () =>
		tower(async (f, t) => {
			const session = register(f, addFlight(f, "a"), f.linked);
			const ids = Array.from({ length: 12 }, () => file(f, t));
			t.ready(key(f), ids.slice(8, 12), "controller:sp1", f.clock.now);
			for (const id of ids.slice(8, 12)) t.claim(id, session, f.clock.now);
			t.done(ids.slice(8, 10), session, "finished", {}, f.clock.now);
			const lines = (await runOp("status", {}, f.ctx)).split("\n");
			expect(ids.slice(8, 12)).toEqual([9, 10, 11, 12]);
			expect(lines).toContain("  holds: #11 claimed, #12 claimed");
			expect(lines).toContain("new: #1, #2, #3, #4, #5, #6, #7, #8");
			expect(lines).toContain("done: #9 (a), #10 (a)");
		}));

	test("a flight that holds nothing has no holds line", () =>
		tower(async (f) => {
			addFlight(f, "a");
			expect(await runOp("status", {}, f.ctx)).not.toContain("holds:");
		}));

	test("flights are shown in the order of the store", () =>
		tower(async (f) => {
			addFlight(f, "zeta");
			addFlight(f, "alpha");
			addFlight(f, "mid");
			const out = await runOp("status", {}, f.ctx);
			expect([...out.matchAll(/^- (\S+) \[/gm)].map(match => match[1])).toEqual(["zeta", "alpha", "mid"]);
		}));

	test("a flight does not hold the tickets of a flight with its id in another workspace", () =>
		tower(async (f, t) => {
			addFlight(f, "a");
			held(f, t, "sp2/a@t9");
			expect(await runOp("status", {}, f.ctx)).not.toContain("holds:");
		}));

	test("a flight holds only tickets of the tower's repositories, whatever its session holds elsewhere", () =>
		tower(async (f, t) => {
			const session = register(f, addFlight(f, "a"), f.linked);
			const mine = held(f, t, session);
			const elsewhere = t.file({ repo: ELSEWHERE, repoLabel: "alpha", title: "elsewhere", body: "details", by: "sp2/b" }, f.clock.now).id;
			t.ready(ELSEWHERE, [elsewhere], "controller:sp1", f.clock.now);
			t.claim(elsewhere, session, f.clock.now);
			const out = await runOp("status", {}, f.ctx);
			expect(out).toContain(`  holds: #${mine} claimed\n`);
			expect(out).not.toContain(`#${elsewhere}`);
		}));

	test("new tickets are listed by id", () =>
		tower(async (f, t) => {
			const ids = Array.from({ length: 4 }, (_, index) => file(f, t, `ticket ${index + 1}`));
			t.ready(key(f), [ids[2]], "controller:sp1", f.clock.now);
			const out = await runOp("status", {}, f.ctx);
			expect(out.split("\n").slice(-3)).toEqual([`ready: #${ids[2]}`, `new: #${ids[0]}, #${ids[1]}, #${ids[3]}`, "done: none"]);
		}));

	test("each repository's queue lists only its own tickets, the tower's repository first", () =>
		tower(async (f, t) => {
			addFlight(f, "one", { repo: { key: "/b/.git", label: "beta", main: "/b" } });
			const mine = queued(f, t);
			const theirs = file(f, t, "theirs", "/b/.git");
			t.ready("/b/.git", [theirs], "controller:sp1", f.clock.now);
			const fresh = file(f, t, "fresh", "/b/.git");
			expect((await runOp("status", {}, f.ctx)).split("\n").slice(-9)).toEqual([
				"Queue of alpha",
				`ready: #${mine}`,
				"new: none",
				"done: none",
				"",
				"Queue of beta",
				`ready: #${theirs}`,
				`new: #${fresh}`,
				"done: none",
			]);
		}));

	test("the flight of a done ticket's holder is the text between the first / and the last @", () =>
		tower(async (f, t) => {
			const far = held(f, t, "sp2/long@remote/t3");
			t.done([far], "sp2/long@remote/t3", "finished", {}, f.clock.now);
			const odd = held(f, t, "sp3/flight@t@4");
			t.done([odd], "sp3/flight@t@4", "finished", {}, f.clock.now);
			expect((await runOp("status", {}, f.ctx)).split("\n").at(-1)).toBe(`done: #${far} (long), #${odd} (flight@t)`);
		}));

	test.each([
		["a short server commit", "0123456", "Tower alpha: no flights, airport dev (abcdef1), server 0123456"],
		["an unknown server commit", "unknown", "Tower alpha: no flights, airport dev (abcdef1), server unknown"],
		["no server in local mode", undefined, "Tower alpha: no flights, airport dev (abcdef1)"],
	])("line 1 formats %s", (_case, server, expected) => {
		const text = statusText({ label: "alpha", version: "dev (abcdef1)", server, flights: [], queues: [], unreadable: false });
		expect(text.split("\n")[0]).toBe(expected);
	});
});

describe("a flight's session file", () => {
	/** Writes the session file omp would keep for `id` in a folder named after some working folder under `sessions`, and answers its path. */
	const sessionFile = (sessions: string, id: string, folder = "--work-alpha--", name = `2026-11-20T01-02-03-456Z_${id}.jsonl`): string => {
		const file = path.join(sessions, folder, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "{}\n");
		return file;
	};
	const identified = (f: Fixture, t: Tickets, added: Flight, omp: string): void => t.identify(register(f, added, f.linked), added.terminal, omp);

	test("the text status shows it right after the repo line for a flight whose recorded omp session id has one, and for no other", () =>
		tower(async (f, t) => {
			const [a, b, c] = ["a", "b", "c"].map(id => endedFlight(f, id));
			identified(f, t, a, OMP);
			identified(f, t, b, "0198ffffffff");
			register(f, c, f.linked);
			const sessions = path.join(f.herdr, "agent", "sessions");
			const file = sessionFile(sessions, OMP);
			sessionFile(sessions, "0198eeeeeeee", "--work-beta--");
			f.ctx.env = { ...f.ctx.env, PI_CODING_AGENT_DIR: path.join(f.herdr, "agent") };
			const text = await runOp("status", {}, f.ctx);
			expect(text).toContain(`- a [ended] a\n  repo alpha, terminal ${a.terminal}, worktree ${f.linked}, omp session ${OMP}\n  session file ${file}\n${COPY_LINE}\n  condition: ended\n`);
			expect(text).toContain(`- b [ended] b\n  repo alpha, terminal ${b.terminal}, worktree ${f.linked}, omp session 0198ffffffff\n${COPY_LINE}\n  condition: ended\n`);
			expect(text).toContain(`- c [ended] c\n  repo alpha, terminal ${c.terminal}, worktree ${f.linked}\n${COPY_LINE}\n  condition: ended\n`);
			expect(text.match(/session file/g)).toHaveLength(1);
		}));

	test("the JSON status has no field for it", () =>
		tower(async (f, t) => {
			identified(f, t, endedFlight(f), OMP);
			const agent = path.join(f.herdr, "agent");
			sessionFile(path.join(agent, "sessions"), OMP);
			f.ctx.env = { ...f.ctx.env, PI_CODING_AGENT_DIR: agent };
			const json = JSON.parse(await runOp("status", { json: true }, f.ctx)) as { flights: Record<string, unknown>[] };
			expect(Object.keys(json.flights[0]).sort()).toEqual(["activity", "condition", "id", "omp", "repo", "session", "terminal", "title", "worktree"]);
		}));

	test("a missing sessions folder gives no line and no error, and the folder under the user's home is the default", () =>
		tower(async (f, t) => {
			identified(f, t, endedFlight(f), OMP);
			expect(await runOp("status", {}, f.ctx)).not.toContain("session file");
			const file = sessionFile(path.join(f.userHome, ".omp", "agent", "sessions"), OMP);
			expect(await runOp("status", {}, f.ctx)).toContain(`\n  session file ${file}\n`);
		}));

	test("PI_CODING_AGENT_DIR wins over XDG_DATA_HOME, which counts only when its omp folder exists", () =>
		tower(async (f, t) => {
			identified(f, t, endedFlight(f), OMP);
			const data = path.join(f.herdr, "data");
			const agent = path.join(f.herdr, "agent");
			const home = sessionFile(path.join(f.userHome, ".omp", "agent", "sessions"), OMP);
			fs.mkdirSync(data);
			f.ctx.env = { ...f.ctx.env, XDG_DATA_HOME: data };
			expect(await runOp("status", {}, f.ctx)).toContain(`\n  session file ${home}\n`);
			const xdg = sessionFile(path.join(data, "omp", "sessions"), OMP);
			expect(await runOp("status", {}, f.ctx)).toContain(`\n  session file ${xdg}\n`);
			const own = sessionFile(path.join(agent, "sessions"), OMP);
			f.ctx.env = { ...f.ctx.env, PI_CODING_AGENT_DIR: agent };
			expect(await runOp("status", {}, f.ctx)).toContain(`\n  session file ${own}\n`);
		}));

	test("a flight whose current session recorded no omp id shows the file of its newest earlier session that did", () =>
		tower(async (f, t) => {
			const a = endedFlight(f, "a");
			const earlier = sessionName("sp1", "a", "t-earlier");
			t.register({ key: earlier, terminal: "t-earlier" });
			t.identify(earlier, "t-earlier", OMP);
			register(f, a);
			const file = sessionFile(path.join(f.herdr, "agent", "sessions"), OMP);
			f.ctx.env = { ...f.ctx.env, PI_CODING_AGENT_DIR: path.join(f.herdr, "agent") };
			expect(await runOp("status", {}, f.ctx)).toContain(`\n  session file ${file}\n`);
			expect(await runOp("close", { flight: "a" }, f.ctx)).toBe(`closed a\n${COPY_GONE}\nIts session file: ${file}`);
		}));

	test("only a file named as omp names it counts, and not one in a folder whose name holds a control character", () =>
		tower(async (f, t) => {
			identified(f, t, endedFlight(f), OMP);
			const sessions = path.join(f.herdr, "agent", "sessions");
			sessionFile(sessions, OMP, "--work-alpha--", `backup_${OMP}.jsonl`);
			sessionFile(sessions, OMP, "--work-alpha--", `2026-11-20T01-02-03-456Z_${OMP}.jsonl.bak`);
			sessionFile(sessions, OMP, "--work\u0007alpha--");
			f.ctx.env = { ...f.ctx.env, PI_CODING_AGENT_DIR: path.join(f.herdr, "agent") };
			expect(await runOp("status", {}, f.ctx)).not.toContain("session file");
			const file = sessionFile(sessions, OMP, "--work-beta--");
			expect(await runOp("status", {}, f.ctx)).toContain(`\n  session file ${file}\n`);
		}));

	test("close ends its answer with it when the closed flight's recorded omp session id has one", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const session = register(f, a);
			t.identify(session, a.terminal, OMP);
			const ticket = held(f, t, session);
			const file = sessionFile(path.join(f.herdr, "agent", "sessions"), OMP);
			f.ctx.env = { ...f.ctx.env, PI_CODING_AGENT_DIR: path.join(f.herdr, "agent") };
			expect(await runOp("close", { flight: "a" }, f.ctx)).toBe(`closed a\nBack in the queue: #${ticket}\n${COPY_GONE}\nIts session file: ${file}`);
		}));

	test("close says nothing of it for a flight with no omp session id or no file", () =>
		tower(async (f, t) => {
			const [a, b] = ["a", "b"].map(id => addFlight(f, id));
			register(f, a);
			t.identify(register(f, b), b.terminal, OMP);
			f.ctx.env = { ...f.ctx.env, PI_CODING_AGENT_DIR: path.join(f.herdr, "agent") };
			expect(await runOp("close", { flight: "a" }, f.ctx)).toBe(`closed a\n${COPY_GONE}`);
			expect(await runOp("close", { flight: "b" }, f.ctx)).toBe(`closed b\n${COPY_GONE}`);
		}));
});

describe("status --json", () => {
	test("one line of JSON with the tower, its repositories and its flights, and nothing else", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a", { title: "Checkout flow" });
			register(f, a, f.linked);
			const finished = f.world.shell(f.repo);
			f.world.setState(finished, "finished");
			addFlight(f, "b", { title: "Search", terminal: finished });
			const c = addFlight(f, "c", { title: "Blocked one" });
			f.world.setState(c.terminal, "live", "blocked");
			const twin = capitalTwin(f);
			register(f, c, twin);
			held(f, t, "sp1/a@t3");
			const out = await runOp("status", { json: true }, f.ctx);
			expect(out.split("\n")).toHaveLength(1);
			expect(JSON.parse(out)).toEqual({
				space: "sp1",
				label: "alpha",
				repos: [{ key: key(f), label: "alpha" }],
				flights: [
					{ id: "a", title: "Checkout flow", repo: key(f), terminal: a.terminal, session: "live", activity: "working", worktree: f.linked },
					{ id: "b", title: "Search", repo: key(f), terminal: finished, session: "ended", activity: null, condition: "ended" },
					{ id: "c", title: "Blocked one", repo: key(f), terminal: c.terminal, session: "live", activity: "blocked", worktree: twin, condition: "blocked" },
				],
			});
		}));

	test("a tower with no flights has an empty flight list", () =>
		tower(async (f) => {
			expect(await statusJson(f)).toEqual({ space: "sp1", label: "alpha", repos: [{ key: key(f), label: "alpha" }], flights: [] });
		}));

	test("the repositories are the tower's own first, then each flight's, each key once", () =>
		tower(async (f) => {
			const beta = { key: "/b/.git", label: "beta", main: "/b" };
			const gamma = { key: "/g/.git", label: "gamma", main: "/g" };
			addFlight(f, "one", { repo: beta });
			addFlight(f, "two");
			addFlight(f, "three", { repo: gamma });
			addFlight(f, "four", { repo: beta });
			expect((await statusJson(f)).repos).toEqual([
				{ key: key(f), label: "alpha" },
				{ key: "/b/.git", label: "beta" },
				{ key: "/g/.git", label: "gamma" },
			]);
		}));

	test("a tower outside any repository lists its folder place first, then its flights' repositories", () =>
		tower(
			async (f) => {
				addFlight(f, "one", { repo: { key: "/g/.git", label: "gamma", main: "/g" } });
				addFlight(f, "two", { repo: { key: "/b/.git", label: "beta", main: "/b" } });
				addFlight(f, "three", { repo: { key: "/g/.git", label: "gamma", main: "/g" } });
				expect((await statusJson(f)).repos).toEqual([
					folderOf(f),
					{ key: "/g/.git", label: "gamma" },
					{ key: "/b/.git", label: "beta" },
				]);
			},
			{ plain: true },
		));

	test("a tower outside any repository with no flights lists its folder place", () =>
		tower(
			async (f) => {
				expect(await statusJson(f)).toEqual({ space: "sp1", label: "plain", repos: [folderOf(f)], flights: [] });
			},
			{ plain: true },
		));

	test("the places the controller filed into come after the flights' repositories, once each by key and with the label of the first ticket", () =>
		tower(
			async (f, t) => {
				addFlight(f, "one", { repo: { key: "/b/.git", label: "beta", main: "/b" } });
				filedIn(f, t, { key: "folder:/x", label: "x" });
				filedIn(f, t, { key: "/b/.git", label: "renamed" });
				filedIn(f, t, { key: "folder:/x", label: "again" });
				filedIn(f, t, folderOf(f));
				expect((await statusJson(f)).repos).toEqual([folderOf(f), { key: "/b/.git", label: "beta" }, { key: "folder:/x", label: "x" }]);
			},
			{ plain: true },
		));

	test("a tower with a repository lists the places its controller filed into after its own", () =>
		tower(async (f, t) => {
			filedIn(f, t, { key: "folder:/x", label: "x" });
			filedIn(f, t, { key: key(f), label: "alpha" });
			expect((await statusJson(f)).repos).toEqual([{ key: key(f), label: "alpha" }, { key: "folder:/x", label: "x" }]);
		}));

	test("two repositories with one label are two repositories", () =>
		tower(async (f) => {
			addFlight(f, "one", { repo: { key: "/b/.git", label: "alpha", main: "/b" } });
			expect((await statusJson(f)).repos).toEqual([
				{ key: key(f), label: "alpha" },
				{ key: "/b/.git", label: "alpha" },
			]);
		}));

	test("a flight's stored label for the tower's own repository does not rename it", () =>
		tower(async (f) => {
			addFlight(f, "one", { repo: { key: key(f), label: "renamed", main: f.repo } });
			expect((await statusJson(f)).repos).toEqual([{ key: key(f), label: "alpha" }]);
		}));

	test("the repository of a flight whose session ended is listed", () =>
		tower(async (f) => {
			const a = addFlight(f, "one", { repo: { key: "/b/.git", label: "beta", main: "/b" } });
			f.world.setState(a.terminal, "finished");
			expect((await statusJson(f)).repos).toEqual([
				{ key: key(f), label: "alpha" },
				{ key: "/b/.git", label: "beta" },
			]);
		}));

	test("repository keys that differ in case, or by a trailing slash, are different repositories", () =>
		tower(async (f) => {
			addFlight(f, "one", { repo: { key: "/B/.git", label: "beta", main: "/B" } });
			addFlight(f, "two", { repo: { key: "/b/.git", label: "beta", main: "/b" } });
			addFlight(f, "three", { repo: { key: "/b/.git/", label: "beta", main: "/b" } });
			expect((await statusJson(f)).repos).toEqual([
				{ key: key(f), label: "alpha" },
				{ key: "/B/.git", label: "beta" },
				{ key: "/b/.git", label: "beta" },
				{ key: "/b/.git/", label: "beta" },
			]);
		}));
});
