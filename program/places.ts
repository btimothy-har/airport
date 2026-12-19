import * as fs from "node:fs";
import { type Context, folderPlaceKey, repoPath } from "../core/host/run.ts";
import { AirportError } from "../core/store/store.ts";
import { refuseAsAgent } from "./flights/guards.ts";
import { serverPlaceKey } from "./server-store.ts";
import { openProgramStore, type PlaceSettings } from "./store.ts";

const PLACE_USAGE = "place needs set | list | show | remove";
const SET_USAGE =
	"place set [<folder>] [--worktree-folder <dir> | --clear-worktree-folder] [--extra-path <rel>]... [--clear-extra-paths] [--setup-command <cmd> | --clear-setup-command]";

function formatPlaceFields(place: PlaceSettings): string[] {
	const lines: string[] = [];
	if (place.worktree_folder) lines.push(`  worktree folder: ${place.worktree_folder}`);
	if (place.extra_paths.length > 0) lines.push(`  extra paths: ${place.extra_paths.join(", ")}`);
	if (place.setup_command) lines.push(`  setup command: ${place.setup_command}`);
	return lines;
}

interface ParsedSet {
	folder?: string;
	worktreeFolder?: string | null;
	extraPaths?: string[];
	setupCommand?: string | null;
}

function parseSetArgs(args: string[]): ParsedSet {
	let folder: string | undefined;
	let worktreeFolder: string | null | undefined;
	let extraPaths: string[] | undefined;
	let clearExtraPaths = false;
	let setupCommand: string | null | undefined;
	let changed = false;

	const takeValue = (flag: string, i: number): string => {
		if (i + 1 >= args.length) throw new AirportError(`${flag} needs a value`);
		return args[i + 1];
	};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--worktree-folder") {
			if (worktreeFolder === null) throw new AirportError("cannot combine --worktree-folder and --clear-worktree-folder");
			worktreeFolder = takeValue(arg, i++);
			changed = true;
		} else if (arg === "--clear-worktree-folder") {
			if (typeof worktreeFolder === "string") throw new AirportError("cannot combine --worktree-folder and --clear-worktree-folder");
			worktreeFolder = null;
			changed = true;
		} else if (arg === "--extra-path") {
			if (clearExtraPaths) throw new AirportError("cannot combine --extra-path and --clear-extra-paths");
			extraPaths ??= [];
			extraPaths.push(takeValue(arg, i++));
			changed = true;
		} else if (arg === "--clear-extra-paths") {
			if (extraPaths !== undefined) throw new AirportError("cannot combine --extra-path and --clear-extra-paths");
			clearExtraPaths = true;
			changed = true;
		} else if (arg === "--setup-command") {
			if (setupCommand === null) throw new AirportError("cannot combine --setup-command and --clear-setup-command");
			setupCommand = takeValue(arg, i++);
			changed = true;
		} else if (arg === "--clear-setup-command") {
			if (typeof setupCommand === "string") throw new AirportError("cannot combine --setup-command and --clear-setup-command");
			setupCommand = null;
			changed = true;
		} else if (arg.startsWith("-")) {
			throw new AirportError(`unknown option for place set: ${arg}`);
		} else if (folder === undefined) {
			folder = arg;
		} else {
			throw new AirportError(SET_USAGE);
		}
	}

	if (!changed) throw new AirportError(SET_USAGE);
	return {
		folder,
		worktreeFolder,
		extraPaths: clearExtraPaths ? [] : extraPaths,
		setupCommand,
	};
}

