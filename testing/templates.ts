import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cleanHostEnv } from "./server.ts";

const PROMPT = path.join(import.meta.dir, "..", "prompts", "templates");

/** The controller's template, the tracked file the airport hands to omp. */
export function controllerTemplate(): string {
	return fs.readFileSync(path.join(PROMPT, "CONTROLLER_TEMPLATE.md"), "utf8");
}

interface Built { flight: string }
let built: Built | undefined;

/** Runs build.ts once per process into a temp folder; returns the flight template. */
export function builtTemplates(): Built {
	if (built) return built;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "templates-"));
	process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
	const result = Bun.spawnSync([process.execPath, path.join(PROMPT, "build.ts"), dir], { env: cleanHostEnv() });
	if (result.exitCode !== 0) throw new Error(`prompt build failed: ${result.stderr.toString()}`);
	built = { flight: fs.readFileSync(path.join(dir, "FLIGHT_TEMPLATE.md"), "utf8") };
	return built;
}
