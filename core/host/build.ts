import * as fs from "node:fs";
import * as path from "node:path";

/** What a program was built as: a release's version and commit, or `dev` and the checkout's commit for an install from a checkout. */
export interface Build { version: string; commit: string }

function readBuildFile(file: string): Build | undefined {
	try {
		const [version, commit] = fs.readFileSync(file, "utf8").trim().split(/\s+/);
		return version ? { version, commit: commit ?? "unknown" } : undefined;
	} catch {
		// An install sweeping the program removes the file between a check and a read.
		return undefined;
	}
}

/** The build `<install>/version` records (`<version> <commit>`); undefined when there is none: an install that stopped short, or one from before versions. */
export function readBuild(install: string): Build | undefined {
	return readBuildFile(path.join(install, "version"));
}

/** The build `<install>/server-version` records for the laid `bin/airport-server`; undefined when no server binary was recorded. */
export function readServerBuild(install: string): Build | undefined {
	return readBuildFile(path.join(install, "server-version"));
}

/** The first seven characters of a commit SHA (`unknown` stays `unknown`). */
export function shortCommit(commit: string): string {
	return commit.slice(0, 7);
}

export function buildText(build: Build | undefined): string {
	return build ? `${build.version} (${shortCommit(build.commit)})` : "none (no version file)";
}
