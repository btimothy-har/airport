import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { tryLock } from "../../core/store/store.ts";

const EXTRAS_MANIFEST = "airport-extras.json";
const EXTRAS_LOCK = "airport-extras.lock";
const EXTRAS_LOCK_WAIT_MS = 10_000;
// Longer than a run takes; a lock a killed install left is taken over after it.
const EXTRAS_LOCK_STALE_MS = 60_000;

/** What is laid, as a path below the agent folder: the roster, `<kind>/<name>.md`, and every file of a skill's folder. */
const SHAPE = /^(?:WATCHDOG\.yml|(?:rules|agents|commands)\/[^/]+\.md|skills\/[^/]+\/.+)$/;
const isLaid = (to: string): boolean => SHAPE.test(to) && !to.split("/").some(part => part === "." || part === "..");

const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const hashOf = (data: Buffer): string => crypto.createHash("sha256").update(data).digest("hex");

/** omp's agent folder: `PI_CODING_AGENT_DIR`, else `<HOME>/.omp/agent`; undefined when `env` names neither (never the real home folder behind `env`'s back). */
export function agentFolder(env: NodeJS.ProcessEnv): string | undefined {
	if (env.PI_CODING_AGENT_DIR) return env.PI_CODING_AGENT_DIR;
	return env.HOME ? path.join(env.HOME, ".omp", "agent") : undefined;
}

/** What `layExtras` lays: `from` is the path below `source`, `to` the target below the agent folder; sorted by `to`. A name with a leading dot is never laid. */
export function extraFiles(source: string): { from: string; to: string }[] {
	const found = new Map<string, string>();
	const extras = path.join(source, "extras");
	if (!fs.existsSync(extras)) return [];
	for (const unit of fs.readdirSync(extras, { withFileTypes: true })) {
		if (!unit.isDirectory()) continue;
		// A link has no place below extras/ (a test of the repository holds that), so entries are taken as files or folders.
		for (const entry of fs.readdirSync(path.join(extras, unit.name), { recursive: true, withFileTypes: true })) {
			const from = path.join(entry.parentPath, entry.name);
			const to = path.relative(path.join(extras, unit.name), from).split(path.sep).join("/");
			if (!entry.isFile() || to.split("/").some(part => part.startsWith(".")) || !isLaid(to)) continue;
			const earlier = found.get(to);
			if (earlier) throw new Error(`extras: ${to} is in both ${earlier} and extras/${unit.name}/${to}`);
			found.set(to, `extras/${unit.name}/${to}`);
		}
	}
	return [...found].sort(([a], [b]) => byCode(a, b)).map(([to, from]) => ({ from, to }));
}

/** Every file the airport laid and the hashes it may have, the one it wrote and, while it refreshes, the one it replaces. */
type Entries = Map<string, string[]>;

/** The manifest's entries, and the keys it holds that name no extras file, or why it cannot be read. */
function readManifest(file: string): { entries: Entries; ignored: string[] } | { why: string } {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: new Map(), ignored: [] };
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { why: "it is not valid JSON" };
	}
	if (typeof parsed !== "object" || parsed === null || !("version" in parsed) || parsed.version !== 1) return { why: "its version is not 1" };
	const files = (parsed as Record<string, unknown>).files;
	if (typeof files !== "object" || files === null) return { why: "it has no files map" };
	const entries: Entries = new Map();
	const ignored: string[] = [];
	for (const [key, hashes] of Object.entries(files)) {
		if (isLaid(key)) entries.set(key, hashes as string[]);
		else ignored.push(key);
	}
	return { entries, ignored };
}

/** Replaces `target` with `data` by rename, so nothing reads half a file; the staged file beside it is removed whether the write or the rename failed. */
export function replace(target: string, data: Buffer | string): void {
	const staged = `${target}.new-${process.pid}`;
	try {
		fs.writeFileSync(staged, data);
		fs.renameSync(staged, target);
	} finally {
		fs.rmSync(staged, { force: true });
	}
}

/** Writes the manifest for `entries` unless it holds those bytes already. */
function writeManifest(file: string, entries: Entries): void {
	const text = `${JSON.stringify({ version: 1, files: Object.fromEntries(entries) }, null, 2)}\n`;
	if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) replace(file, text);
}

/**
 * Lays, refreshes and removes the files `extraFiles(source)` lists below `agent`, which are owned through `<agent>/airport-extras.json`,
 * and answers the notes for the install; it never throws. See the rules in docs/refs/layout-install.md: a file the person made is never written or deleted.
 */
