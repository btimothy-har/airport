import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { sessionPrefix } from "../../../core/store/tickets/names.ts";
import { type Args } from "../../flights/ops.ts";
import { plainPlaceText } from "../../../core/host/places.ts";
import { spawnRun } from "../../../core/host/run.ts";
import { BIRDS, type Flight, type NewFlight, PRODUCT_WORDS, paths, update } from "../../../core/store/store.ts";
import { type Fixture, addFlight, git, flight, register, controllerOf, gitSandbox } from "../../../testing/world.ts";
import { runOp } from "../../../testing/program-world.ts";
import { flightCharter } from "../../../core/format/text.ts";
import { LOST, copyPath, endedFlight, expectCopy, fails, flightsOf, held, key, launched, refuses, refusesAfterCopy, repoAt, runCall, tower } from "../../../testing/flight-ops.ts";

gitSandbox();

describe("new: the checks", () => {
	const input = (over: Partial<NewFlight> = {}): Args => ({ input: { id: "a", title: "Fix it", charter: "Do the thing", ...over } });

	test("an id that does not match the flight id pattern is refused", () =>
		tower(async (f, t) => {
			for (const id of ["Alpha", "1a", "a_b", "a b", "", "a".repeat(25)]) {
				await refuses(f, t, "new", input({ id }), `flight id "${id}" must match ^[a-z][a-z0-9-]{0,23}$`);
			}
		}));

	test("an id of 24 characters is accepted", () =>
		tower(async (f) => {
			const id = `a${"b-1".repeat(8).slice(0, 23)}`;
			expect(await runOp("new", input({ id }), f.ctx)).toBe(`started ${id} · Fix it as ${flightsOf(f)[0].terminal}`);
		}));

	test("an id that a flight has is refused", () =>
		tower(async (f, t) => {
			addFlight(f, "a");
			await refuses(f, t, "new", input(), "flight a exists already");
		}));

	test("the id pattern is checked first, before the flights are asked for the id and before the title and the charter", () =>
		tower(async (f, t) => {
			addFlight(f, "BAD");
			await refuses(f, t, "new", input({ id: "BAD", title: "", charter: "" }), 'flight id "BAD" must match ^[a-z][a-z0-9-]{0,23}$');
		}));

	test("a flight has the id before the title is checked", () =>
		tower(async (f, t) => {
			addFlight(f, "a");
			await refuses(f, t, "new", input({ title: "" }), "flight a exists already");
		}));

	test("a flight whose id only begins with the new id, or is begun by it, is not a flight that has the id", () =>
		tower(async (f) => {
			addFlight(f, "ab");
			await runOp("new", input({ id: "a" }), f.ctx);
			await runOp("new", input({ id: "abc" }), f.ctx);
			expect(flightsOf(f).map(stored => stored.id)).toEqual(["ab", "a", "abc"]);
		}));

	test("a title is made one line and trimmed, and then it is stored", () =>
		tower(async (f) => {
			await runOp("new", input({ title: "  Fix\tit\n\u0001 now \u0007 " }), f.ctx);
			expect(flightsOf(f)[0].title).toBe("Fix it now");
		}));

	test("a title of 80 characters once it is one line is accepted, however long it was before", () =>
		tower(async (f) => {
			await runOp("new", input({ title: `${"a".repeat(40)}\n\n  \t${"b".repeat(39)}` }), f.ctx);
			expect(flightsOf(f)[0].title).toBe(`${"a".repeat(40)} ${"b".repeat(39)}`);
		}));

	test("a title that is empty, blank, only control characters, or over 80 characters once it is one line is refused", () =>
		tower(async (f, t) => {
			for (const title of ["", "   ", "\n\t", "\u0000\u0007", "a".repeat(81), `${"a".repeat(40)}\n\n${"b".repeat(40)}`]) {
				await refuses(f, t, "new", input({ title }), "flight a: title must be one line of 1-80 characters");
			}
		}));

	test("a charter that is blank or over 8000 characters is refused", () =>
		tower(async (f, t) => {
			for (const charter of ["", "  \n\t ", "\u00a0\u2003\u3000", "x".repeat(8001)]) {
				await refuses(f, t, "new", input({ charter }), "flight a: charter must be 1-8000 characters");
			}
		}));

	test("a charter of 8000 characters is accepted and stored whole", () =>
		tower(async (f) => {
			await runOp("new", input({ charter: "x".repeat(8000) }), f.ctx);
			expect(flightsOf(f)[0].charter).toBe("x".repeat(8000));
		}));

	test("the title is checked before the charter", () =>
		tower(async (f, t) => {
			await refuses(f, t, "new", input({ title: "", charter: "" }), "flight a: title must be one line of 1-80 characters");
		}));

	test("the charter is checked before the repository", () =>
		tower(async (f, t) => {
			await refuses(f, t, "new", input({ charter: "", repo: "missing" }), "flight a: charter must be 1-8000 characters");
		}));

	test("the charter is checked before the tower's own folder, which is gone", () =>
		tower(
			async (f, t) => {
				fs.rmSync(f.plain, { recursive: true });
				await refuses(f, t, "new", input({ charter: "" }), "flight a: charter must be 1-8000 characters");
			},
			{ plain: true },
		));

	test("an effort other than lo, med or hi is refused before anything runs: after the charter, before the repository", () =>
		tower(async (f, t) => {
			for (const effort of ["", "low", "high", "LO", " med", "hi ", "max"]) {
				await refuses(f, t, "new", input({ effort }), "flight a: effort must be lo, med or hi");
			}
			await refuses(f, t, "new", input({ title: "", effort: "x" }), "flight a: title must be one line of 1-80 characters");
			await refuses(f, t, "new", input({ charter: "", effort: "x" }), "flight a: charter must be 1-8000 characters");
			await refuses(f, t, "new", input({ effort: "x", repo: f.plain }), "flight a: effort must be lo, med or hi");
			expect(f.world.calls.filter(call => call[0] === "git" || (call[0] === "hc" && call[1] === "run"))).toEqual([]);
		}));

	test("a repo that is no folder, is a file or is inside a bare repository is refused with the path as given", () =>
		tower(async (f, t) => {
			const bare = path.join(path.dirname(f.repo), "bare.git");
			fs.mkdirSync(bare);
			git(bare, "init", "-q", "--bare");
			const notes = path.join(f.plain, "notes.txt");
			fs.writeFileSync(notes, "x");
			for (const repo of [path.join(f.plain, "missing"), "../missing", notes, bare]) {
				await refuses(f, t, "new", input({ repo }), `flight a: ${repo} names no folder, or a bare repository`);
			}
		}));

	test("a repo git cannot read is refused with git's own first line, naming the folder git ran in: a linked worktree whose link is broken", () =>
		tower(async (f, t) => {
			fs.rmSync(path.join(f.repo, ".git", "worktrees"), { recursive: true });
			const repo = path.relative(f.repo, f.linked);
			const refusal = await fails(f, "new", input({ repo }));
			expect(refusal).toStartWith(`flight a: git cannot read ${f.linked}: fatal: not a git repository: `);
			await refuses(f, t, "new", input({ repo }), refusal);
		}));

	test("a tower outside any repository refuses a repo that names nothing, as a tower with a repository does: nothing is launched and no flight is stored", () =>
		tower(
			async (f, t) => {
				await refuses(f, t, "new", input({ repo: "missing" }), "flight a: missing names no folder, or a bare repository");
				expect(flightsOf(f)).toEqual([]);
				expect(f.world.runs()).toEqual([]);
			},
			{ plain: true },
		));

	test("a tower whose own folder is a git repository now refuses a flight that names no repo, before anything is launched or stored: it must name the repository with repo", () =>
		tower(
			async (f, t) => {
				repoAt(f.plain);
				for (const repo of [undefined, ""]) {
					await refuses(f, t, "new", input({ repo }), `flight a: ${f.plain} is in a git repository now: name it with repo`);
				}
				expect(flightsOf(f)).toEqual([]);
				expect(f.world.runs()).toEqual([]);
			},
			{ plain: true },
		));

	const gone: [string, (f: Fixture) => void][] = [
		["is gone", f => fs.rmSync(f.plain, { recursive: true })],
		["became a bare repository", f => git(f.plain, "init", "-q", "--bare")],
	];
	for (const [name, unmake] of gone) {
		test(`a tower whose own folder ${name} refuses a flight that names no repo as one that names nothing, before anything is launched or stored`, () =>
			tower(
				async (f, t) => {
					unmake(f);
					await refuses(f, t, "new", input(), `flight a: ${f.plain} names no folder, or a bare repository`);
					expect(flightsOf(f)).toEqual([]);
					expect(f.world.runs()).toEqual([]);
				},
				{ plain: true },
			));
	}

	test("a repository whose main checkout has no commit is refused", () =>
		tower(async (f, t) => {
			const empty = repoAt(path.join(path.dirname(f.repo), "empty"), false);
			await refuses(f, t, "new", input({ repo: empty }), `flight a: ${empty} has no commit to start from`);
		}));

	test("a repository whose main checkout is the home folder is refused", () =>
		tower(async (f, t) => {
			repoAt(f.userHome);
			await refuses(
				f, t, "new", input({ repo: "~" }),
				`flight a: ${f.userHome} is the home folder, where omp makes no session worktree: a flight cannot work in this repository`,
			);
		}));

	test("the commit is checked before the home folder", () =>
		tower(async (f, t) => {
			repoAt(f.userHome, false);
			await refuses(f, t, "new", input({ repo: "~" }), `flight a: ${f.userHome} has no commit to start from`);
		}));

	test("the repository is the tower's own without repo, and else resolved from ~/…, a path from the tower's folder, or a worktree", async () => {
		const given: ((f: Fixture) => { repo?: string; main: string })[] = [
			f => ({ main: f.repo }),
			f => ({ repo: "~/proj", main: repoAt(path.join(f.userHome, "proj")) }),
			f => ({ repo: "../beta", main: repoAt(path.join(path.dirname(f.repo), "beta")) }),
			f => ({ repo: f.linked, main: f.repo }),
		];
		for (const resolve of given) {
			await tower(async (f) => {
				const { repo, main } = resolve(f);
				await runOp("new", input({ repo }), f.ctx);
				const [stored] = flightsOf(f);
				expect(stored.repo).toEqual({ key: path.join(main, ".git"), label: path.basename(main), main });
				expectCopy(f, stored.copy, path.basename(main));
				expect(f.world.runs()[0].cwd).toBe(stored.copy.path);
			});
		}
	});

	// The title's control characters are \p{Cc}: C0, DEL and C1.
	test("a title's control characters of every kind become spaces: DEL and the C1 controls too", () =>
		tower(async (f) => {
			await runOp("new", input({ title: "a\u007fb\u0085c" }), f.ctx);
			expect(flightsOf(f)[0].title).toBe("a b c");
		}));

	test("a title of over 80 characters is refused before a blank charter", () =>
		tower(async (f, t) => {
			await refuses(f, t, "new", input({ title: "a".repeat(81), charter: "" }), "flight a: title must be one line of 1-80 characters");
		}));

	test("lengths are JavaScript string lengths: 40 astral symbols are a title of 80 characters, and 41 are too many", () =>
		tower(async (f, t) => {
			await refuses(f, t, "new", input({ title: "😀".repeat(41) }), "flight a: title must be one line of 1-80 characters");
			await runOp("new", input({ title: "😀".repeat(40) }), f.ctx);
			expect(flightsOf(f)[0].title).toBe("😀".repeat(40));
		}));

	test("lengths are JavaScript string lengths: 4000 astral symbols are a charter of 8000 characters, and 4001 are too many", () =>
		tower(async (f, t) => {
			await refuses(f, t, "new", input({ charter: "😀".repeat(4001) }), "flight a: charter must be 1-8000 characters");
			await runOp("new", input({ charter: "😀".repeat(4000) }), f.ctx);
			expect(flightsOf(f)[0].charter).toBe("😀".repeat(4000));
		}));

	test("the charter is measured and stored as given, the white space around it included", () =>
		tower(async (f, t) => {
			await refuses(f, t, "new", input({ charter: `${"x".repeat(8000)}\n\n` }), "flight a: charter must be 1-8000 characters");
			await runOp("new", input({ charter: "\n  Do the thing\n" }), f.ctx);
			expect(flightsOf(f)[0].charter).toBe("\n  Do the thing\n");
		}));

	test("the checks of the commit and of the home folder hold for the tower's own repository too", () =>
		tower(async (f, t) => {
			const own = (main: string) => update(paths(f.state, "sp1"), c => ({ ...c!, repo: { key: path.join(main, ".git"), label: path.basename(main), main } }));
			const empty = repoAt(path.join(path.dirname(f.repo), "empty"), false);
			own(empty);
			await refuses(f, t, "new", input(), `flight a: ${empty} has no commit to start from`);
			repoAt(f.userHome);
			own(f.userHome);
			await refuses(
				f, t, "new", input(),
				`flight a: ${f.userHome} is the home folder, where omp makes no session worktree: a flight cannot work in this repository`,
			);
		}));

	test("only ~ and ~/… name the home folder: another word that starts with ~ is a path from the tower's folder", () =>
		tower(async (f, t) => {
			repoAt(path.join(f.userHome, "foo"));
			await refuses(f, t, "new", input({ repo: "~foo" }), "flight a: ~foo names no folder, or a bare repository");
		}));

	test("the home folder is told by real path: a home reached through a link is refused all the same", () =>
		tower(async (f, t) => {
			repoAt(f.userHome);
			const link = path.join(path.dirname(f.userHome), "home-link");
			fs.symlinkSync(f.userHome, link);
			f.ctx.userHome = link;
			await refuses(
				f, t, "new", input({ repo: "~" }),
				`flight a: ${f.userHome} is the home folder, where omp makes no session worktree: a flight cannot work in this repository`,
			);
		}));

	test("the home folder is refused whichever folder of its repository names it", () =>
		tower(async (f, t) => {
			repoAt(f.userHome);
			fs.mkdirSync(path.join(f.userHome, "sub"));
			const refusal = `flight a: ${f.userHome} is the home folder, where omp makes no session worktree: a flight cannot work in this repository`;
			await refuses(f, t, "new", input({ repo: "~/sub" }), refusal);
			await refuses(f, t, "new", input({ repo: path.join(f.userHome, "sub") }), refusal);
		}));

	test("a tower outside any repository starts a flight in the repository it names, under its own tower label", () =>
		tower(
			async (f) => {
				const beta = repoAt(path.join(path.dirname(f.repo), "beta"));
				await runOp("new", input({ repo: beta }), f.ctx);
				const [stored] = flightsOf(f);
				expect(stored.repo).toEqual({ key: path.join(beta, ".git"), label: "beta", main: beta });
				expectCopy(f, stored.copy, "beta");
				expect(f.world.ran("hc", "run")).toEqual([
					runCall(f, stored, { parent: controllerOf(f, "sp1").terminal, cwd: stored.copy.path, charter: flightCharter(stored, { tower: "plain", main: beta }) }),
				]);
			},
			{ plain: true },
		));

	test("an unreadable terminal list fails with hc's error, launches nothing, and leaves no flight and no working copy", () =>
		tower(async (f, t) => {
			f.world.failHc("ls", "internal");
			await refusesAfterCopy(f, t, "new", input(), LOST);
		}));

	test("a flight made again with the id of a closed repository flight inherits none of its session rows: new forgets them", () =>
		tower(async (f, t) => {
			const closed = addFlight(f, "a");
			register(f, closed, f.linked);
			expect(t.sessionRows(sessionPrefix("sp1", "a"))).not.toEqual([]);
			await runOp("close", { flight: "a" }, f.ctx);

			await runOp("new", input(), f.ctx);

			expect(t.sessionRows(sessionPrefix("sp1", "a"))).toEqual([]);
		}));

	test("an empty repo counts as not given: the flight starts in the tower's own repository", () =>
		tower(async (f) => {
			const beta = repoAt(path.join(path.dirname(f.repo), "beta"));
			update(paths(f.state, "sp1"), c => ({ ...c!, repo: { key: path.join(beta, ".git"), label: "beta", main: beta } }));
			await runOp("new", input({ repo: "" }), f.ctx);
			expect(flightsOf(f)[0].repo).toEqual({ key: path.join(beta, ".git"), label: "beta", main: beta });
			expectCopy(f, flightsOf(f)[0].copy, "beta");
			expect(f.world.runs()[0].cwd).toBe(copyPath(f));
		}));

	test("every run of white space in a title is one space: a no-break space and the other white space of JavaScript's \\s too", () =>
		tower(async (f) => {
			await runOp("new", input({ title: "\u00a0Fix\u00a0\u00a0it\u2003 \u3000now\ufeff\u2028later\u00a0" }), f.ctx);
			expect(flightsOf(f)[0].title).toBe("Fix it now later");
		}));

	test("a title is measured once its runs of white space are single spaces: 82 characters with a run of three no-break spaces are 80", () =>
		tower(async (f) => {
			await runOp("new", input({ title: `${"a".repeat(40)}\u00a0\u00a0\u00a0${"b".repeat(39)}` }), f.ctx);
			expect(flightsOf(f)[0].title).toBe(`${"a".repeat(40)} ${"b".repeat(39)}`);
		}));

	test("a repo of only blanks is a path from the tower's folder, not a repo that is not given", () =>
		tower(async (f, t) => {
			await refuses(f, t, "new", input({ repo: "  " }), `flight a: ${"  "} names no folder, or a bare repository`);
			const nested = repoAt(path.join(f.repo, "  "));
			await runOp("new", input({ repo: "  " }), f.ctx);
			expect(flightsOf(f)[0].repo.main).toBe(nested);
			expect(f.world.runs()[0].cwd).toBe(copyPath(f));
		}));

	test("while the tower has no controller recorded no terminal list is read, so one that cannot be read does not stop new", () =>
		tower(async (f) => {
			update(paths(f.state, "sp1"), c => ({ ...c!, controller: undefined }));
			f.world.failHc("ls", "internal");
			expect(await runOp("new", input(), f.ctx)).toBe(`started a · Fix it as ${flightsOf(f)[0].terminal}`);
			expect(f.world.ran("hc", "ls")).toEqual([]);
		}));
});

