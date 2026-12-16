import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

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
	const result = Bun.spawnSync([process.execPath, path.join(PROMPT, "build.ts"), dir]);
	if (result.exitCode !== 0) throw new Error(`prompt build failed: ${result.stderr.toString()}`);
	built = { flight: fs.readFileSync(path.join(dir, "FLIGHT_TEMPLATE.md"), "utf8") };
	return built;
}

let checkout: string | undefined;

/** A copy of the checkout (no tests, no node_modules) with the flight template built into `prompts/templates/`, beside the tracked controller template: the folder an install or an extension reads, which the read-only checkout cannot be. Made once per process. */
export function checkoutWithTemplates(): string {
	if (checkout) return checkout;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "checkout-"));
	process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
	fs.cpSync(path.join(PROMPT, "..", ".."), dir, { recursive: true, filter: file => ![ "node_modules", ".git", "extras" ].includes(path.basename(file)) && !file.endsWith(".test.ts") });
	fs.writeFileSync(path.join(dir, "prompts", "templates", "FLIGHT_TEMPLATE.md"), builtTemplates().flight);
	checkout = dir;
	return dir;
}
