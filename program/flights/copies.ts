import * as fs from "node:fs";
import * as path from "node:path";
import { type Context, real } from "../../core/host/run.ts";
import { AirportError, type Repo, type WorkingCopy, type WorkingCopyKind } from "../../core/store/store.ts";
import { type Commands, commandsFor } from "../../core/host/places.ts";
import { promptLine, scrub } from "../../core/format/text.ts";
import type { PlaceSettings } from "../store.ts";

const NET_MS = 120_000;
const TREE_MS = 600_000;
/** How long a patch a close saved is kept: the next close in the same place deletes the older ones. */
const PATCH_DAYS = 30;

type Git = (args: string[], timeoutMs?: number, env?: Record<string, string>) => Promise<{ code: number; stdout: string; stderr: string }>;
/** Git's English words, whatever the person's locale. */
const gitAt = (ctx: Context, dir: string): Git => (args, timeoutMs, env) => ctx.run(["git", "-C", dir, ...args], { env: { LC_ALL: "C", ...env }, ...(timeoutMs !== undefined && { timeoutMs }) });

/** The line of what a command printed that says what failed (git's `fatal:` or `error:`, else the first), as a terminal may show it, cut to 200 characters. */
const firstLine = (text: string): string => {
	const lines = text.trim().split("\n");
	return scrub(lines.find(line => /^(fatal|error):/.test(line)) ?? lines[0] ?? "").slice(0, 200);
};

const stampOf = (ms: number): string => {
	const at = new Date(ms);
	const two = (value: number): string => String(value).padStart(2, "0");
	return `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`;
};

/** The ref a copy is cut from: origin's default branch after fetching it, or with no origin the local main or master, with no network. */
async function startPoint(ctx: Context, git: Git, place: Repo): Promise<string> {
	if ((await git(["remote", "get-url", "origin"])).code !== 0) {
		for (const name of ["main", "master"]) if ((await git(["show-ref", "--verify", "--quiet", `refs/heads/${name}`])).code === 0) return `refs/heads/${name}`;
		throw new AirportError(`${place.main} has no origin and no local main or master branch to start from`);
	}
	let branch = (await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).stdout.trim().replace(/^origin\//, "");
	// A ssh origin must fail rather than ask for a password in the controller's terminal.
	const quiet = { GIT_SSH_COMMAND: `${ctx.env.GIT_SSH_COMMAND ?? process.env.GIT_SSH_COMMAND ?? "ssh"} -o BatchMode=yes` };
	if (!branch) {
		const asked = await git(["ls-remote", "--symref", "origin", "HEAD"], NET_MS, quiet);
		if (asked.code !== 0) throw new AirportError(`git ls-remote --symref origin HEAD failed: ${firstLine(asked.stderr)}`);
		branch = asked.stdout.match(/^ref: refs\/heads\/(.+)\tHEAD$/m)?.[1] ?? "";
		if (!branch) throw new AirportError("origin has no default branch to start from");
	}
	// The refspec names the ref, so a single-branch clone gets it too.
	const refspec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
	const fetched = await git(["fetch", "origin", refspec], NET_MS, quiet);
	if (fetched.code !== 0) throw new AirportError(`git fetch origin ${refspec} failed: ${firstLine(fetched.stderr)}`);
	return `refs/remotes/origin/${branch}`;
}

/** The folder name under the airport's root for `place`: its own name, made safe for a path. */
const folderName = (place: Repo): string => place.label.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "") || "place";

/** The first line of a command's output, its standard output before its error output. */
const outputLine = (done: { stdout: string; stderr: string }): string => firstLine(done.stdout.trim() ? done.stdout : done.stderr);

/** Makes the copy with the place's own create command: its last output line is the folder the flight starts in. */
async function makeCustom(ctx: Context, place: Repo, flight: string, commands: Commands): Promise<WorkingCopy> {
	const stamp = stampOf(ctx.now());
	const done = await ctx.run([ctx.shell, "-c", commands.create], { cwd: place.main, env: { AIRPORT_FLIGHT: flight, AIRPORT_STAMP: stamp, AIRPORT_PLACE: place.main }, timeoutMs: TREE_MS });
	if (done.code !== 0) throw new AirportError(`the create command of ${place.main} failed (exit ${done.code}): ${outputLine(done)}`);
	const last = done.stdout.trim().split("\n").pop() ?? "";
	if (last === "") throw new AirportError(`the create command of ${place.main} printed no folder`);
	const folder = path.resolve(place.main, last);
	if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new AirportError(`the create command of ${place.main} printed ${scrub(last)}, which is not a folder`);
	return { path: real(folder), branch: "", base: "", custom: stamp };
}