describe("new: callsigns", () => {
	const made = (f: Fixture): Flight => flightsOf(f).at(-1)!;
	const unnamed = { input: { title: "Ticket panel", charter: "c" } };

	test("without an id the flight gets the callsign the random source picks, is launched under it and answered with its title", () =>
		tower(async (f) => {
			const out = await runOp("new", unnamed, f.ctx);
			const stored = made(f);
			expect(stored.id).toBe(`${BIRDS[0]}-10`);
			expect(out).toBe(`started ${BIRDS[0]}-10 · Ticket panel as ${stored.terminal}`);
			const [run] = f.world.runs();
			expect(run.name).toBe(`${BIRDS[0]}-10-ticket-panel`);
			expect(run.labels).toEqual({ flight: `${BIRDS[0]}-10` });
			f.ctx.random = () => 0.999_999;
			await runOp("new", unnamed, f.ctx);
			expect(made(f).id).toBe(`${BIRDS.at(-1)}-99`);
		}));

	test("a callsign that a flight of any workspace's tower carries is not picked again, and a store that cannot be read stops nothing", () =>
		tower(async (f) => {
			update(paths(f.state, "sp9"), () => ({ version: 2, space: "sp9", label: "other", folder: f.plain, spaceFolder: f.plain, flights: [flight(`${BIRDS[0]}-10`)] }));
			const broken = paths(f.state, "sp8");
			fs.mkdirSync(broken.dir, { recursive: true });
			fs.writeFileSync(broken.store, "not json");
			await runOp("new", unnamed, f.ctx);
			expect(made(f).id).toBe(`${BIRDS[0]}-11`);
		}));

	test("a bird that no flight of this tower carries is preferred, whatever number that flight has", () =>
		tower(async (f) => {
			addFlight(f, `${BIRDS[0]}-55`);
			await runOp("new", unnamed, f.ctx);
			expect(made(f).id).toBe(`${BIRDS[1]}-10`);
		}));

	test("the name of a closed flight of this tower that still holds an open ticket is not picked; that of another tower's closed flight is", () =>
		tower(async (f, t) => {
			const done = held(f, t, `sp1/${BIRDS[0]}-10@t90`);
			t.done([done], `sp1/${BIRDS[0]}-10@t90`, "finished", {}, f.clock.now);
			held(f, t, `sp2/${BIRDS[0]}-11@t91`);
			await runOp("new", unnamed, f.ctx);
			expect(made(f).id).toBe(`${BIRDS[0]}-11`);
		}));

	test("the name of a flight whose ticket was closed is free again, as a pick and as an id", async () => {
		for (const id of [undefined, `${BIRDS[0]}-10`]) {
			await tower(async (f, t) => {
				const done = held(f, t, `sp1/${BIRDS[0]}-10@t90`);
				t.done([done], `sp1/${BIRDS[0]}-10@t90`, "finished", {}, f.clock.now);
				t.closeTicket(done, "controller:sp1", "merged", f.clock.now);
				await runOp("new", { input: { ...(id && { id }), title: "Ticket panel", charter: "c" } }, f.ctx);
				expect(made(f).id).toBe(`${BIRDS[0]}-10`);
			});
		}
	});

	test("an id that is given is taken as given, a bird or not, with or without a number", () =>
		tower(async (f) => {
			for (const id of ["kestrel", "docs", `${BIRDS[2]}-42`]) {
				expect(await runOp("new", { input: { id, title: "Ticket panel", charter: "c" } }, f.ctx)).toBe(`started ${id} · Ticket panel as ${made(f).terminal}`);
			}
		}));

	test("a word of the airport is refused as an id with the reason, before anything runs, also when a flight of that name exists already", () =>
		tower(async (f, t) => {
			addFlight(f, "ticket");
			for (const word of PRODUCT_WORDS) {
				await refuses(f, t, "new", { input: { id: word, title: "t", charter: "c" } }, `flight ${word}: ${word} is a word of the airport (tower, airport, flight, controller, ticket): give another name, or leave the name out for a callsign`);
			}
			expect(f.world.calls.filter(call => call[0] === "git" || (call[0] === "hc" && call[1] === "run"))).toEqual([]);
		}));

	test("without an id, a refusal of the place names the callsign that was picked", () =>
		tower(async (f, t) => {
			const nowhere = path.join(f.state, "nowhere");
			await refuses(f, t, "new", { input: { title: "t", charter: "c", repo: nowhere } }, `flight ${BIRDS[0]}-10: ${nowhere} names no folder, or a bare repository`);
		}));

	test("the name of a closed flight of this tower that still holds an open ticket is refused as an id, before anything runs", () =>
		tower(async (f, t) => {
			held(f, t, "sp1/heron-21@t90");
			await refuses(f, t, "new", { input: { id: "heron-21", title: "t", charter: "c" } }, "flight heron-21: a closed flight of this tower had that name and still holds open tickets: give another name, or leave the name out for a callsign");
			expect(f.world.calls.filter(call => call[0] === "git" || (call[0] === "hc" && call[1] === "run"))).toEqual([]);
		}));

	test("without an id, the checks name the new flight, and no callsign is picked before they pass", () =>
		tower(async (f, t) => {
			f.ctx.random = () => {
				throw new Error("picked");
			};
			await refuses(f, t, "new", { input: { title: "", charter: "c" } }, "new flight: title must be one line of 1-80 characters");
			await refuses(f, t, "new", { input: { title: "t", charter: "" } }, "new flight: charter must be 1-8000 characters");
			await refuses(f, t, "new", { input: { title: "t", charter: "c", effort: "x" } }, "new flight: effort must be lo, med or hi");
		}));

	test("when every callsign is taken, new without an id is refused and asks for a name", () =>
		tower(async (f, t) => {
			update(paths(f.state, "sp9"), () => ({ version: 2, space: "sp9", label: "other", folder: f.plain, spaceFolder: f.plain, flights: BIRDS.flatMap(bird => Array.from({ length: 90 }, (_, index) => flight(`${bird}-${index + 10}`))) }));
			await refuses(f, t, "new", unnamed, "every callsign is taken: give the flight a name");
		}));
});

