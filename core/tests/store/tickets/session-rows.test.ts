import { describe, expect, test, afterEach } from "bun:test";
import { sessionName, sessionPrefix } from "../../../store/tickets/names.ts";
import { cleanup, fresh } from "../../../../testing/ticket-store.ts";

afterEach(cleanup);

describe("sessions", () => {
	test("registers a session with no worktree", () => {
		const store = fresh();
		store.register({ key: "sp1/a", terminal: "t1" });
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: null });
	});

	test("replaces the row of a session that registers again", () => {
		const store = fresh();
		store.register({ key: "sp1/a", terminal: "t1" });
		store.place("sp1/a", "t1", "/wt/a");
		store.register({ key: "sp1/a", terminal: "t1" });
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: null });
		store.place("sp1/a", "t1", "/wt/a");
		store.register({ key: "sp1/a", terminal: "t2" });
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t2", worktree: null });
	});

	test("sets the worktree only when the row is for that terminal", () => {
		const store = fresh();
		store.register({ key: "sp1/a", terminal: "t1" });
		store.place("sp1/a", "t2", "/wt/other");
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: null });
		store.place("sp1/a", "t1", "/wt/a");
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: "/wt/a" });
		store.place("sp1/a", "t2", "/wt/other");
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: "/wt/a" });
	});

	test("does nothing when the key has no row", () => {
		const store = fresh();
		store.register({ key: "sp1/a", terminal: "t1" });
		store.place("sp1/b", "t1", "/wt/b");
		expect(store.sessionRow("sp1/b")).toBeUndefined();
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: null });
	});

	test("finds no session for a key that never registered", () => {
		const store = fresh();
		expect(store.sessionRow("sp1/a")).toBeUndefined();
	});

	test("leaves the row of another session as it was when a session registers", () => {
		const store = fresh();
		store.register({ key: "sp1/a", terminal: "t1" });
		store.place("sp1/a", "t1", "/wt/a");
		store.register({ key: "sp1/b", terminal: "t2" });
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: "/wt/a" });
	});

	test("keeps the row of another key that has the same terminal", () => {
		const store = fresh();
		store.register({ key: "sp1/a", terminal: "t1" });
		store.register({ key: "sp1/b", terminal: "t1" });
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: null });
	});

	test("sets the worktree again when the same terminal places it a second time", () => {
		const store = fresh();
		store.register({ key: "sp1/a", terminal: "t1" });
		store.place("sp1/a", "t1", "/wt/a");
		store.place("sp1/a", "t1", "/wt/b");
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: "/wt/b" });
	});

	test("takes keys and terminals as plain text", () => {
		const store = fresh();
		store.register({ key: "sp1/a", terminal: "t1" });
		for (const key of ["SP1/A", "sp1/", "sp1/%", "sp1/_"]) expect(store.sessionRow(key)).toBeUndefined();
		store.place("SP1/A", "t1", "/wt/other");
		store.place("sp1/a", "T1", "/wt/other");
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: null });
	});

	test("records the omp session id of a row for its own terminal only, and a row without one has no omp property", () => {
		const store = fresh();
		store.register({ key: "sp1/a", terminal: "t1" });
		expect(store.sessionRow("sp1/a")).not.toHaveProperty("omp");
		store.identify("sp1/a", "t2", "omp-other");
		store.identify("sp1/b", "t1", "omp-missing");
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: null });
		expect(store.sessionRow("sp1/b")).toBeUndefined();
		store.identify("sp1/a", "t1", "omp-1");
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: null, omp: "omp-1" });
		store.identify("sp1/a", "t1", "omp-2");
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: null, omp: "omp-2" });
	});

	test("clears the omp session id when a session registers again, and keeps it through a placement", () => {
		const store = fresh();
		store.register({ key: "sp1/a", terminal: "t1" });
		store.identify("sp1/a", "t1", "omp-1");
		store.place("sp1/a", "t1", "/wt/a");
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: "/wt/a", omp: "omp-1" });
		store.register({ key: "sp1/a", terminal: "t1" });
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: null });
	});

	test("lists the rows whose key starts with the prefix, newest registered first, a re-registered key moving to the front and a row with no omp session id having no omp property", () => {
		const store = fresh();
		const prefix = sessionPrefix("sp1", "fix_build");
		store.register({ key: sessionName("sp1", "fix_build", "t1"), terminal: "t1" });
		store.register({ key: sessionName("sp1", "fixXbuild", "t5"), terminal: "t5" });
		store.register({ key: sessionName("sp2", "fix_build", "t6"), terminal: "t6" });
		store.register({ key: sessionName("sp1", "fix_build", "t2"), terminal: "t2" });
		store.register({ key: sessionName("sp1", "fix_build", "t3"), terminal: "t3" });
		store.place(sessionName("sp1", "fix_build", "t2"), "t2", "/wt/a");
		store.identify(sessionName("sp1", "fix_build", "t2"), "t2", "omp-2");
		expect(store.sessionRows(prefix)).toEqual([
			{ key: "sp1/fix_build@t3", terminal: "t3", worktree: null },
			{ key: "sp1/fix_build@t2", terminal: "t2", worktree: "/wt/a", omp: "omp-2" },
			{ key: "sp1/fix_build@t1", terminal: "t1", worktree: null },
		]);
		expect(store.sessionRows(prefix)[0]).not.toHaveProperty("omp");
		store.register({ key: sessionName("sp1", "fix_build", "t1"), terminal: "t1" });
		expect(store.sessionRows(prefix).map((row) => row.key)).toEqual(["sp1/fix_build@t1", "sp1/fix_build@t3", "sp1/fix_build@t2"]);
		expect(store.sessionRows(sessionPrefix("sp1", "fixXbuild")).map((row) => row.key)).toEqual(["sp1/fixXbuild@t5"]);
		expect(store.sessionRows(sessionPrefix("sp1", "other"))).toEqual([]);
	});

	test("forgets the rows whose key starts with the prefix and no others, `_` in the prefix matching only itself", () => {
		const store = fresh();
		const prefix = sessionPrefix("sp1", "fix_build");
		for (const [space, flight, terminal] of [["sp1", "fix_build", "t1"], ["sp1", "fix_build", "t2"], ["sp1", "fixXbuild", "t5"], ["sp1", "other", "t7"], ["sp2", "fix_build", "t6"]] as const) {
			store.register({ key: sessionName(space, flight, terminal), terminal });
		}
		store.forgetSessions(prefix);
		expect(store.sessionRows(prefix)).toEqual([]);
		expect(store.sessionRow(sessionName("sp1", "fix_build", "t1"))).toBeUndefined();
		expect(store.sessionRows("sp1/").map((row) => row.key)).toEqual(["sp1/other@t7", "sp1/fixXbuild@t5"]);
		expect(store.sessionRows("sp2/").map((row) => row.key)).toEqual(["sp2/fix_build@t6"]);
		store.forgetSessions(sessionPrefix("sp1", "none"));
		expect(store.sessionRows("sp1/")).toHaveLength(2);
	});
});