export async function runPlace(ctx: Context, cwd: string, rest: string[]): Promise<string> {
	const [sub, ...args] = rest;
	if (!sub) throw new AirportError(PLACE_USAGE);
	if (sub === "set") {
		refuseAsAgent(ctx, "airport place set runs in a terminal of yours, not in a controller's or flight's session");
	} else if (sub === "remove") {
		refuseAsAgent(ctx, "airport place remove runs in a terminal of yours, not in a controller's or flight's session");
	} else if (sub === "list") {
		refuseAsAgent(ctx, "airport place list runs in a terminal of yours, not in a controller's or flight's session");
	} else if (sub === "show") {
		if (ctx.env.AIRPORT_FLIGHT || ctx.env.AIRPORT_ROLE === "flight") {
			throw new AirportError("airport place show runs in a terminal of yours or a controller's session, not in a flight's session");
		}
	} else {
		throw new AirportError(PLACE_USAGE);
	}

	const store = openProgramStore(ctx);
	try {
		if (sub === "list") {
			if (args.length > 0) throw new AirportError("place list takes no arguments");
			const places = await store.listPlaces();
			if (places.length === 0) return "No place settings configured.";
			return places.flatMap(place => [place.folder, ...formatPlaceFields(place)]).join("\n");
		}

		if (sub === "show") {
			if (args.length > 1) throw new AirportError("place show takes at most one folder");
			let folder: string;
			if (args[0] !== undefined) {
				folder = folderPlaceKey(repoPath(args[0], cwd, ctx.userHome));
			} else if (ctx.env.AIRPORT_ROLE === "controller" && ctx.env.AIRPORT_SPACE) {
				const tower = await store.loadTower(ctx.env.AIRPORT_SPACE);
				folder = tower ? serverPlaceKey(tower) : folderPlaceKey(repoPath(".", cwd, ctx.userHome));
			} else {
				folder = folderPlaceKey(repoPath(".", cwd, ctx.userHome));
			}
			const matched = await store.resolvePlace(folder, ctx.env.AIRPORT_SPACE);
			if (!matched) return `No place settings apply to ${folder}.`;
			const header =
				matched.folder === folder
					? `Place settings for ${folder}:`
					: `Place settings for ${folder} (from ${matched.folder}):`;
			return [header, ...formatPlaceFields(matched)].join("\n");
		}

		if (sub === "remove") {
			if (args.length > 1) throw new AirportError("place remove takes at most one folder");
			const folder = folderPlaceKey(repoPath(args[0] ?? ".", cwd, ctx.userHome));
			await store.removePlace(folder);
			return `Removed place settings for ${folder}.`;
		}

		const parsed = parseSetArgs(args);
		const folder = folderPlaceKey(repoPath(parsed.folder ?? ".", cwd, ctx.userHome));
		const existing = (await store.listPlaces()).find(p => p.folder === folder);
		const worktreeFolder =
			parsed.worktreeFolder === undefined
				? (existing?.worktree_folder ?? null)
				: parsed.worktreeFolder === null
					? null
					: folderPlaceKey(repoPath(parsed.worktreeFolder, cwd, ctx.userHome));
		const extraPaths = parsed.extraPaths === undefined ? (existing?.extra_paths ?? []) : parsed.extraPaths;
		const setupCommand = parsed.setupCommand === undefined ? (existing?.setup_command ?? null) : parsed.setupCommand;
		if (!worktreeFolder && extraPaths.length === 0 && !setupCommand) {
			throw new AirportError(`no place settings would remain for ${folder}; use \`airport place remove ${folder}\` to remove them`);
		}
		const saved = await store.setPlace({
			folder,
			worktree_folder: worktreeFolder,
			extra_paths: extraPaths,
			setup_command: setupCommand,
		});
		const lines = [`Saved place settings for ${saved.folder}:`, ...formatPlaceFields(saved)];
		if (!fs.existsSync(saved.folder)) {
			lines.push(`Warning: place folder ${saved.folder} does not exist yet.`);
		}
		if (saved.worktree_folder && !fs.existsSync(saved.worktree_folder)) {
			lines.push(`Warning: worktree folder ${saved.worktree_folder} does not exist yet.`);
		}
		return lines.join("\n");
	} finally {
		store.dispose();
	}
}