describe("new: the launch", () => {
	test("a flight is launched fresh in a working copy of its repository with the exact hc run, and recorded with its terminal, launch time and copy", () =>
		tower(async (f) => {
			f.clock.now = 5_000_000;
			const out = await runOp("new", { input: { id: "a", title: "Fix it", charter: "Do the thing" } }, f.ctx);
			const address = [...f.world.terminals].find(([, terminal]) => terminal.name === "a-fix-it")![0];
			const [recorded] = flightsOf(f);
			const stored = { id: "a", title: "Fix it", charter: "Do the thing", repo: { key: key(f), label: "alpha", main: f.repo }, terminal: address, launched: 5_000_000, copy: recorded.copy };
			expect(out).toBe(`started a · Fix it as ${address}`);
			expectCopy(f, recorded.copy);
			expect(flightsOf(f)).toEqual([stored]);
			expect(f.world.ran("hc", "run")).toEqual([
				runCall(f, stored, { parent: controllerOf(f, "sp1").terminal, cwd: recorded.copy.path, charter: flightCharter(stored, { tower: "alpha", main: f.repo }) }),
			]);
			expect(f.clock.now).toBe(5_000_000);
		}));

	test("an effort is stored with the flight and picks its launch line: lo and hi look up a role first, med and none run the line of a flight with no effort, and a flight with none stores no field", async () => {
		for (const effort of [undefined, "lo", "med", "hi"] as const) {
			await tower(async (f) => {
				await runOp("new", { input: { id: "a", title: "Fix it", charter: "Do the thing", ...(effort && { effort }) } }, f.ctx);
				const [stored] = flightsOf(f);
				expect(stored.effort).toBe(effort);
				expect(f.world.ran("hc", "run")).toEqual([
					runCall(f, stored, { parent: controllerOf(f, "sp1").terminal, cwd: stored.copy.path, effort, charter: flightCharter(stored, { tower: "alpha", main: f.repo }) }),
				]);
			});
		}
	});

	test("each launch line, run in sh with a stand-in omp on PATH, starts omp on the role when omp's settings name it, and at the thinking level when they do not or the lookup fails", async () => {
		const roles: [string, string, Record<string, string[]>][] = [
			['{\n  "key": "modelRoles",\n  "value": {\n    "smol": "a/small:high",\n    "slow": "a/big:xhigh"\n  }\n}', "both roles", { lo: ["--model=@smol"], hi: ["--model=@slow"] }],
			['{"smoller": "a/b", "slowly": "a/c", "default": "a/d"}', "neither role, only names that begin with them", { lo: ["--thinking=low"], hi: ["--thinking=high"] }],
			["", "nothing", { lo: ["--thinking=low"], hi: ["--thinking=high"] }],
			['{"key":"modelRoles","value":{"smol":"a/b","default":"a/d"}}', "only smol, as omp prints it", { lo: ["--model=@smol"], hi: ["--thinking=high"] }],
			['{"key":"modelRoles","value":{"slow":"a/c","default":"a/d"}}', "only slow, as omp prints it", { lo: ["--thinking=low"], hi: ["--model=@slow"] }],
			["fail", "a failing lookup", { lo: ["--thinking=low"], hi: ["--thinking=high"] }],
		];
		for (const effort of [undefined, "lo", "med", "hi"]) {
			await tower(async (f) => {
				await runOp("new", { input: { id: "a", title: "Fix it", charter: "Do the thing", ...(effort && { effort }) } }, f.ctx);
				const [launch] = f.world.runs();
				const bin = path.join(f.state, "bin");
				fs.mkdirSync(bin);
				const omp = path.join(bin, "omp");
				fs.writeFileSync(omp, '#!/bin/sh\nif [ "$1" = config ]; then [ "$ROLES" = fail ] && exit 1; printf "%s" "$ROLES"; exit 0; fi\nprintf "%s\\0" "$@"\n');
				fs.chmodSync(omp, 0o755);
				for (const [json, label, picked] of roles) {
					const ran = Bun.spawnSync(["sh", "-c", launch.argv[2], ...launch.argv.slice(3)], { cwd: f.repo, env: { PATH: `${bin}:${process.env.PATH}`, ROLES: json } });
					const args = ran.stdout.toString().split("\0").slice(0, -1);
					expect({ label, effort, code: ran.exitCode, before: args.slice(0, args.indexOf("--config")) }).toEqual({ label, effort, code: 0, before: (effort && picked[effort]) || [] });
					expect(args.slice(args.indexOf("--config"))).toEqual(["--config", path.join(f.install, "omp-session", "flight", "flight.yml"), "--system-prompt-template", launch.argv[13], "--extension", path.join(f.install, "omp-session", "shared", "extension.ts"), "--extension", path.join(f.install, "omp-session", "flight", "index.ts"), "--plugin-dir", path.join(f.install, "prompts"), launch.argv[4]]);
				}
			});
		}
	});

	test("each launch line gives the omp it starts that omp's own pid as AIRPORT_PID", () =>
		tower(async (f) => {
			await runOp("new", { input: { id: "a", title: "Fix it", charter: "Do the thing" } }, f.ctx);
			const [launch] = f.world.runs();
			const bin = path.join(f.state, "bin");
			fs.mkdirSync(bin);
			fs.writeFileSync(path.join(bin, "omp"), '#!/bin/sh\nprintf "%s %s" "$$" "$AIRPORT_PID"\n', { mode: 0o755 });
			const ran = Bun.spawnSync(["sh", "-c", launch.argv[2], ...launch.argv.slice(3)], { cwd: f.repo, env: { PATH: `${bin}:${process.env.PATH}` } });
			const [pid, mark] = ran.stdout.toString().split(" ");
			expect([ran.exitCode, mark]).toEqual([0, pid]);
		}));

	test("each launch line gives the omp it starts the flight's title as AIRPORT_FLIGHT_TITLE, so that it can name its session before the tower lists the flight", () =>
		tower(async (f) => {
			await runOp("new", { input: { id: "a", title: "Fix it", charter: "Do the thing" } }, f.ctx);
			const [launch] = f.world.runs();
			const bin = path.join(f.state, "bin");
			fs.mkdirSync(bin);
			fs.writeFileSync(path.join(bin, "omp"), '#!/bin/sh\nprintf "%s" "$AIRPORT_FLIGHT_TITLE"\n', { mode: 0o755 });
			const ran = Bun.spawnSync(["sh", "-c", launch.argv[2], ...launch.argv.slice(3)], { cwd: f.repo, env: { PATH: `${bin}:${process.env.PATH}` } });
			expect([ran.exitCode, ran.stdout.toString()]).toEqual([0, "Fix it"]);
		}));

	test("the terminal is named after the flight's callsign, then its title lower-cased with each run of other characters as one -, cut to 32 characters with the id whole and no - at the end", () =>
		tower(async (f) => {
			const long = `a${"b".repeat(23)}`;
			const flights: [string, string][] = [
				["kestrel-42", "Ticket panel for Herdr"],
				["a", "Fix it!"],
				["b", "***"],
				[long, "Docs"],
				["x", "\u212aelvin \u{1F600} ok"],
				["c", `${"a".repeat(29)} x`],
			];
			for (const [id, title] of flights) await runOp("new", { input: { id, title, charter: "c" } }, f.ctx);
			expect(f.world.runs().map(run => run.name)).toEqual(["kestrel-42-ticket-panel-for-herd", "a-fix-it", "b", `${long}-docs`, "x-kelvin-ok", `c-${"a".repeat(29)}`]);
		}));

	test("the repository's label is no longer part of the terminal's name", () =>
		tower(async (f) => {
			repoAt(path.join(path.dirname(f.repo), "My Repo.js"));
			await runOp("new", { input: { id: "heron-21", title: "Parser", charter: "c", repo: "../My Repo.js" } }, f.ctx);
			expect(f.world.runs()[0].name).toBe("heron-21-parser");
		}));

	test("the charter in the launch is the charter as given, white space around it included", () =>
		tower(async (f) => {
			await runOp("new", { input: { id: "a", title: "Fix it", charter: "\n Do the thing \n" } }, f.ctx);
			expect(f.world.runs()[0].argv[4]).toBe("# Assigned scope: Fix it\n\n\n Do the thing \n");
		}));

	const controllerNot: [string, (f: Fixture) => void][] = [
		["finished", f => f.world.setState(controllerOf(f, "sp1").terminal, "finished")],
		["no longer listed", f => f.world.setState(controllerOf(f, "sp1").terminal, "gone")],
		["not recorded in the store", f => update(paths(f.state, "sp1"), c => ({ ...c!, controller: undefined }))],
	];
	for (const [name, arrange] of controllerNot) {
		test(`neither new nor start passes --parent when the controller's terminal is ${name}`, () =>
			tower(async (f) => {
				// The operations run from another terminal of the workspace, so the controller may go.
				const other = f.world.shell(f.repo);
				f.world.spaces[0].tabs[0].terminals.push(other);
				f.ctx.env = { ...f.ctx.env, HC_TERMINAL_ID: other };
				arrange(f);
				endedFlight(f, "b");
				await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
				await runOp("start", { flight: "b" }, f.ctx);
				expect(f.world.ran("hc", "run")).toHaveLength(2);
				expect(f.world.runs().map(run => run.parent)).toEqual([undefined, undefined]);
			}));
	}

	test("another command's flight of the same id, recorded while the launch ran, ends the new terminal and fails the command", () =>
		tower(async (f) => {
			let recorded = false;
			f.world.before = cmd => {
				if (cmd[1] !== "wait" || recorded) return;
				recorded = true;
				addFlight(f, "a", { title: "the other" });
			};
			expect(await fails(f, "new", { input: { id: "a", title: "t", charter: "c" } })).toBe("flight a exists already");
			const address = launched(f);
			expect(f.world.ran("hc", "kill")).toContainEqual(["hc", "kill", "--json", address]);
			expect(f.world.terminals.get(address)?.state).not.toBe("live");
			expect(flightsOf(f).map(stored => stored.title)).toEqual(["the other"]);
		}));

	test("a flight in another repository than the tower's is launched in a working copy of that repository, with its key, label and main checkout, and the tower's label in its charter", () =>
		tower(async (f) => {
			const beta = repoAt(path.join(path.dirname(f.repo), "beta"));
			await runOp("new", { input: { id: "a", title: "Fix it", charter: "Do the thing", repo: "../beta" } }, f.ctx);
			const [stored] = flightsOf(f);
			expectCopy(f, stored.copy, "beta");
			expect(f.world.ran("hc", "run")).toEqual([
				runCall(f, stored, { parent: controllerOf(f, "sp1").terminal, cwd: stored.copy.path, charter: flightCharter(stored, { tower: "alpha", main: beta }) }),
			]);
		}));

	test("--parent is the controller's terminal while it is live, with an agent showing or not, whichever terminal the operation runs from", () =>
		tower(async (f) => {
			const controller = controllerOf(f, "sp1").terminal;
			const other = f.world.shell(f.repo);
			f.world.spaces[0].tabs[0].terminals.push(other);
			f.ctx.env = { ...f.ctx.env, HC_TERMINAL_ID: other };
			f.world.setState(controller, "live", null);
			endedFlight(f, "b");
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			await runOp("start", { flight: "b" }, f.ctx);
			expect(f.world.runs().map(run => run.parent)).toEqual([controller, controller]);
		}));

	test("a flight another command recorded while the launch was awaited is kept, and the new flight follows the flights the store then has", () =>
		tower(async (f) => {
			addFlight(f, "zeta");
			let added = false;
			f.world.before = cmd => {
				if (cmd[1] !== "wait" || added) return;
				added = true;
				addFlight(f, "b");
			};
			await runOp("new", { input: { id: "c", title: "t", charter: "c" } }, f.ctx);
			expect(flightsOf(f).map(stored => stored.id)).toEqual(["zeta", "b", "c"]);
		}));

	test("another command's flight whose id only begins like the new one does not fail the launch", () =>
		tower(async (f) => {
			let recorded = false;
			f.world.before = cmd => {
				if (cmd[1] !== "wait" || recorded) return;
				recorded = true;
				addFlight(f, "ab");
			};
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			expect(flightsOf(f).map(stored => stored.id)).toEqual(["ab", "a"]);
		}));
});

