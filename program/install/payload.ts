import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Build } from "../../core/host/build.ts";
import { FLIGHT_TEMPLATE } from "../../core/host/templates.ts";
import { extraFiles } from "./extras.ts";

// Bun macros: `binary.ts` imports them `with { type: "macro" }`, so they run once, when the program is compiled, and what they answer is built into it.

/** Every file of the airport's own folders but the tests, and the extras the install lays into omp's agent folder (only those, not the extras' own tests and files), by its path from the repository's root: the folder `install` picks its files from. A checkout's built flight template is left out: the compile builds its own with `templates()`. */
export function payload(): Record<string, string> {
	const root = path.resolve(import.meta.dir, "..", "..");
	const files: Record<string, string> = {};
	for (const folder of ["client", "core", "program", "omp-session", "herdr-views", "prompts"]) {
		for (const entry of fs.readdirSync(path.join(root, folder), { recursive: true, withFileTypes: true })) {
			const file = path.relative(root, path.join(entry.parentPath, entry.name));
			const parts = file.split(path.sep);
			if (entry.isFile() && !parts.includes("tests") && !parts.includes("node_modules") && file !== FLIGHT_TEMPLATE) files[file] = fs.readFileSync(path.join(root, file), "utf8");
		}
	}
	for (const { from } of extraFiles(root)) files[from] = fs.readFileSync(path.join(root, from), "utf8");
	return files;
}

/** The flight prompt template, by its path from the repository's root, built by `prompts/templates/build.ts` against the omp on this machine; a failed build stops the compile. */
export function templates(): Record<string, string> {
	const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-template-"));
	try {
		const built = Bun.spawnSync([process.execPath, path.join(path.resolve(import.meta.dir, "..", ".."), "prompts", "templates", "build.ts"), outDir], { stderr: "pipe", stdout: "pipe" });
		// Bun reports a thrown macro error without its message, so the compile's stderr gets it first.
		if (built.exitCode !== 0) {
			const message = `system prompt build failed: ${built.stderr.toString()}`;
			process.stderr.write(`${message}\n`);
			throw new Error(message);
		}
		return { [FLIGHT_TEMPLATE]: fs.readFileSync(path.join(outDir, path.basename(FLIGHT_TEMPLATE)), "utf8") };
	} finally {
		fs.rmSync(outDir, { recursive: true, force: true });
	}
}

/** What the program is built as: `AIRPORT_VERSION` and `AIRPORT_COMMIT` when it is compiled, else `dev` and `unknown`. */
export function build(): Build {
	return { version: process.env.AIRPORT_VERSION || "dev", commit: process.env.AIRPORT_COMMIT || "unknown" };
}
