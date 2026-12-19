import * as fs from "node:fs";
import * as path from "node:path";
import { AirportError } from "../store/store.ts";

/** The two shell commands the user's `~/.airport/places.yml` gives a place: one makes a flight's working copy, one removes it. */
export interface Commands { create: string; clean: string }

const real = (target: string): string => (fs.existsSync(target) ? fs.realpathSync(target) : target);

/**
 * The commands of the entry for `dir`, or for the nearest folder above it. The file maps folders (`~` is the user's home) to
 * `{ create, clean }`. A missing file means no entries; one that cannot be read or parsed is an error naming it.
 */
export function commandsFor(userHome: string, dir: string): Commands | undefined {
	const file = path.join(userHome, ".airport", "places.yml");
	if (!fs.existsSync(file)) return undefined;
	let entries: unknown;
	try {
		entries = Bun.YAML.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		throw new AirportError(`${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (entries === null || entries === undefined) return undefined;
	if (typeof entries !== "object" || Array.isArray(entries)) throw new AirportError(`${file} must map a folder to its create and clean commands`);
	let best: { folder: string; commands: Commands } | undefined;
	for (const [name, entry] of Object.entries(entries)) {
		const { create, clean } = (entry ?? {}) as Record<string, unknown>;
		if (typeof create !== "string" || typeof clean !== "string") throw new AirportError(`${file}: ${name} needs a create and a clean command, each a string`);
		const folder = real(path.resolve(userHome, name.replace(/^~(?=$|\/)/, userHome)));
		const inside = dir === folder || dir.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep);
		if (inside && (!best || folder.length > best.folder.length)) best = { folder, commands: { create, clean } };
	}
	return best?.commands;
}

/** What the airport says of a folder with neither a git checkout nor an entry in the places file: it is plain omp, and how to make it an airport. */
export const plainPlaceText = (userHome: string, folder: string): string =>
	`${folder} is plain omp, not an airport: it is not in a git repository with a main checkout and has no entry in ${path.join(userHome, ".airport", "places.yml")}. Put it in a git repository, or add an entry for it to that file, to make it one.`;

/** In server mode, a plain folder needs a Git repository with a main checkout to become an airport. */
export const serverPlainPlaceText = (folder: string): string =>
	`${folder} is plain omp, not an airport: it is not in a git repository with a main checkout. Put it in a git repository to make it one.`;
