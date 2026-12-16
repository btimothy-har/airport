import * as fs from "node:fs";
import * as path from "node:path";

/** What a program was built as: a release's version and commit, or `dev` and the checkout's commit for an install from a checkout. */
export interface Build { version: string; commit: string }

/** The build `<install>/version` records (`<version> <commit>`); undefined when there is none: an install that stopped short, or one from before versions. */
export function readBuild(install: string): Build | undefined {
	try {
		const [version, commit] = fs.readFileSync(path.join(install, "version"), "utf8").trim().split(/\s+/);
		return version ? { version, commit: commit ?? "unknown" } : undefined;
	} catch {
		// An install sweeping the program removes the file between a check and a read.
		return undefined;
	}
}

export function buildText(build: Build | undefined): string {
	return build ? `${build.version} (${build.commit.slice(0, 7)})` : "none (no version file)";
}
