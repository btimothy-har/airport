import * as fs from "node:fs";
import * as path from "node:path";
import { CONTROLLER_TEMPLATE } from "../../core/host/templates.ts";
import { type Context, hcJson, real, repoFor } from "../../core/host/run.ts";
import { AirportError, type Paths, type Repo, type Tower } from "../../core/store/store.ts";
import { CONTROLLER_ROLE, controllerRole } from "../../core/format/text.ts";
import { ADMIN_TOKEN_FILE_ENV } from "../store.ts";
import type { AppSpace } from "./types.ts";

/** The controller's command: the start script, which runs omp with the role file as its system prompt template, the extension that takes the work tools away, the plugin folder that holds the controller's skills and commands, the airport's own plugin root (the agents and skills both roles share) and the settings overlay that keeps omp out of a session worktree. `env` gives it the airport's home and workspace for the extension. */
export function controllerArgv(install: string, home: string, space: string, p: Paths, atHome: boolean, serverEnv?: Record<string, string>): string[] {
	const serverArgs = serverEnv && Object.keys(serverEnv).length > 0 ? ["-u", ADMIN_TOKEN_FILE_ENV, ...Object.entries(serverEnv).map(([k, v]) => `${k}=${v}`)] : [];
	return ["env", ...serverArgs, `AIRPORT_ROLE=${CONTROLLER_ROLE}`, `AIRPORT_HOME=${home}`, `AIRPORT_SPACE=${space}`, path.join(install, "program", "tower", "controller.sh"), ...(atHome ? ["--allow-home"] : []), `--system-prompt-template=${p.role}`, `--extension=${path.join(install, "omp-session", "shared", "extension.ts")}`, `--plugin-dir=${path.join(install, "prompts", "commands")}`, `--plugin-dir=${path.join(install, "prompts")}`, `--config=${path.join(install, "omp-session", "controller", "controller.yml")}`, `--session-dir=${p.ompSessions}`, "--continue"];
}

/** `argv` as one line for a POSIX shell: quoted only where a shell would split or expand. */
export function shellLine(argv: string[]): string {
	return argv.map(arg => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`)).join(" ");
}

/**
 * Where the workspace's controller starts: the main checkout of the repository `terminal` is in (the workspace's first terminal unless
 * named, as adoption does), else that folder. Throws when git cannot read that folder, before anything is made: a tick reports it for
 * a workspace it reaches and tries again, `open tower` and `choose` fail with it. The tower's folder and repository are fixed when its store is first written.
 */
export async function controllerFolder(ctx: Context, space: AppSpace, terminal = space.tabs[0]?.terminals[0]?.terminal, ignorePlacesFile = false): Promise<{ folder: string; label: string; repo?: Repo }> {
	let start = space.folder;
	if (terminal) {
		try {
			const info = await hcJson<{ cwd: string; foreground?: { cwd?: string } }>(ctx.run, ["get", terminal, "--json"]);
			start = info.foreground?.cwd || info.cwd;
		} catch (error) {
			if (!(error instanceof AirportError)) throw error;
		}
	}
	const repo = await repoFor(start, ctx.run, ctx.userHome, { ignorePlacesFile });
	// A tower stores only a repository (`placeOf` gives a folder's place): `repo` marks it as in a repository, for its scope line and for flights started without `repo`.
	if (repo) return repo.folder ? { folder: repo.main, label: repo.label } : { folder: repo.main, label: repo.label, repo };
	const folder = real(start);
	return { folder, label: folder === real(ctx.userHome) ? "~" : path.basename(folder) };
}

export function writeRole(ctx: Context, p: Paths, tower: Pick<Tower, "label" | "repo">): void {
	const template = fs.readFileSync(path.join(ctx.install, CONTROLLER_TEMPLATE), "utf8");
	fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
	fs.writeFileSync(p.role, controllerRole(template, { label: tower.label, inRepo: tower.repo !== undefined }));
}