export function layExtras(source: string, agent: string, lockWaitMs = EXTRAS_LOCK_WAIT_MS): string[] {
	const notes: string[] = [];
	try {
		const wanted = extraFiles(source);
		if (wanted.length === 0) return ["extras: this airport carries no extras: nothing was laid or removed"];
		fs.mkdirSync(agent, { recursive: true });
		const lock = path.join(agent, EXTRAS_LOCK);
		const deadline = Date.now() + lockWaitMs;
		let release = tryLock(lock, EXTRAS_LOCK_STALE_MS);
		while (!release && Date.now() < deadline) {
			Bun.sleepSync(25);
			release = tryLock(lock, EXTRAS_LOCK_STALE_MS);
		}
		if (!release) return [`extras: another install is laying extras into ${agent}: run the install again when it ends`];
		try {
			run(source, agent, wanted, notes);
		} finally {
			release();
		}
	} catch (error) {
		notes.push(`extras: could not use ${agent}: ${(error as Error).message}: extras were not laid`);
	}
	return notes;
}

function run(source: string, agent: string, wanted: { from: string; to: string }[], notes: string[]): void {
	const manifestFile = path.join(agent, EXTRAS_MANIFEST);
	const read = readManifest(manifestFile);
	if ("why" in read) {
		notes.push(`extras: ${manifestFile} cannot be read (${read.why}): nothing was laid or removed`);
		return;
	}
	const files = read.entries;
	for (const key of read.ignored) notes.push(`extras: ignored ${key} in ${manifestFile}: it is not an extras file`);

	/** What is at `to`: nothing, the file's hash, or `other`. A path is the airport's to touch only when each part of it below the agent folder is a real folder and the last a real file; a link anywhere in it makes it the person's. */
	const look = (to: string): "absent" | "other" | { hash: string } => {
		const parts = to.split("/");
		for (let n = 1; n <= parts.length; n++) {
			const found = fs.lstatSync(path.join(agent, ...parts.slice(0, n)), { throwIfNoEntry: false });
			if (!found) return "absent";
			if (n < parts.length ? !found.isDirectory() : !found.isFile()) return "other";
		}
		return { hash: hashOf(fs.readFileSync(path.join(agent, to))) };
	};
	const counts = { lay: 0, refresh: 0, remove: 0 };
	const yours = (to: string): void => void notes.push(`extras: ${to} is yours: left as it is, the airport's copy is not laid`);
	const changed = (to: string): void => void notes.push(`extras: ${to} was changed by you: left as it is, and no longer the airport's`);
	/** Records the hashes a file may hold, then does the work: a kill in between leaves the file the airport wrote recorded. */
	const record = (to: string, hashes: string[], work: () => void, op: "lay" | "refresh"): void => {
		files.set(to, hashes);
		writeManifest(manifestFile, files);
		try {
			work();
			files.set(to, [hashes[hashes.length - 1]!]);
			counts[op]++;
		} catch (error) {
			notes.push(`extras: could not lay ${to}: ${(error as Error).message}`);
		}
	};

	for (const { from, to } of wanted) {
		const data = fs.readFileSync(path.join(source, from));
		const hash = hashOf(data);
		const target = path.join(agent, to);
		const now = look(to);
		const before = files.get(to) ?? [];
		if (now === "absent") {
			record(to, [...before, hash], () => {
				fs.mkdirSync(path.dirname(target), { recursive: true });
				fs.writeFileSync(target, data);
			}, "lay");
		} else if (typeof now === "object" && before.includes(now.hash)) {
			if (now.hash !== hash) record(to, [now.hash, hash], () => replace(target, data), "refresh");
		} else {
			// A file the manifest records that is no longer what it wrote is the person's now; one it does not record never was.
			if (files.delete(to)) changed(to);
			else yours(to);
		}
	}

	const wantedTargets = new Set(wanted.map(file => file.to));
	for (const to of [...files.keys()].sort(byCode)) {
		if (wantedTargets.has(to)) continue;
		const now = look(to);
		if (typeof now === "object" && files.get(to)!.includes(now.hash)) {
			fs.unlinkSync(path.join(agent, to));
			counts.remove++;
		} else if (now !== "absent") changed(to);
		files.delete(to);
	}
	writeManifest(manifestFile, files);
	if (counts.lay + counts.refresh + counts.remove > 0) notes.push(`Laid extras in ${agent}: ${counts.lay} new, ${counts.refresh} refreshed, ${counts.remove} removed.`);
}
