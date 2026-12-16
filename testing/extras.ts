import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Writes `files` (path below `root` → content) into `root`. */
export function put(root: string, files: Record<string, string>): string {
	for (const [file, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), content);
	}
	return root;
}

/** A product root's extras: what lays, and what only sits in the folders beside it. */
export const FIXTURE: Record<string, string> = {
	"extras/a/skills/s/SKILL.md": "S1",
	"extras/a/skills/s/refs/x.md": "X1",
	"extras/a/skills/s/.DS_Store": "d",
	"extras/a/skills/loose.md": "l",
	"extras/a/README.md": "r",
	"extras/a/package.json": "{}",
	"extras/a/a.test.ts": "t",
	"extras/b/rules/r.md": "R1",
	"extras/b/rules/notes.txt": "n",
	"extras/b/rules/sub/deep.md": "m",
	"extras/b/rules/.hidden.md": "h",
	"extras/b/agents/g.md": "G1",
	"extras/b/commands/c.md": "C1",
	"extras/w/WATCHDOG.yml": "W1",
	"extras/w/install.ts": "i",
};

/** What `FIXTURE` lays: target → content. */
export const LAID: Record<string, string> = {
	"WATCHDOG.yml": "W1",
	"agents/g.md": "G1",
	"commands/c.md": "C1",
	"rules/r.md": "R1",
	"skills/s/SKILL.md": "S1",
	"skills/s/refs/x.md": "X1",
};

/** Temp folders a test file makes (`clean` goes in its `afterEach`), and `world`: a product root holding `files` and an empty agent folder inside a root of its own. */
export function scratchFolders(): { make: () => string; clean: () => void; world: (files?: Record<string, string>) => { source: string; agent: string } } {
	const made: string[] = [];
	const make = (): string => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "extras-")));
		made.push(dir);
		return dir;
	};
	return {
		make,
		clean: () => {
			for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
		},
		world: (files = FIXTURE) => ({ source: put(make(), files), agent: path.join(make(), "agent") }),
	};
}

export const sha = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

export const read = (root: string, file: string): string => fs.readFileSync(path.join(root, file), "utf8");

/** The manifest an install of `laid` writes, less the targets in `except`. */
export const manifestFor = (laid: Record<string, string>, except: string[] = []): { version: number; files: Record<string, string[]> } => ({
	version: 1,
	files: Object.fromEntries(Object.entries(laid).filter(([to]) => !except.includes(to)).map(([to, content]) => [to, [sha(content)]])),
});

export const manifestOf = (agent: string): { version: number; files: Record<string, unknown> } => JSON.parse(read(agent, "airport-extras.json"));

/** Makes every file below `root` old, so that a rewrite shows in its mtime. */
export function age(root: string): void {
	for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
		if (entry.isFile()) fs.utimesSync(path.join(entry.parentPath, entry.name), 1e9, 1e9);
	}
}

/** Every path below `root` with what is there: content and mtime of a file, target of a link, `dir` for a folder. */
export function snapshot(root: string): Record<string, string> {
	const seen: Record<string, string> = {};
	for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
		const file = path.join(entry.parentPath, entry.name);
		const stat = fs.lstatSync(file);
		seen[path.relative(root, file)] = stat.isSymbolicLink() ? `link ${fs.readlinkSync(file)}` : stat.isDirectory() ? "dir" : `${fs.readFileSync(file, "utf8")} @${stat.mtimeMs}`;
	}
	return seen;
}

/** The files (no folders) below `root`, sorted. */
export const filesIn = (root: string): string[] => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => !entry.isDirectory()).map(entry => path.relative(root, path.join(entry.parentPath, entry.name))).sort();

export const yours = (at: string): string => `extras: ${at} is yours: left as it is, the airport's copy is not laid`;
export const changed = (at: string): string => `extras: ${at} was changed by you: left as it is, and no longer the airport's`;
export const laidLine = (agent: string, counts: { added?: number; refreshed?: number; removed?: number }): string => `Laid extras in ${agent}: ${counts.added ?? 0} new, ${counts.refreshed ?? 0} refreshed, ${counts.removed ?? 0} removed.`;
