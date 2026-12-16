import * as fs from "node:fs";
import * as path from "node:path";
import { type Context, real } from "../../core/host/run.ts";

interface Chooser { title: string; start: (dir: string, ctx: Context) => { cmd: string[]; env: Record<string, string> }; chosen: (dir: string, cwd: string, run: Context["run"]) => Promise<string> }

/** The first line of a file a chooser wrote; empty when it wrote none. */
const answer = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n")[0].trim() : "");

/** A TOML value on one line: a keymap holds tables, lists, strings, numbers and booleans. */
const toml = (value: unknown): string =>
	Array.isArray(value)
		? `[${value.map(toml).join(", ")}]`
		: value !== null && typeof value === "object"
			? `{ ${Object.entries(value).map(([key, each]) => `${JSON.stringify(key)} = ${toml(each)}`).join(", ")} }`
			: JSON.stringify(value);

// The keys the yazi chooser's title promises. A person's own keymap can give them another meaning (seen: Enter bound to `noop`).
const YAZI_KEYS = [{ on: "<Enter>", run: "open" }, { on: "q", run: "quit" }, { on: "Q", run: "quit --no-cwd-file" }];

/** A yazi config folder for one chooser, in `dir`: the person's own entries, and their keymap with the chooser's keys put first. */
function yaziConfig(dir: string, ctx: Context): string {
	const theirs = ctx.env.YAZI_CONFIG_HOME || path.join(ctx.env.XDG_CONFIG_HOME || path.join(ctx.userHome, ".config"), "yazi");
	const config = path.join(dir, "yazi");
	fs.mkdirSync(config);
	let keymap: Record<string, { prepend_keymap?: unknown } | undefined> = {};
	if (fs.existsSync(theirs)) {
		for (const entry of fs.readdirSync(theirs)) {
			if (entry !== "keymap.toml") fs.symlinkSync(path.join(theirs, entry), path.join(config, entry));
		}
		try {
			keymap = Bun.TOML.parse(fs.readFileSync(path.join(theirs, "keymap.toml"), "utf8")) as typeof keymap;
		} catch {
			// No keymap of their own, or one that cannot be read: the chooser's keys alone.
		}
	}
	const own = keymap.mgr?.prepend_keymap;
	keymap.mgr = { ...keymap.mgr, prepend_keymap: [...YAZI_KEYS, ...(Array.isArray(own) ? own : [])] };
	fs.writeFileSync(path.join(config, "keymap.toml"), Object.entries(keymap).map(([section, table]) => `${JSON.stringify(section)} = ${toml(table)}\n`).join(""));
	return config;
}

// How each chooser is started with files of its own in `dir`, and the folder its files name. `title` is its terminal's
// name, which Herdr shows over it: the keys that choose, in the letters hc allows a name.
export const CHOOSERS: Record<string, Chooser | undefined> = {
	// Enter writes the highlighted entry to `picked` and quits; q writes the folder yazi is in to `folder`; Q writes neither.
	yazi: {
		title: "enter-picks_shift-q-cancels",
		start: (dir, ctx) => ({ cmd: ["yazi", "--chooser-file", path.join(dir, "picked"), "--cwd-file", path.join(dir, "folder")], env: { YAZI_CONFIG_HOME: yaziConfig(dir, ctx) } }),
		chosen: async dir => {
			const picked = answer(path.join(dir, "picked"));
			if (!picked) return answer(path.join(dir, "folder"));
			return fs.statSync(picked, { throwIfNoEntry: false })?.isDirectory() ? picked : path.dirname(picked);
		},
	},
	// lazygit writes the folder it is in however it is quit. It works from the top of the repository it was started in
	// (a workspace can be a folder inside one), so ending there is no choice.
	lazygit: {
		title: "ctrl-r-picks-repo_q-opens-it",
		start: dir => ({ cmd: ["lazygit"], env: { LAZYGIT_NEW_DIR_FILE: path.join(dir, "folder") } }),
		chosen: async (dir, cwd, run) => {
			const folder = answer(path.join(dir, "folder"));
			if (!folder) return "";
			const top = await run(["git", "-C", cwd, "rev-parse", "--show-toplevel"]);
			return real(folder) === real(top.code === 0 ? top.stdout.trim() : cwd) ? "" : folder;
		},
	},
};
