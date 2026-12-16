import type { Shared } from "./shared.ts";
import type { Tickets } from "./types.ts";

export function sessionRowOps({ db }: Shared): Pick<Tickets, "register" | "place" | "identify" | "sessionRow" | "sessionRows" | "forgetSessions"> {
	return {
		register({ key, terminal }) {
			db.query("INSERT OR REPLACE INTO sessions (key, terminal, worktree) VALUES (?, ?, NULL)").run(key, terminal);
		},

		place(key, terminal, worktree) {
			db.query("UPDATE sessions SET worktree = ? WHERE key = ? AND terminal = ?").run(worktree, key, terminal);
		},

		identify(key, terminal, omp) {
			db.query("UPDATE sessions SET omp = ? WHERE key = ? AND terminal = ?").run(omp, key, terminal);
		},

		sessionRow(key) {
			const row = db.query<{ key: string; terminal: string; worktree: string | null; omp: string | null }, [string]>("SELECT key, terminal, worktree, omp FROM sessions WHERE key = ?").get(key);
			if (!row) return undefined;
			const { omp, ...rest } = row;
			return omp === null ? rest : { ...rest, omp };
		},

		sessionRows(prefix) {
			return db
				.query<{ key: string; terminal: string; worktree: string | null; omp: string | null }, [string]>("SELECT key, terminal, worktree, omp FROM sessions WHERE instr(key, ?) = 1 ORDER BY rowid DESC")
				.all(prefix)
				.map(({ omp, ...rest }) => (omp === null ? rest : { ...rest, omp }));
		},

		forgetSessions(prefix) {
			db.query("DELETE FROM sessions WHERE instr(key, ?) = 1").run(prefix);
		},
	};
}
