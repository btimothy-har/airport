/** The one way the airport opens a SQLite store that every controller's omp, every flight's omp and every run of the airport open at once. */
import { Database } from "bun:sqlite";
import { closeSync, openSync } from "node:fs";

const BUSY_TIMEOUT_MS = 5000;
const WAL_ATTEMPTS = 500;
const WAL_RETRY_MS = 10;

export interface StoreSpec {
	/** The file's name in an error: `airport.db`. */
	name: string;
	version: number;
	schema: string;
	fail: (message: string) => Error;
}

export function openStore(file: string, spec: StoreSpec): Database {
	// SQLite gives a new database the process umask, and its -wal and -shm files the database's mode, so the file must
	// already exist as 0600 when the first connection opens it. A missing folder is an error, not something to create.
	try {
		closeSync(openSync(file, "wx", 0o600));
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
	}
	const db = new Database(file, { create: true });
	try {
		// busy_timeout first: several processes may open a fresh file at the same moment.
		db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
		// Connections switching a fresh file to WAL at once can each hold a lock the other needs to upgrade, and SQLite then
		// answers BUSY at once instead of waiting, so retry until the winner is done.
		for (let attempt = 1; ; attempt++) {
			try {
				db.run("PRAGMA journal_mode = WAL");
				break;
			} catch (error) {
				const code = error instanceof Error && "code" in error ? error.code : undefined;
				if (typeof code !== "string" || !code.startsWith("SQLITE_BUSY") || attempt >= WAL_ATTEMPTS) throw error;
				Bun.sleepSync(WAL_RETRY_MS + Math.floor(Math.random() * WAL_RETRY_MS));
			}
		}
		db.transaction(() => {
			const { user_version: version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
			if (version > spec.version) throw spec.fail(`${spec.name} has version ${version}, which this airport does not read (it reads ${spec.version}): restart this session if a newer airport is installed`);
			if (version === spec.version) return;
			if (version !== 0) throw spec.fail(`${spec.name} has version ${version}, which this airport does not read (it reads ${spec.version}): give the airport a state folder of its own`);
			db.run(spec.schema);
			db.run(`PRAGMA user_version = ${spec.version}`);
		}).immediate();
	} catch (error) {
		db.close();
		throw error;
	}
	return db;
}
