import * as fs from "node:fs";
import * as path from "node:path";
import type { Interactive } from "../tower/types.ts";
import { buildText, readBuild } from "../../core/host/build.ts";
import { AirportError } from "../../core/store/store.ts";

const RELEASES = "https://github.com/btimothy-har/airport/releases";
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/;
const REQUEST_MS = 30_000;

/**
 * Brings the install in `install` (`<herdr home>/airport`) to a release (the newest, or `wanted`): fetches that release's install.sh,
 * which downloads, checks and runs the release's own `install` on this terminal. Answers that script's exit code, or 0 when there is
 * nothing to do.
 */
export async function upgrade(
	install: string,
	wanted: string | undefined,
	flags: { force: boolean },
	io: { interactive: Interactive; env: NodeJS.ProcessEnv; out: (text: string) => void },
): Promise<number> {
	const fail = (text: string) => new AirportError(`airport upgrade: ${text}`);
	if (!fs.existsSync(path.join(install, "airport"))) throw fail("run it from an installed airport: <herdr home>/airport/airport upgrade");
	const current = readBuild(install);
	if (!flags.force) {
		if (!current) throw fail("this install has no version (an install that stopped short): run it again with --force to install a release");
		if (current.version === "dev") throw fail(`this is a development install (${buildText(current)}): run it again with --force to replace it with a release`);
	}
	if (wanted !== undefined && !VERSION.test(wanted)) throw fail(`not a version: ${wanted} (one looks like 0.2.0)`);

	const url = wanted === undefined ? `${RELEASES}/latest/download/install.sh` : `${RELEASES}/download/airport-v${wanted}/install.sh`;
	let script: string;
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_MS) });
		if (response.status === 404) throw fail(wanted === undefined ? "there is no release yet" : `there is no release ${wanted}`);
		if (!response.ok) throw fail(`github.com answered ${response.status} for ${url}`);
		script = await response.text();
	} catch (error) {
		if (error instanceof AirportError) throw error;
		throw fail(`could not reach github.com: ${error instanceof Error ? error.message : String(error)}`);
	}
	// release.sh writes the release's version into the script it uploads.
	const version = /^version=(\S+)$/m.exec(script)?.[1];
	if (!version || !VERSION.test(version)) throw fail(`the install.sh of ${wanted ?? "the newest release"} names no version`);

	const installed = current?.version;
	const movesBack = installed !== undefined && installed !== "dev" && Bun.semver.order(version, installed) < 0;
	if (version === installed && !flags.force) {
		io.out(`The airport is at ${version} already.`);
		return 0;
	}
	if (wanted === undefined && movesBack) {
		io.out(`The newest release, ${version}, is older than this install's ${installed}: name a version to move back to it.`);
		return 0;
	}

	io.out(version === installed ? `Installing the airport ${version} again.` : movesBack ? `Moving the airport back from ${buildText(current)} to ${version}.` : `Upgrading the airport from ${buildText(current)} to ${version}.`);
	// The wrapper exports the home as typed (`/tmp/x`); `install` holds its real path (`/private/tmp/x`). The typed one is passed on only when it is an absolute path to this install's home, so the environment never picks another.
	const typed = io.env.HERDR_APP_HOME;
	const home = typed && path.isAbsolute(typed) && fs.existsSync(typed) && fs.realpathSync(typed) === fs.realpathSync(path.dirname(install)) ? typed : path.dirname(install);
	// The script text goes to `sh -c` so no file is left behind if this process is killed. `env` adds no variable: the script runs with this process's environment, whose AIRPORT_HOME, HC_SESSION and PATH (from the wrapper) the install needs.
	return await io.interactive(["sh", "-c", script, "sh", home], { cwd: path.dirname(install), env: {} });
}