describe("new: a folder with neither git nor an entry in the places file", () => {
	const input = (over: Partial<NewFlight> = {}): Args => ({ input: { id: "a", title: "Fix it", charter: "Do the thing", ...over } });
	const spellings: [string, (f: Fixture) => string][] = [
		["its path", f => f.plain],
		["a path from the tower's folder", () => "../plain"],
		["a link to it", f => {
			const link = path.join(path.dirname(f.plain), "plain-link");
			fs.symlinkSync(f.plain, link);
			return link;
		}],
	];
	for (const [name, spell] of spellings) {
		test(`a repo that is such a folder, given as ${name}, is refused as plain omp: no flight, no terminal`, () =>
			tower(async (f) => {
				expect(await fails(f, "new", input({ repo: spell(f) }))).toBe(`flight a: ${plainPlaceText(f.userHome, fs.realpathSync(f.plain))}`);
				expect([flightsOf(f), f.world.ran("hc", "run")]).toEqual([[], []]);
			}));
	}

	test("a repo that is a worktree of a bare store is refused as plain omp, not as a bare repository", () =>
		tower(async (f) => {
			const store = path.join(f.userHome, "store.git");
			git(f.userHome, "init", "-q", "--bare", "-b", "main", store);
			git(f.repo, "push", "-q", store, "main");
			const checkout = path.join(f.userHome, "checkout");
			git(store, "worktree", "add", "-q", checkout, "main");

			expect(await fails(f, "new", input({ repo: checkout }))).toBe(`flight a: ${plainPlaceText(f.userHome, fs.realpathSync(checkout))}`);
		}));

	test("the home folder, given as ~, is refused as plain omp", () =>
		tower(async (f) => {
			expect(await fails(f, "new", input({ repo: "~" }))).toBe(`flight a: ${plainPlaceText(f.userHome, f.userHome)}`);
		}));

	for (const [name, home] of [["a tower in the home folder", true], ["a tower in a folder in no repository", false]] as const) {
		for (const repo of [undefined, ""]) {
			test(`${name} that names ${repo === undefined ? "no repo" : "an empty repo"} is refused as plain omp, though its tower exists`, () =>
				tower(
					async (f) => {
						expect(await fails(f, "new", input({ repo }))).toBe(`flight a: ${plainPlaceText(f.userHome, fs.realpathSync(home ? f.userHome : f.plain))}`);
						expect(flightsOf(f)).toEqual([]);
					},
					{ plain: !home, home },
				));
		}
	}
});