export interface ServerCopyOptions {
	towerDir: string;
	place: PlaceSettings | null;
}

/** Relative POSIX path of `target` strictly inside `root`, or `""` when equal or outside. */
export function subfolderOf(root: string, target: string): string {
	const rel = path.relative(real(root), real(target));
	if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return "";
	return rel.split(path.sep).join("/");
}

/** Detects whether `towerDir` is a sparse (partial) or full checkout; fails closed on Git errors. */
async function checkoutKind(ctx: Context, towerDir: string): Promise<WorkingCopyKind> {
	const res = await gitAt(ctx, towerDir)(["config", "--bool", "--get", "core.sparseCheckout"]);
	if (res.code === 0 && res.stdout.trim() === "true") return "partial";
	if (res.code === 1 || (res.code === 0 && res.stdout.trim() === "false")) return "full";
	throw new AirportError(`git cannot read core.sparseCheckout in ${towerDir}: ${promptLine(firstLine(res.stderr || res.stdout))}`);
}

async function makeGitWorktree(ctx: Context, place: Repo): Promise<{ path: string; branch: string; base: string }> {
	const git = gitAt(ctx, place.main);
	const base = await startPoint(ctx, git, place);
	const dir = path.join(ctx.userHome, ".airport", "wt", folderName(place));
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const timestamp = stampOf(ctx.now());
	for (;;) {
		const stamp = `${timestamp}-${crypto.randomUUID()}`;
		const folder = path.join(dir, stamp);
		const branch = `wt/${stamp}`;
		// Not recursive: the folder's creation is the claim, and only one of two copies made at once gets it.
		if (fs.existsSync(`${folder}.patch`)) continue;
		try {
			fs.mkdirSync(folder);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw error;
		}
		if ((await git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0) {
			fs.rmdirSync(folder);
			continue;
		}
		// --no-track: a branch that tracked the default branch could be pushed onto it by `push.default=upstream`.
		const added = await git(["worktree", "add", "--no-track", "-b", branch, folder, base], TREE_MS);
		if (added.code !== 0) {
			// A hook that fails leaves the worktree registered; nothing but this call has touched it.
			await git(["worktree", "remove", "--force", folder], TREE_MS);
			fs.rmSync(folder, { recursive: true, force: true });
			throw new AirportError(`git worktree add ${folder} failed: ${firstLine(added.stderr)}`);
		}
		return { path: folder, branch, base };
	}
}

/** Server-mode copies use `makeGitWorktree` for plain full checkouts; other copies create `wt/<stamp>` last without hooks. */
async function makeServerCopy(ctx: Context, place: Repo, flight: string, server: ServerCopyOptions): Promise<WorkingCopy> {
	const git = gitAt(ctx, place.main);
	const rel = subfolderOf(place.main, server.towerDir);
	const kind = await checkoutKind(ctx, server.towerDir);
	if (kind === "full" && !server.place) {
		const made = await makeGitWorktree(ctx, place);
		const hasSub = rel !== "" && fs.existsSync(path.join(made.path, rel)) && fs.statSync(path.join(made.path, rel)).isDirectory();
		return { kind: "full", path: real(made.path), branch: made.branch, base: made.base, ...(hasSub ? { subfolder: rel } : {}) };
	}
	const extra = server.place?.extra_paths ?? [];
	const sparsePaths = [...new Set([...(rel ? [rel] : []), ...extra])];
	if (kind === "partial" && sparsePaths.length === 0) {
		throw new AirportError("this repository has a sparse checkout: open the tower in a subfolder, or set --extra-path for this place");
	}
	if (kind === "partial") {
		const wtCfg = await gitAt(ctx, server.towerDir)(["config", "--bool", "--get", "extensions.worktreeConfig"]);
		if (wtCfg.code !== 0 || wtCfg.stdout.trim() !== "true") {
			throw new AirportError(
				`this repository's sparse checkout does not have extensions.worktreeConfig enabled; run \`git -C "${place.main}" config extensions.worktreeConfig true\` once so partial copies do not modify shared git config`,
			);
		}
	}
	const base = await startPoint(ctx, git, place);
	const patchDir = path.join(ctx.userHome, ".airport", "wt", folderName(place));
	const dir = server.place?.worktree_folder ?? patchDir;
	try {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? String(error);
		if (server.place?.worktree_folder) {
			throw new AirportError(`cannot use worktree_folder ${dir} from place settings: ${code}`);
		}
		throw new AirportError(`cannot create working copy folder ${dir}: ${code}`);
	}
	const realDir = real(dir);
	const timestamp = stampOf(ctx.now());
	for (;;) {
		const stamp = `${timestamp}-${crypto.randomUUID()}`;
		const folder = path.join(realDir, stamp);
		const branch = `wt/${stamp}`;
		if (fs.existsSync(path.join(patchDir, `${stamp}.patch`))) continue;
		try {
			fs.mkdirSync(folder);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EEXIST") continue;
			if (server.place?.worktree_folder) {
				throw new AirportError(`cannot use worktree_folder ${dir} from place settings: ${code ?? String(error)}`);
			}
			throw new AirportError(`cannot create working copy folder ${folder}: ${code ?? String(error)}`);
		}
		if ((await git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0) {
			fs.rmdirSync(folder);
			continue;
		}
		const inside = gitAt(ctx, folder);
		const rollback = async (addedWorktree: boolean): Promise<string> => {
			const left: string[] = [];
			if (addedWorktree) {
				try {
					await inside(["fsmonitor--daemon", "stop"], TREE_MS);
				} catch {
					// Best-effort watcher stop; original error always wins.
				}
				try {
					const rm = await git(["worktree", "remove", "--force", folder], TREE_MS);
					if (rm.code !== 0) left.push("worktree registration");
				} catch {
					left.push("worktree registration");
				}
			}
			try {
				fs.rmSync(folder, { recursive: true, force: true });
			} catch {
				// Checked via existsSync below.
			}
			if (fs.existsSync(folder)) left.push(`folder ${folder}`);
			return left.length > 0 ? ` (clean-up left ${left.join(" and ")})` : "";
		};
		const added = await git(["worktree", "add", "--detach", "--no-checkout", folder, base], TREE_MS);
		if (added.code !== 0) {
			const note = await rollback(false);
			const hint = server.place?.worktree_folder
				? ""
				: `; if this repository restricts where worktrees live, ask the user to run \`airport place set "${server.towerDir}" --worktree-folder <dir>\` in a terminal of their own`;
			throw new AirportError(`git worktree add ${folder} failed: ${promptLine(firstLine(added.stderr))}${hint}${note}`);
		}
		if (kind === "partial") {
			const sparse = await inside(["sparse-checkout", "set", "--cone", "--", ...sparsePaths], TREE_MS);
			if (sparse.code !== 0) {
				const note = await rollback(true);
				throw new AirportError(`git sparse-checkout set failed: ${promptLine(firstLine(sparse.stderr))}${note}`);
			}
		}
		const checked = await inside(["checkout", "HEAD"], TREE_MS);
		if (checked.code !== 0) {
			const note = await rollback(true);
			throw new AirportError(`git checkout HEAD failed: ${promptLine(firstLine(checked.stderr))}${note}`);
		}
		const hasSub = rel !== "" && fs.existsSync(path.join(folder, rel)) && fs.statSync(path.join(folder, rel)).isDirectory();
		if (kind === "partial" && rel !== "" && !hasSub) {
			const note = await rollback(true);
			throw new AirportError(`folder ${rel} does not exist on ${base}${note}`);
		}
		if (server.place?.setup_command) {
			const workDir = hasSub ? path.join(folder, rel) : folder;
			const done = await ctx.run([ctx.shell, "-c", server.place.setup_command], {
				cwd: folder,
				env: {
					AIRPORT_COPY: folder,
					AIRPORT_WORK_DIR: workDir,
					AIRPORT_SUBFOLDER: rel,
					AIRPORT_FLIGHT: flight,
					AIRPORT_BRANCH: branch,
					AIRPORT_PLACE: server.towerDir,
				},
				timeoutMs: TREE_MS,
			});
			if (done.code !== 0) {
				const note = await rollback(true);
				// Sanitize with promptLine so setup command output cannot inject control characters or <hc>/<system-…> tags into a controller's model.
				const detail = promptLine(outputLine(done)).slice(0, 200);
				throw new AirportError(`the setup command failed (exit ${done.code})${detail ? `: ${detail}` : ""}${note}`);
			}
		}
		// Create the branch last, atomically (create-only) and without running checkout hooks so a failing hook cannot leave an orphan branch.
		const head = await inside(["rev-parse", "HEAD"], TREE_MS);
		if (head.code !== 0) {
			const note = await rollback(true);
			throw new AirportError(`git rev-parse HEAD failed: ${promptLine(firstLine(head.stderr))}${note}`);
		}
		const sym = await inside(["symbolic-ref", "HEAD", `refs/heads/${branch}`], TREE_MS);
		if (sym.code !== 0) {
			const note = await rollback(true);
			throw new AirportError(`git symbolic-ref HEAD failed: ${promptLine(firstLine(sym.stderr))}${note}`);
		}
		const upd = await inside(["update-ref", `refs/heads/${branch}`, head.stdout.trim(), ""], TREE_MS);
		if (upd.code !== 0) {
			const note = await rollback(true);
			throw new AirportError(`git update-ref ${branch} failed: ${promptLine(firstLine(upd.stderr))}${note}`);
		}
		return { kind, path: folder, branch, base, ...(hasSub ? { subfolder: rel } : {}) };
	}
}

/**
 * Makes a Git working copy at `<userHome>/.airport/wt/<place's name>/<stamp>` on `wt/<stamp>`, cut from the current base.
 * The stamp pairs the local timestamp with a UUID; a taken name retries with a fresh suffix under the same timestamp.
 */
export async function makeCopy(ctx: Context, place: Repo, flight: string, server?: ServerCopyOptions): Promise<WorkingCopy> {
	if (server) return makeServerCopy(ctx, place, flight, server);
	const custom = commandsFor(ctx.userHome, real(place.main));
	if (custom) return makeCustom(ctx, place, flight, custom);
	return makeGitWorktree(ctx, place);
}

/**
 * Removes a flight's working copy after saving what exists nowhere else: its uncommitted and new files as a `.patch` file (none when
 * there are none), and for a git copy a branch at its head when that is on none. Ignored files are not saved: the answer counts them. The
 * branches stay. A place with commands of its own has its copy removed by its clean command, which runs only once the patch is saved,
 * so a folder in no git work tree stays. Answers a line for `close` and whether the copy stays: a copy that cannot be saved or that
 * cannot be removed stays, and the line says why. Whatever the outcome, patches older than `PATCH_DAYS` in the place's folder are deleted afterwards.
 */
export async function removeCopy(ctx: Context, place: Repo, copy: WorkingCopy): Promise<{ line: string; kept: boolean }> {
	// What made the copy decides how it goes, not the places file as it is now: a copy a command made is never removed by git.
	const patchDir = path.join(ctx.userHome, ".airport", "wt", folderName(place));
	const done = await saveAndRemove(ctx, place, copy, patchDir);
	const expired = expirePatches(ctx, patchDir);
	return { ...done, line: `${done.line}${expired > 0 ? `; ${expired} patch file(s) older than ${PATCH_DAYS} days were deleted` : ""}` };
}

async function saveAndRemove(ctx: Context, place: Repo, copy: WorkingCopy, patchDir: string): Promise<{ line: string; kept: boolean }> {
	if (!fs.existsSync(copy.path)) return { line: `Its working copy ${copy.path} was gone already; its branches stay in the repository`, kept: false };
	const stays = (why: string) => ({ line: `Its working copy stays at ${copy.path}: ${why}`, kept: true });
	const inside = gitAt(ctx, copy.path);
	const failed = async (args: string[]): Promise<string | undefined> => {
		const done = await inside(args, TREE_MS);
		return done.code === 0 ? undefined : `git ${args[0]} failed: ${firstLine(done.stderr)}`;
	};
	let branch = (await inside(["symbolic-ref", "--short", "-q", "HEAD"])).stdout.trim();
	if (copy.custom) {
		if ((await inside(["rev-parse", "--is-inside-work-tree"])).code !== 0) return stays("it is not in a git work tree, so no patch can be saved and its clean command was not run");
	} else if (!branch) {
		// Known limit: a commit made on no branch and then left by switching back to a branch has no name at close.
		branch = `${copy.branch}-head-${ctx.now()}`;
		const why = await failed(["branch", branch, "HEAD"]);
		if (why) return stays(why);
	}
	const staged = await failed(copy.kind === "partial" ? ["add", "--sparse", "-A"] : ["add", "-A"]);
	if (staged) return stays(staged);
	// Git writes the file itself: its bytes are not always UTF-8, which a command's text answer would change.
	fs.mkdirSync(patchDir, { recursive: true });
	const file = copy.custom ? path.join(patchDir, `${copy.custom}-${path.basename(copy.path)}.patch`) : path.join(patchDir, `${path.basename(copy.path)}.patch`);
	try {
		fs.lstatSync(file);
		return stays(`patch file ${file} already exists`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return stays(`cannot inspect patch file ${file}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
	}
	// Write into a fresh sibling file and hard-link into place so nothing already at `file` (including a symlink) is ever overwritten.
	const temp = path.join(patchDir, `.${path.basename(file)}.${process.pid}-${crypto.randomUUID()}.tmp`);
	const saved = await failed(["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--no-relative", `--output=${temp}`, "HEAD"]);
	if (saved) {
		fs.rmSync(temp, { force: true });
		return stays(saved);
	}
	const saving = fs.statSync(temp).size > 0;
	if (saving) {
		try {
			fs.linkSync(temp, file);
		} catch (error) {
			fs.rmSync(temp, { force: true });
			const code = (error as NodeJS.ErrnoException).code;
			return stays(code === "EEXIST" ? `patch file ${file} already exists` : `could not save patch file ${file}: ${code ?? String(error)}`);
		}
	}
	fs.rmSync(temp, { force: true });
	const patched = saving ? `; what was not committed is in ${file}, kept for ${PATCH_DAYS} days` : "";
	if (copy.custom) {
		const commands = commandsFor(ctx.userHome, real(place.main));
		if (!commands) return stays(`its place has no clean command any more${patched}`);
		const cleaned = await ctx.run([ctx.shell, "-c", commands.clean, "clean", copy.path], { cwd: place.main, env: { AIRPORT_COPY: copy.path }, timeoutMs: TREE_MS });
		if (cleaned.code !== 0) return stays(`its clean command failed (exit ${cleaned.code}): ${outputLine(cleaned)}${patched}`);
		if (fs.existsSync(copy.path)) return stays(`its clean command ran but the folder is still there${outputLine(cleaned) ? `: ${outputLine(cleaned)}` : ""}${patched}`);
		return { line: `Its working copy ${copy.path} was removed by its clean command${patched}`, kept: false };
	}
	// Ignored files are not saved: they are counted, so the answer says what went with the copy.
	const ignored = (await inside(["status", "--porcelain", "--ignored"])).stdout.split("\n").filter(line => line.startsWith("!!")).length;
	if (copy.kind !== undefined) await inside(["fsmonitor--daemon", "stop"], TREE_MS);
	const removed = await gitAt(ctx, place.main)(["worktree", "remove", "--force", copy.path], TREE_MS);
	if (removed.code !== 0) return stays(`git worktree remove failed: ${firstLine(removed.stderr)}`);
	return { line: `Its working copy ${copy.path} was removed; its branch ${branch} stays in the repository${patched}${ignored > 0 ? `; ${ignored} ignored file(s) or folder(s) went with it` : ""}`, kept: false };
}

/** Deletes the `.patch` files directly in `dir` that are older than `PATCH_DAYS`, and answers how many. Nothing else in `dir` is touched, and no failure here fails a close. */
function expirePatches(ctx: Context, dir: string): number {
	let deleted = 0;
	try {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const file = path.join(dir, entry.name);
			try {
				if (!entry.isFile() || !entry.name.endsWith(".patch") || ctx.now() - fs.statSync(file).mtimeMs <= PATCH_DAYS * 86_400_000) continue;
				fs.rmSync(file);
				deleted++;
			} catch {
				// Another close took it, or it cannot be deleted: it stays for the next close.
			}
		}
	} catch {
		return deleted;
	}
	return deleted;
}

/** A failure to make a working copy, in the words `new` and `start` give; any other error is not theirs to word. */
export const couldNotMake = (id: string) => (error: unknown): never => {
	throw error instanceof AirportError ? new AirportError(`flight ${id}: could not make its working copy: ${error.message}`) : error;
};

/** What a launch that failed leaves of the copy made for it: removed unless its terminal may still run, and the error says where a copy stayed. */
export async function dropFresh(ctx: Context, repo: Repo, copy: WorkingCopy, error: unknown): Promise<unknown> {
	if (error instanceof AirportError && error.kind === "still-running") return error;
	const removed = await removeCopy(ctx, repo, copy);
	return removed.kept && error instanceof AirportError ? new AirportError(`${error.message}; ${removed.line}`, error.kind) : error;
}
