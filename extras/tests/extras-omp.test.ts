/**
 * What the installed omp does with the files an install lays into its agent folder: a plain session, not a controller or a flight.
 * The capture extension exits before the first provider request, so no model runs. Run in the CI container, which holds the pinned omp and no marketplace plugin.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const ROOT = path.resolve(import.meta.dir, "..", "..");

const LAID_SHAPE = /^(?:WATCHDOG\.yml|(?:rules|agents|commands)\/[^/]+\.md|skills\/[^/]+\/.+)$/;

function copyShippedExtras(root: string, agentDir: string): void {
	const extrasRoot = path.join(root, "extras");
	for (const unit of fs.readdirSync(extrasRoot, { withFileTypes: true })) {
		if (!unit.isDirectory() || unit.name === "tests") continue;
		const unitDir = path.join(extrasRoot, unit.name);
		for (const entry of fs.readdirSync(unitDir, { recursive: true, withFileTypes: true })) {
			if (!entry.isFile()) continue;
			const full = path.join(entry.parentPath, entry.name);
			const rel = path.relative(unitDir, full).split(path.sep).join("/");
			if (rel.split("/").some(part => part.startsWith(".")) || !LAID_SHAPE.test(rel)) continue;
			const dest = path.join(agentDir, rel);
			fs.mkdirSync(path.dirname(dest), { recursive: true });
			fs.copyFileSync(full, dest);
		}
	}
}
const CAPTURE_EXTENSION = `
import * as fs from "node:fs";
export default function (pi) {
	pi.on("before_provider_request", event => {
		fs.writeFileSync(process.env.CAPTURE_OUT, JSON.stringify(event.payload));
		process.exit(0);
	});
}
`;

let scratch: string;
let agent: string;

beforeAll(() => {
	scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "extras-omp-")));
	agent = path.join(scratch, "agent");
	copyShippedExtras(ROOT, agent);
	fs.writeFileSync(path.join(scratch, "capture.ts"), CAPTURE_EXTENSION);
});
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** The first provider request of a plain omp session started in an empty folder with `agent` as its agent folder. */
function firstRequest(prompt: string): string {
	const omp = Bun.which("omp");
	if (!omp) throw new Error("`omp` not found on PATH");
	const out = path.join(scratch, "payload.json");
	fs.rmSync(out, { force: true });
	const proc = Bun.spawnSync([omp, "-p", "--no-session", "--no-title", "-e", path.join(scratch, "capture.ts"), prompt], { cwd: scratch, env: { ...process.env, PI_CODING_AGENT_DIR: agent, CAPTURE_OUT: out } });
	if (proc.exitCode !== 0) throw new Error(`omp exited ${proc.exitCode}: ${proc.stderr.toString()}`);
	return fs.readFileSync(out, "utf8");
}

test("/pr runs the laid command with the words after it where $ARGUMENTS stands", () => {
	const command = fs.readFileSync(path.join(ROOT, "extras", "engineering", "commands", "pr.md"), "utf8").replace(/^---\n[\s\S]*?\n---\n/, "");
	const expected = command.trim().replace("$ARGUMENTS", "some words");
	const request = firstRequest("/pr some words");
	expect(request).toContain(JSON.stringify(expected).slice(1, -1));
	expect(request).not.toContain("$ARGUMENTS");
	expect(request).not.toContain("{{ARGS}}");
}, 60_000);

test("a plain session lists the laid skills and the laid agent, and omp's rule engine lists every laid rule", () => {
	const request = firstRequest("hi");
	for (const skill of ["pull-request", "browser-checks"]) expect(request).toContain(`${skill}: `);
	expect(request).toMatch(/`data-model-specialist`(?: \(configured models: [^)\n]*\))? \(read-only, no edits\)/);
	const listed = Bun.spawnSync([Bun.which("omp")!, "ttsr", "list", "--json"], { cwd: scratch, env: { ...process.env, PI_CODING_AGENT_DIR: agent } });
	const names = (JSON.parse(listed.stdout.toString()) as { name: string }[]).map(rule => rule.name).sort();
	const laid = fs.readdirSync(path.join(ROOT, "extras", "code-standards", "rules")).map(file => file.replace(/\.md$/, "")).sort();
	// omp's own rules are listed beside them.
	expect(names).toEqual(expect.arrayContaining(laid));
}, 60_000);

test("the roster names only roles omp resolves with no config.yml", async () => {
	const pkg = path.dirname(path.dirname(fs.realpathSync(Bun.which("omp")!)));
	const { resolveConfiguredModelPatterns } = (await import(path.join(pkg, "src/config/model-resolver.ts"))) as {
		resolveConfiguredModelPatterns: (pattern: string, settings: { getModelRole: (role: string) => string | undefined }) => string[];
	};
	const roster = Bun.YAML.parse(fs.readFileSync(path.join(ROOT, "extras", "watchdog", "WATCHDOG.yml"), "utf8")) as { advisors: { model: string }[] };
	// An unassigned custom role comes back as itself, which omp then reads as a literal model id.
	const unresolved = roster.advisors.map(advisor => advisor.model).filter(model => resolveConfiguredModelPatterns(model, { getModelRole: () => undefined }).includes(model));
	expect(unresolved).toEqual([]);
});