describe("new: a place with commands of its own", () => {
	const input = (over: Partial<NewFlight> = {}): Args => ({ input: { id: "a", title: "Fix it", charter: "Do the thing", ...over } });

	/** The fixture's folder in no repository, mapped in the user's places file, with a real shell for its commands. */
	const mapped = (f: Fixture, create: string): void => {
		fs.mkdirSync(path.join(f.userHome, ".airport"), { recursive: true });
		fs.writeFileSync(path.join(f.userHome, ".airport", "places.yml"), Bun.YAML.stringify({ [f.plain]: { create, clean: "true" } }));
		f.ctx.shell = "/bin/sh";
		const scripted = f.ctx.run;
		f.ctx.run = (cmd, options) => (cmd[0] === f.ctx.shell ? spawnRun(cmd, options) : scripted(cmd, options));
	};

	test("a tower in a folder that was in no repository when it was made uses the entry added since: the flight is a repository flight of the place, started in the folder the create command printed", () =>
		tower(
			async (f) => {
				mapped(f, 'd="$AIRPORT_PLACE/../c-$AIRPORT_FLIGHT"; mkdir -p "$d"; echo "$d"');

				const out = await runOp("new", input(), f.ctx);

				const [stored] = flightsOf(f);
				const folder = path.join(path.dirname(fs.realpathSync(f.plain)), "c-a");
				expect(stored.repo).toMatchObject({ key: `place:${fs.realpathSync(f.plain)}` });
				expect(stored.repo.folder).toBeUndefined();
				expect(stored.copy).toMatchObject({ path: folder, branch: "", custom: expect.stringMatching(/^\d{8}-\d{6}$/) });
				expect(f.world.runs()[0].cwd).toBe(folder);
				expect(out).toBe(`started a · Fix it as ${stored.terminal}`);
			},
			{ plain: true },
		));

	test("a create command that fails makes no flight and launches no terminal", () =>
		tower(
			async (f) => {
				mapped(f, "echo no >&2; exit 3");

				await expect(runOp("new", input(), f.ctx)).rejects.toThrow("flight a: could not make its working copy: the create command of");

				expect([flightsOf(f), f.world.ran("hc", "run")]).toEqual([[], []]);
			},
			{ plain: true },
		));
});
